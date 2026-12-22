import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  extractJsonFromModelText,
  tokenizeForFts,
  type GatewayMessage,
  type NoteAiDraftCitation,
  type NoteAiDraftRecord,
  type ReflectiveSubGenre,
} from '@qiandu/shared';
import { loadPromptTemplate } from '../cognitive/prompt-registry.ts';
import { ChatOnlyViolationError } from '../models/errors.ts';
import type { BookService } from '../library/book-service.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { rasterizePdfPage } from '../ocr/pdf-rasterizer.ts';
import type {
  BookHit,
  HybridRetrievalService,
} from '../retrieval/hybrid-retrieval.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';

const materialRules: Record<ReflectiveSubGenre, string> = {
  biography:
    '传记仅给人物身份、事件背景、时间线与当时处境。禁止提炼人生教训或成功学结论。',
  memoir:
    '回忆录仅给叙述者处境、人物关系、时间线与事件背景。禁止提炼人生教训、成功学结论或臆测动机。',
  philosophy:
    '哲学经典仅给概念出处、同词在本书的其他用法与歧义分支。禁止给出唯一正确解释或替读者完成理解。',
  literature:
    '文学散文仅列原文内前后呼应或意象复现的段落。禁止解释人物情感、定义象征、定调主题或剧透。',
  undecided:
    '体裁不确定，仅给原文中可核实的上下文与平行用例。禁止推断作者意图、总结教训或替读者作结论。',
};

export interface ResearchDeps {
  db: DatabaseSync;
  appRoot: string;
  promptsDir?: string;
  pdftoppmPath?: string;
  gateway: ModelGatewayService;
  retrieval: HybridRetrievalService;
  books: BookService;
  dataDir: DataDirLayout;
}

interface ResearchInput {
  bookId: string;
  body: string;
  quote: string | null;
  physicalPage: number | null;
  subGenre: ReflectiveSubGenre;
  category: NoteAiDraftRecord['category'];
  enhanced: boolean;
}

function searchQuery({ body, quote }: ResearchInput) {
  const text = `${quote ?? ''} ${body}`.trim();
  if (text.length <= 512) return text;
  const terms = [...new Set(tokenizeForFts(text).split(' '))].filter(
    (term) => term.length > 1 && term.length <= 64,
  );
  return (
    [...terms.slice(0, 80), ...terms.slice(80).slice(-40)]
      .join(' ')
      .slice(0, 2048) || text.slice(0, 512)
  );
}

function needsImage(db: DatabaseSync, input: ResearchInput, page: number) {
  if (
    /图表|插图|示意图|图中|表中|[图表]\s*[一二三四五六七八九十\d]|如图|这张图|\b(?:fig(?:ure)?|diagram|chart|table)\b/iu.test(
      input.body,
    )
  )
    return true;
  return !!db
    .prepare(
      `SELECT 1 FROM book_pages WHERE book_id=? AND physical_page=?
    AND (layer_type='ocr' OR has_native_text=0 OR char_count<80)`,
    )
    .get(input.bookId, page);
}

function parseDraft(
  text: string,
  hits: readonly BookHit[],
  input: ResearchInput,
) {
  const parsed = extractJsonFromModelText(text);
  if (!parsed.ok) return null;
  const result = parsed.value;
  if (
    !result ||
    typeof result !== 'object' ||
    !('summary' in result) ||
    !('citations' in result)
  )
    return null;
  const summary =
    typeof result.summary === 'string' ? result.summary.trim() : '';
  if (
    !/^(?:[^。！？!?]+[。！？!?]){2,3}$/u.test(summary) ||
    summary.length > 500 ||
    /第\s*\d+\s*页|\bp\.\s*\d+/iu.test(summary)
  )
    return null;
  if (input.category === 'disagree') {
    const comparison =
      'comparison' in result && typeof result.comparison === 'string'
        ? result.comparison.trim()
        : '';
    const conditions =
      'conditions' in result && typeof result.conditions === 'string'
        ? result.conditions.trim()
        : '';
    if (
      !comparison ||
      !conditions ||
      summary !== comparison + conditions ||
      !/另|不同|对照|相对|相比|相反|有的/u.test(comparison) ||
      !/条件|前提|如果|当|只有|限于|适用|若|取决于/u.test(conditions) ||
      /是[对错]的/u.test(summary) ||
      /事实上|正确答案|显然不对|(?:你|您|读者|作者|我|我们|他们|他|她).{0,12}(?:错了|错误|不对|才是对的|正确|应该|荒谬)|(?:完全|根本|大错特错).{0,4}(?:错|不对)|(?:支持|赞同|站在|认同).{0,8}(?:作者|读者|观点)|\b(?:you|reader|author|they|we|he|she)\b.{0,25}\b(?:wrong|right|incorrect|correct|should)\b/iu.test(
        summary,
      )
    )
      return null;
  }
  if (
    !Array.isArray(result.citations) ||
    !result.citations.length ||
    result.citations.length > 3
  )
    return null;
  const citations: Array<NoteAiDraftCitation & { chunkId: string }> = [];
  for (const citation of result.citations) {
    const quote = citation?.quote;
    if (typeof quote !== 'string' || !quote.trim() || quote.length > 500)
      return null;
    const hit = hits.find(
      (item) =>
        item.physicalPage === citation.physicalPage &&
        item.text.includes(quote),
    );
    if (!hit) return null;
    citations.push({
      physicalPage: hit.physicalPage,
      printedPage: hit.printedPage,
      chunkId: hit.id,
      quote,
    });
  }
  return { summary, citations };
}

export async function researchAnnotation(
  deps: ResearchDeps,
  input: ResearchInput,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  const { retrieval, appRoot, promptsDir, gateway, db } = deps;
  const { bookId, body, quote, category, subGenre, enhanced } = input;
  const results = await retrieval.searchBooks(searchQuery(input), {
    bookId,
    signal,
    isCurrent,
  });
  const hits = results.filter((hit) => hit.bookId === bookId).slice(0, 6);
  if (!isCurrent() || !hits.length) return null;
  const template =
    category === 'question'
      ? loadPromptTemplate(appRoot, 'note_research_question', promptsDir)
      : loadPromptTemplate(appRoot, 'note_research_disagree', promptsDir);
  const system = `${template}\n${materialRules[subGenre]}`;
  const page = input.physicalPage ?? hits[0]!.physicalPage;
  const excerpts = hits.map(({ physicalPage, text }) => ({
    physicalPage,
    text,
  }));
  function request(image?: string) {
    const text = JSON.stringify({
      body,
      quote,
      excerpts,
      imagePage: image ? page : undefined,
    });
    const content: GatewayMessage['content'] = image
      ? [
          { type: 'text', text },
          { type: 'image', mimeType: 'image/png', dataBase64: image },
        ]
      : text;
    return gateway.invoke(
      {
        bookId,
        requestId: randomUUID(),
        taskType: 'research',
        requiresVision: !!image,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content },
        ],
      },
      { signal, researchEnhanced: enhanced, ephemeral: true },
    );
  }
  let response;
  if (needsImage(db, input, page)) {
    try {
      gateway.resolver.resolveModelForTask({
        taskType: 'research',
        researchEnhanced: enhanced,
        requiresVision: true,
      });
      const rendered = await rasterizePdfPage({
        pdfPath: deps.books.resolveActiveBookPdfPath(bookId).absolutePath,
        pageNumber: page,
        dpi: 120,
        tempDir: deps.dataDir.resolveRelative('derived', bookId, 'ocr-tmp')
          .absolutePath,
        appRoot,
        pdftoppmPath: deps.pdftoppmPath,
        signal,
      });
      if (!isCurrent()) return null;
      response = await request(
        Buffer.from(rendered.pngBytes).toString('base64'),
      );
    } catch (error) {
      if (!isCurrent()) return null;
      if (error instanceof ChatOnlyViolationError) return null;
    }
  }
  const visionUsed = !!response;
  response ??= await request();
  if (!isCurrent()) return null;
  const draft = parseDraft(response.text, hits, input);
  if (!draft) return null;
  return {
    ...draft,
    title:
      category === 'question'
        ? 'AI 对这个疑问的整理'
        : 'AI 对这一观点的对照材料',
    visionUsed,
    hits,
    catalogModelId: response.execution.catalogModelId,
    modelId: response.execution.modelId,
  };
}
