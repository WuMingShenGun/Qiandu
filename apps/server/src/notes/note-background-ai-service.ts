import { randomUUID } from 'node:crypto';
import {
  NOTE_CATEGORIES,
  extractJsonFromModelText,
  isSubstantialAnnotationChange,
  type Clock,
  type NoteCategory,
  type NoteCategorySource,
  type ReadingMode,
  type ReflectiveSubGenre,
} from '@qiandu/shared';
import { loadPromptTemplate } from '../cognitive/prompt-registry.ts';
import { withImmediateTransaction } from '../db/database.ts';
import { researchAnnotation, type ResearchDeps } from './note-research.ts';

interface Annotation {
  body: string;
  previousBody: string | null;
  quote: string | null;
  physicalPage: number | null;
  category: NoteCategory | null;
  source: NoteCategorySource | null;
  mode: ReadingMode;
  subGenre: ReflectiveSubGenre;
  enhanced: number;
}

interface Job {
  bookId: string;
  controller: AbortController;
  timer: NodeJS.Timeout;
  researchController?: AbortController;
}

export function createNoteBackgroundAiService(
  deps: ResearchDeps & { clock: Clock; debounceMs?: number },
) {
  const { db, gateway, appRoot, promptsDir, clock, debounceMs = 10_000 } = deps;
  const jobs = new Map<string, Job>();
  const running = new Set<Promise<void>>();
  let stopped = false;

  function cancel(noteId: string) {
    const job = jobs.get(noteId);
    if (!job) return;
    jobs.delete(noteId);
    clearTimeout(job.timer);
    job.controller.abort();
  }

  function cancelBook(bookId: string) {
    for (const [id, job] of jobs) if (job.bookId === bookId) cancel(id);
  }

  db.function('cancel_note_ai', (bookId) => {
    if (typeof bookId === 'string') cancelBook(bookId);
    else for (const id of jobs.keys()) cancel(id);
    return null;
  });
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS revoke_note_ai AFTER UPDATE OF
    ai_enabled,allow_ai_read_notes,auto_classify_notes ON runtime_settings
    WHEN NEW.ai_enabled=0 OR NEW.allow_ai_read_notes=0 OR NEW.auto_classify_notes=0
    BEGIN SELECT cancel_note_ai(NULL); END;
    CREATE TEMP TRIGGER IF NOT EXISTS revoke_book_note_ai AFTER UPDATE OF
    allow_outbound_content,deleted_at,reading_mode ON books
    WHEN NEW.allow_outbound_content=0 OR NEW.deleted_at IS NOT NULL OR NEW.reading_mode<>OLD.reading_mode
    BEGIN SELECT cancel_note_ai(NEW.id); END;`);

  const lookup =
    db.prepare(`SELECT n.body, n.last_ai_body_snapshot AS previousBody,
    n.quote, n.physical_page AS physicalPage, n.category,
    COALESCE(n.category_source,CASE WHEN n.category IS NOT NULL THEN 'manual' END) AS source,
    b.reading_mode AS mode, b.sub_genre AS subGenre, r.research_enhanced_mode AS enhanced
    FROM notes n JOIN books b ON b.id=n.book_id JOIN runtime_settings r ON r.id=1
    WHERE n.id=? AND n.book_id=? AND n.type='margin' AND trim(n.body)<>''
    AND n.deleted_at IS NULL AND b.deleted_at IS NULL AND b.allow_outbound_content=1
    AND r.ai_enabled=1 AND r.allow_ai_read_notes=1 AND r.auto_classify_notes=1`);

  async function run(noteId: string, job: Job) {
    const { bookId, controller } = job;
    const signal = controller.signal;
    function read() {
      if (signal.aborted) return;
      return lookup.get(noteId, bookId) as unknown as Annotation | undefined;
    }
    const initial = read();
    if (!initial) return;
    const { body, previousBody, quote, physicalPage, mode, subGenre } = initial;
    const { substantial, charDelta, changeRatio } =
      isSubstantialAnnotationChange(previousBody, body);
    if (!substantial) return;
    let expectedSnapshot = previousBody;
    function current() {
      const row = read();
      if (
        row &&
        row.body === body &&
        row.previousBody === expectedSnapshot &&
        row.quote === quote &&
        row.physicalPage === physicalPage &&
        row.mode === mode &&
        row.subGenre === subGenre
      )
        return row;
    }
    function markProcessed() {
      db.prepare(
        'UPDATE notes SET last_ai_body_snapshot=?,last_ai_processed_at=? WHERE id=?',
      ).run(body, clock.toIsoString(), noteId);
      expectedSnapshot = body;
    }
    const response = await gateway.invoke(
      {
        bookId,
        taskType: 'classify',
        requestId: randomUUID(),
        messages: [
          {
            role: 'system',
            content: loadPromptTemplate(appRoot, 'note_classify', promptsDir),
          },
          {
            role: 'user',
            content: JSON.stringify({
              body,
              quote,
              change: {
                firstAnnotation: previousBody === null,
                charDelta,
                changeRatio,
              },
            }),
          },
        ],
      },
      { signal, ephemeral: true },
    );
    const parsed = extractJsonFromModelText(response.text);
    if (!parsed.ok || signal.aborted) return;
    const result = parsed.value;
    if (
      !result ||
      typeof result !== 'object' ||
      !('category' in result) ||
      !('substantial' in result) ||
      typeof result.substantial !== 'boolean'
    )
      return;
    const suggestion = NOTE_CATEGORIES.find((item) => item === result.category);
    if (!suggestion) return;
    const classified = withImmediateTransaction(db, () => {
      const row = current();
      if (!row) return;
      if (!result.substantial) {
        markProcessed();
        return;
      }
      const category = row.source === 'manual' ? row.category : suggestion;
      if (row.source !== 'manual')
        db.prepare(
          "UPDATE notes SET category=?, category_source='ai' WHERE id=?",
        ).run(category, noteId);
      db.prepare('DELETE FROM note_ai_drafts WHERE note_id=?').run(noteId);
      markProcessed();
      return true;
    });
    if (!classified) return;
    while (!signal.aborted) {
      const row = current();
      if (
        !row ||
        mode !== 'reflective' ||
        (row.category !== 'question' && row.category !== 'disagree')
      )
        return;
      const research = { category: row.category, enhanced: row.enhanced === 1 };
      const researchController = new AbortController();
      job.researchController = researchController;
      const researchSignal = AbortSignal.any([
        signal,
        researchController.signal,
      ]);
      const isCurrent = () => {
        const latest = current();
        return (
          !researchSignal.aborted &&
          !!latest &&
          latest.category === research.category &&
          (latest.enhanced === 1) === research.enhanced
        );
      };
      const draft = await researchAnnotation(
        deps,
        { bookId, body, quote, physicalPage, subGenre, ...research },
        researchSignal,
        isCurrent,
      ).catch(() => null);
      if (signal.aborted) return;
      if (researchController.signal.aborted) continue;
      if (!draft) return;
      withImmediateTransaction(db, () => {
        if (!isCurrent()) return;
        const verify = db.prepare(
          `SELECT chapter_id FROM book_chunks WHERE id=? AND book_id=? AND physical_page=? AND printed_page=? AND text=?`,
        );
        const chapters = new Map<string, string | null>();
        for (const hit of draft.hits) {
          const chunk = verify.get(
            hit.id,
            bookId,
            hit.physicalPage,
            hit.printedPage,
            hit.text,
          );
          if (!chunk) return;
          chapters.set(hit.id, chunk.chapter_id as string | null);
        }
        const citations = draft.citations.map(({ chunkId, ...citation }) => ({
          ...citation,
          chapterId: chapters.get(chunkId) ?? null,
        }));
        const now = clock.toIsoString();
        db.prepare(
          `INSERT INTO note_ai_drafts(note_id,book_id,category,title,summary,citations_json,
        model_display_name,vision_used,created_at,updated_at) VALUES(?,?,?,?,?,?,
        COALESCE((SELECT display_name FROM model_catalog WHERE id=?),?),?,?,?)`,
        ).run(
          noteId,
          bookId,
          research.category,
          draft.title,
          draft.summary,
          JSON.stringify(citations),
          draft.catalogModelId,
          draft.modelId,
          Number(draft.visionUsed),
          now,
          now,
        );
      });
      return;
    }
  }

  function schedule(noteId: string, bookId: string) {
    if (stopped) return;
    cancel(noteId);
    if (!lookup.get(noteId, bookId)) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const task = run(noteId, job)
        .catch(() => undefined)
        .finally(() => {
          if (jobs.get(noteId)?.controller === controller) jobs.delete(noteId);
          running.delete(task);
        });
      running.add(task);
    }, debounceMs);
    timer.unref();
    const job: Job = { bookId, controller, timer };
    jobs.set(noteId, job);
  }

  return {
    schedule,
    categoryChanged(noteId: string) {
      jobs.get(noteId)?.researchController?.abort();
    },
    cancel,
    cancelBook,
    async stop() {
      stopped = true;
      for (const id of jobs.keys()) cancel(id);
      await Promise.all(running);
    },
  };
}

export type NoteBackgroundAiService = ReturnType<
  typeof createNoteBackgroundAiService
>;
