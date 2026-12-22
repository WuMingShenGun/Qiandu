import { setTimeout as wait } from 'node:timers/promises';
import {
  cosineSimilarity,
  decodeFloat32Vector,
  encodeFloat32Vector,
  type EmbeddingIndexStatusRecord,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { ModelServiceError } from '../models/errors.ts';
import { createEmbeddingConfig, fingerprint } from './embedding-config.ts';
import { localEndpoint } from './outbound.ts';
import { createLocalIndex, digest, installNoteIndex } from './local-index.ts';
import { embeddingConfigured, type ServiceDeps } from './service-config.ts';

const initialRetryDelay = 500;
const nextRetryDelay = (delay: number) => Math.min(30000, delay * 2);
const initializationError = '向量索引初始化失败。';
const localWriteError = '向量索引写入失败，请重试。';

export function createEmbeddingService(deps: ServiceDeps) {
  const { db, clock } = deps;
  const config = createEmbeddingConfig(deps);
  installNoteIndex(db);
  const local = createLocalIndex(db, clock);
  let generation = 0;
  let applied = -1;
  let stopped = false;
  let pending = false;
  let refreshRequested = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  let abort = new AbortController();
  let retryDelay = initialRetryDelay;
  let requested: 'startup' | 'global' | 'pages' | undefined;
  let failure: { message: string; persisted: boolean } | undefined;
  let queued = false;

  function retry() {
    if (stopped || retryTimer) return;
    if (retryDelay === initialRetryDelay)
      deps.logger.warn('向量索引状态暂不可写，将自动重试。');
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      queued = true;
      flushChanges();
    }, retryDelay);
    retryDelay = nextRetryDelay(retryDelay);
  }

  function policy() {
    return db
      .prepare(
        'SELECT ai_enabled,allow_ai_read_notes FROM runtime_settings WHERE id=1',
      )
      .get()!;
  }
  function canReindex(settings = config.read()) {
    return (
      !stopped &&
      settings.enabled &&
      policy().ai_enabled === 1 &&
      embeddingConfigured(
        settings.baseUrl,
        settings.hasApiKey,
        settings.isLocal,
      )
    );
  }
  function status(): EmbeddingIndexStatusRecord {
    if (!db.isTransaction) flushChanges();
    const row = db
      .prepare('SELECT * FROM embedding_index_state WHERE id=1')
      .get()!;
    const settings = config.read();
    const available = canReindex(settings);
    if (retryTimer && !failure) {
      return {
        status: available ? 'running' : 'idle',
        canReindex: available,
        configFingerprint: available ? fingerprint(settings) : '',
        indexedChunks: 0,
        totalChunks: 0,
        indexedNotes: 0,
        totalNotes: 0,
        lastError: null,
        updatedAt: String(row.updated_at),
      };
    }
    return {
      status: failure
        ? 'failed'
        : (row.status as EmbeddingIndexStatusRecord['status']),
      canReindex: available,
      configFingerprint: String(row.config_fingerprint),
      indexedChunks: Number(row.indexed_chunks),
      totalChunks: Number(row.total_chunks),
      indexedNotes: Number(row.indexed_notes),
      totalNotes: Number(row.total_notes),
      lastError: failure?.message ?? (row.last_error as string | null),
      updatedAt: String(row.updated_at),
    };
  }
  function sourceQuery(
    kind: 'chunk' | 'note',
    isLocal: boolean,
    withText: boolean,
  ) {
    const join = `JOIN books b ON b.id=n.book_id JOIN runtime_settings r ON r.id=1 WHERE b.deleted_at IS NULL AND r.ai_enabled=1`;
    if (kind === 'chunk')
      return `SELECT n.id,n.book_id,n.content_hash,0 AS includes_quote ${withText ? ',n.text' : ''} FROM book_chunks n ${join} AND b.import_status='readable' ${isLocal ? '' : 'AND b.allow_outbound_content=1'}`;
    const includeQuote =
      "b.allow_outbound_content=1 AND coalesce(n.quote,'')<>''";
    const text = `n.body || CASE WHEN ${includeQuote} THEN '\n' || n.quote ELSE '' END`;
    return `SELECT n.id,n.book_id,embedding_hash(${text}) AS content_hash,CASE WHEN ${includeQuote} THEN 1 ELSE 0 END AS includes_quote ${withText ? `,${text} AS text` : ''}
      FROM notes n ${join} AND n.deleted_at IS NULL AND r.allow_ai_read_notes=1 AND (trim(n.body)<>'' OR (${includeQuote}))`;
  }
  db.function('embedding_hash', { deterministic: true }, (value) =>
    digest(String(value)),
  );
  async function retryLocalWrite(run: number, write: () => boolean) {
    let delay = initialRetryDelay;
    while (!stopped && generation === run) {
      try {
        if (!db.isTransaction) return write();
      } catch (error) {
        if (!(
          error instanceof Error &&
          'code' in error &&
          error.code === 'ERR_SQLITE_ERROR'
        ))
          throw error;
      }
      if (delay === initialRetryDelay)
        deps.logger.warn('向量索引暂不可写，将自动重试。');
      await wait(delay, undefined, { signal: abort.signal });
      delay = nextRetryDelay(delay);
    }
    return false;
  }
  function writeProgress(write: () => void) {
    try {
      write();
      return true;
    } catch {
      deferBuild();
      retry();
      return false;
    }
  }
  function deferBuild() {
    pending = false;
    requested ??= 'pages';
  }
  async function rebuild(run: number) {
    const settings = config.read();
    const stamp = fingerprint(settings);
    let indexedChunks = 0;
    let indexedNotes = 0;
    if (!canReindex(settings)) return reindex();
    const localTransport =
      settings.isLocal && localEndpoint(new URL(settings.baseUrl));
    await retryLocalWrite(run, () => {
      local.ensureBooks();
      return true;
    });
    if (stopped || generation !== run) return;
    const chunks = db
      .prepare(sourceQuery('chunk', localTransport, false))
      .all();
    const notes = db.prepare(sourceQuery('note', localTransport, false)).all();
    if (
      !writeProgress(() =>
        db
          .prepare(
            `UPDATE embedding_index_state SET status='running',config_fingerprint=?,indexed_chunks=0,indexed_notes=0,total_chunks=?,total_notes=?,last_error=NULL,updated_at=? WHERE id=1`,
          )
          .run(stamp, chunks.length, notes.length, clock.toIsoString()),
      )
    )
      return;
    const stale = new AbortController();
    const signal = AbortSignal.any([abort.signal, stale.signal]);
    try {
      for (const [kind, items] of [
        ['chunk', chunks],
        ['note', notes],
      ] as const) {
        const table = kind === 'chunk' ? 'chunk_embeddings' : 'note_embeddings';
        const idField = kind === 'chunk' ? 'chunk_id' : 'note_id';
        const source = db.prepare(
          `${sourceQuery(kind, localTransport, true)} AND n.id=?`,
        );
        const cached = db.prepare(
          `SELECT 1 FROM ${table} WHERE ${idField}=? AND content_hash=? AND config_fingerprint=? AND dimensions=? AND length(vector)=? ${kind === 'note' ? 'AND includes_quote=?' : ''}`,
        );
        for (const item of items) {
          if (stopped || generation !== run) return;
          const hash = String(item.content_hash);
          const exists = cached.get(
            item.id!,
            hash,
            stamp,
            settings.dimensions,
            settings.dimensions * 4,
            ...(kind === 'note' ? [Number(item.includes_quote)] : []),
          );
          if (!exists) {
            const fresh = source.get(item.id!);
            if (
              !fresh ||
              fresh.content_hash !== hash ||
              digest(String(fresh.text)) !== hash ||
              fresh.includes_quote !== item.includes_quote
            )
              continue;
            const current = () => {
              if (
                stopped ||
                generation !== run ||
                fingerprint(config.read()) !== stamp
              )
                return false;
              const permitted = source.get(item.id!);
              return (
                permitted?.text === fresh.text &&
                permitted?.book_id === item.book_id &&
                permitted?.content_hash === hash &&
                permitted?.includes_quote === fresh.includes_quote
              );
            };
            const vector = await config.embed(
              settings,
              String(fresh.text),
              signal,
              () => {
                if (current()) return true;
                stale.abort();
                return false;
              },
            );
            const encoded = encodeFloat32Vector(vector);
            const saved = await retryLocalWrite(run, () =>
              withImmediateTransaction(db, () => {
                if (!current()) return false;
                db.prepare(
                  `INSERT OR REPLACE INTO ${table}(${idField},book_id,config_fingerprint,dimensions,content_hash,vector,updated_at${kind === 'note' ? ',includes_quote' : ''})
                   VALUES(?,?,?,?,?,?,?${kind === 'note' ? ',?' : ''})`,
                ).run(
                  item.id!,
                  item.book_id!,
                  stamp,
                  settings.dimensions,
                  hash,
                  encoded,
                  clock.toIsoString(),
                  ...(kind === 'note' ? [Number(fresh.includes_quote)] : []),
                );
                return true;
              }),
            );
            if (stopped || generation !== run) return;
            if (!saved) continue;
          }
          if (kind === 'chunk') indexedChunks++;
          else indexedNotes++;
          if (
            !exists &&
            !writeProgress(() =>
              db
                .prepare(
                  'UPDATE embedding_index_state SET indexed_chunks=?,indexed_notes=?,updated_at=? WHERE id=1',
                )
                .run(indexedChunks, indexedNotes, clock.toIsoString()),
            )
          )
            return;
        }
      }
      if (generation !== run || stopped) return;
      if (retryTimer) return deferBuild();
      if (refreshRequested) return;
      if (
        !writeProgress(() =>
          withImmediateTransaction(db, () => {
            db.prepare(
              "UPDATE embedding_index_state SET status='completed',indexed_chunks=?,indexed_notes=?,updated_at=? WHERE id=1",
            ).run(indexedChunks, indexedNotes, clock.toIsoString());
            db.prepare(
              'DELETE FROM chunk_embeddings WHERE config_fingerprint<>?',
            ).run(stamp);
            db.prepare(
              'DELETE FROM note_embeddings WHERE config_fingerprint<>?',
            ).run(stamp);
          }),
        )
      )
        return;
      applied = run;
      pending = false;
      retryDelay = initialRetryDelay;
    } catch (error) {
      if (stopped || generation !== run) return;
      if (stale.signal.aborted) {
        if (retryTimer) return deferBuild();
        refreshRequested = true;
        return;
      }
      const message =
        error instanceof ModelServiceError ? error.message : localWriteError;
      deps.logger.warn(`向量索引重建失败。${message}`);
      recordFailure(message);
    }
  }
  function recordFailure(message: string) {
    pending = false;
    refreshRequested = false;
    failure = { message, persisted: false };
    queued = true;
    flushChanges();
  }
  function invalidate() {
    if (abort.signal.aborted) return;
    generation++;
    abort.abort();
    clearTimeout(timer);
    pending = false;
  }
  function schedule(kind: 'startup' | 'global' | 'pages') {
    if (stopped) return;
    if (kind === 'global' || !requested) requested = kind;
    queued = true;
    flushChanges();
  }
  function reindex() {
    if (stopped) return false;
    schedule('global');
    return canReindex();
  }
  function persistSchedule() {
    const settings = config.read();
    const enabled = canReindex(settings);
    db.prepare(
      'UPDATE embedding_index_state SET status=?,config_fingerprint=?,indexed_chunks=0,indexed_notes=0,total_chunks=0,total_notes=0,last_error=NULL,updated_at=? WHERE id=1',
    ).run(
      enabled ? 'running' : 'idle',
      enabled ? fingerprint(settings) : '',
      clock.toIsoString(),
    );
    return enabled ? 'start' : 'idle';
  }
  function startBuild() {
    pending = true;
    const run = generation;
    timer = setTimeout(() => {
      timer = undefined;
      const previous = active;
      active = (async () => {
        await previous;
        while (!stopped && run === generation && pending) {
          refreshRequested = false;
          await rebuild(run);
          if (!refreshRequested) break;
        }
      })().catch(() => {
        if (stopped || generation !== run) return;
        deps.logger.warn(initializationError);
        recordFailure(initializationError);
      });
    }, 0);
  }
  db.exec(
    'CREATE TEMP TABLE IF NOT EXISTS embedding_changes (kind TEXT PRIMARY KEY)',
  );
  const markChange = db.prepare(
    'INSERT OR IGNORE INTO embedding_changes VALUES (?)',
  );
  const takeChanges = db.prepare(
    'DELETE FROM embedding_changes RETURNING kind',
  );
  const globalChange = db.prepare(
    "SELECT kind FROM embedding_changes WHERE kind IN ('global','recovery') ORDER BY kind='recovery' DESC LIMIT 1",
  );
  function consumeChanges() {
    const changes = takeChanges.all();
    if (
      requested === 'startup' &&
      !changes.some((row) => row.kind === 'recovery')
    ) {
      const saved = db
        .prepare(
          `SELECT last_error FROM embedding_index_state WHERE id=1 AND status='failed'
         AND config_fingerprint=? AND last_error NOT IN (?,?)`,
        )
        .get(fingerprint(config.read()), initializationError, localWriteError);
      if (saved) return { message: String(saved.last_error), persisted: true };
    }
    if (failure) {
      if (failure.persisted) return;
      db.prepare(
        "UPDATE embedding_index_state SET status='failed',last_error=?,updated_at=? WHERE id=1",
      ).run(failure.message, clock.toIsoString());
      return;
    }
    if (requested === 'global' || changes.some((row) => row.kind !== 'pages'))
      return persistSchedule();
    if (!requested && !changes.length) return;
    return pending ? 'refresh' : persistSchedule();
  }
  function flushChanges() {
    if (!queued || stopped) return;
    queued = false;
    try {
      if (db.isTransaction) return retry();
      const global = globalChange.get();
      if (requested === 'global' || global?.kind === 'recovery')
        failure = undefined;
      if (requested === 'global' || global) invalidate();
      if (retryTimer) return;
      const action = withImmediateTransaction(db, consumeChanges);
      requested = undefined;
      if (typeof action === 'object') failure = action;
      if (failure) failure.persisted = true;
      if (action === 'idle' || !action) retryDelay = initialRetryDelay;
      if (abort.signal.aborted) abort = new AbortController();
      if (action === 'start') startBuild();
      else if (action === 'refresh') refreshRequested = true;
    } catch {
      retry();
    }
  }
  function changed(kind: 'global' | 'pages' | 'recovery') {
    markChange.run(kind);
    if (!queued) {
      queued = true;
      queueMicrotask(flushChanges);
    }
    return null;
  }
  db.function('retrieval_changed', () => changed('pages'));
  db.function('retrieval_pages_changed', () => changed('pages'));
  db.function('retrieval_policy_changed', (recovery) =>
    changed(recovery === 1 ? 'recovery' : 'global'),
  );
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS embedding_policy_changed AFTER UPDATE OF allow_outbound_content,deleted_at ON books
    WHEN NEW.allow_outbound_content IS NOT OLD.allow_outbound_content OR NEW.deleted_at IS NOT OLD.deleted_at BEGIN
      DELETE FROM chunk_embeddings WHERE book_id=NEW.id AND NEW.allow_outbound_content=0;
      DELETE FROM note_embeddings WHERE book_id=NEW.id AND includes_quote=1 AND NEW.allow_outbound_content=0;
      SELECT retrieval_policy_changed(NEW.allow_outbound_content=1 AND OLD.allow_outbound_content=0 AND NEW.deleted_at IS NULL); END;
    CREATE TEMP TRIGGER IF NOT EXISTS embedding_privacy_changed AFTER UPDATE OF ai_enabled,allow_ai_read_notes ON runtime_settings
    WHEN NEW.ai_enabled IS NOT OLD.ai_enabled OR NEW.allow_ai_read_notes IS NOT OLD.allow_ai_read_notes BEGIN
      DELETE FROM note_embeddings WHERE NEW.allow_ai_read_notes=0;
      SELECT retrieval_policy_changed(NEW.ai_enabled>OLD.ai_enabled OR NEW.allow_ai_read_notes>OLD.allow_ai_read_notes); END;`);
  async function rank(
    query: string,
    kind: 'chunk' | 'note',
    bookId?: string,
    task?: { signal?: AbortSignal; isCurrent?: () => boolean },
  ) {
    const settings = config.read();
    const state = status();
    const run = generation;
    if (
      stopped ||
      task?.signal?.aborted ||
      task?.isCurrent?.() === false ||
      applied !== run ||
      state.status !== 'completed' ||
      state.configFingerprint !== fingerprint(settings) ||
      !settings.enabled ||
      policy().ai_enabled !== 1 ||
      (kind === 'note' && policy().allow_ai_read_notes !== 1)
    )
      return [];
    const source = `${sourceQuery(kind, false, false)} AND (? IS NULL OR b.id=?)`;
    const scope = bookId ?? null;
    if (!db.prepare(`${source} LIMIT 1`).get(scope, scope)) return [];
    try {
      const queryVector = await config.embed(
        settings,
        query,
        task?.signal
          ? AbortSignal.any([abort.signal, task.signal])
          : abort.signal,
        () =>
          !stopped &&
          !task?.signal?.aborted &&
          task?.isCurrent?.() !== false &&
          policy().ai_enabled === 1 &&
          (kind !== 'note' || policy().allow_ai_read_notes === 1) &&
          generation === run &&
          fingerprint(config.read()) === state.configFingerprint &&
          !!db.prepare(`${source} LIMIT 1`).get(scope, scope),
      );
      if (
        stopped ||
        status().status !== 'completed' ||
        task?.signal?.aborted ||
        task?.isCurrent?.() === false ||
        generation !== run ||
        !config.read().enabled ||
        fingerprint(config.read()) !== state.configFingerprint ||
        policy().ai_enabled !== 1 ||
        (kind === 'note' && policy().allow_ai_read_notes !== 1)
      )
        return [];
      const table = kind === 'chunk' ? 'chunk_embeddings' : 'note_embeddings';
      const idField = kind === 'chunk' ? 'chunk_id' : 'note_id';
      const candidates =
        db.prepare(`SELECT eligible.id,e.vector FROM (${source}) eligible JOIN ${table} e ON eligible.id=e.${idField}
        AND e.book_id=eligible.book_id AND e.content_hash=eligible.content_hash ${kind === 'note' ? 'AND eligible.includes_quote=e.includes_quote' : ''}
        WHERE e.config_fingerprint=? AND e.dimensions=?`);
      const scores: Array<{ id: string; score: number }> = [];
      for (const row of candidates.iterate(
        scope,
        scope,
        state.configFingerprint,
        settings.dimensions,
      )) {
        const vector = decodeFloat32Vector(row.vector as Uint8Array);
        if (
          vector.length !== settings.dimensions ||
          !vector.every(Number.isFinite)
        )
          continue;
        const score = cosineSimilarity(vector, queryVector);
        const id = String(row.id);
        const last = scores.at(-1);
        if (
          score > 0 &&
          (scores.length < 100 ||
            score > last!.score ||
            (score === last!.score && id.localeCompare(last!.id) < 0))
        ) {
          scores.push({ id, score });
          scores.sort(
            (left, right) =>
              right.score - left.score || left.id.localeCompare(right.id),
          );
          if (scores.length > 100) scores.pop();
        }
      }
      return scores;
    } catch {
      deps.logger.warn('向量检索已降级。');
      return [];
    }
  }
  return {
    ...config,
    status,
    resume: () => schedule('startup'),
    reindex,
    refreshPages: () => schedule('pages'),
    rank,
    update(input: Parameters<typeof config.update>[0]) {
      const { changed, settings } = config.update(input);
      if (changed) reindex();
      return settings;
    },
    async stop() {
      stopped = true;
      abort.abort();
      if (timer) clearTimeout(timer);
      if (retryTimer) clearTimeout(retryTimer);
      await active;
    },
  };
}
export type EmbeddingService = ReturnType<typeof createEmbeddingService>;
