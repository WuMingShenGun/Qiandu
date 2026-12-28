import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  computeDeterministicChapterId,
  type BookSourceLanguage,
  type ChapterSource,
  type PdfParagraph,
  type SemanticBlock,
  type SpanPiece,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import {
  buildDetectedChapters,
  detectBookSourceLanguage,
  type DetectedChapter,
} from './chapter-detector.ts';
import {
  foldChapterAnchors,
  inferFlatOutlineLevels,
  isFragmentedUnhierarchicalOutline,
  mergeFragmentedFlatChapters,
  type ChapterGranularity,
  type RawChapterAnchor,
} from './chapter-granularity.ts';
import { splitPreSplitSentences } from './pdf-reflow-builder.ts';
import {
  EpubArchiveError,
  assertValidEpubArchive,
  openSafeZipBuffer,
  resolveArchiveRelativePath,
  type SafeZipReader,
} from './safe-zip-reader.ts';
import { classifyChaptersByRules } from './section-classifier.ts';

const PAGE_BLOCKS_SCHEMA_VER = 1 as const;
const EPUB_TARGET_PAGE_CHARS = 1800;

const STRIPPED_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'applet',
  'noscript',
  'template',
  'head',
]);

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const ALLOWED_RASTER_IMAGE_MIMES = new Map<string, string>([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['image/avif', 'avif'],
]);

const EXT_TO_IMAGE_MIME = new Map<string, string>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.avif', 'image/avif'],
]);

const SAFE_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  middot: '·',
  bull: '•',
};

interface XmlNode {
  readonly kind: 'element' | 'text';
  readonly tag: string; // lowercase local or full tag name for elements; '' for text
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: XmlNode[];
  readonly text: string;
}

function localName(tag: string): string {
  const colon = tag.indexOf(':');
  return colon >= 0 ? tag.slice(colon + 1) : tag;
}

function getAttr(node: XmlNode, name: string): string | undefined {
  const target = name.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(node.attrs, target)) {
    return node.attrs[target];
  }
  const targetLocal = localName(target);
  for (const [k, v] of Object.entries(node.attrs)) {
    if (localName(k) === targetLocal) {
      return v;
    }
  }
  return undefined;
}

/**
 * Safe entity decoder: only resolves the 5 XML builtins, numeric code points,
 * and a tiny hardcoded HTML punctuation table. Unknown/custom DTD entities
 * (including any XXE entity reference) are dropped silently with zero FS/network I/O.
 */
function decodeSafeEntities(raw: string): string {
  if (!raw.includes('&')) {
    return raw;
  }
  return raw.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g,
    (match, ref: string) => {
      if (ref.startsWith('#x') || ref.startsWith('#X')) {
        const code = Number.parseInt(ref.slice(2), 16);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          return String.fromCodePoint(code);
        }
        return '';
      }
      if (ref.startsWith('#')) {
        const code = Number.parseInt(ref.slice(1), 10);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          return String.fromCodePoint(code);
        }
        return '';
      }
      const lower = ref.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(SAFE_NAMED_ENTITIES, lower)) {
        return SAFE_NAMED_ENTITIES[lower]!;
      }
      // Never resolve DTD/external entities — drop unknown entity refs safely.
      void match;
      return '';
    },
  );
}

function isDangerousUrl(url: string | undefined): boolean {
  if (!url) {
    return false;
  }
  let compact = '';
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code <= 0x20 || /\s/.test(url[i]!)) {
      continue;
    }
    compact += url[i]!.toLowerCase();
  }
  return (
    compact.startsWith('javascript:') ||
    compact.startsWith('vbscript:') ||
    compact.startsWith('data:text/html') ||
    compact.startsWith('data:application/xhtml') ||
    compact.startsWith('data:image/svg+xml')
  );
}

function skipDoctype(input: string, start: number): number {
  let i = start;
  let bracketDepth = 0;
  let quote: string | null = null;
  while (i < input.length) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === '>' && bracketDepth === 0) {
      return i + 1;
    }
    i += 1;
  }
  return input.length;
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = rawAttrs.length;

  while (i < len) {
    while (i < len && /\s/.test(rawAttrs[i]!)) {
      i += 1;
    }
    if (i >= len || rawAttrs[i] === '/') {
      break;
    }
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(rawAttrs[i]!)) {
      i += 1;
    }
    const name = rawAttrs.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/.test(rawAttrs[i]!)) {
      i += 1;
    }

    let value = '';
    if (i < len && rawAttrs[i] === '=') {
      i += 1;
      while (i < len && /\s/.test(rawAttrs[i]!)) {
        i += 1;
      }
      if (i < len && (rawAttrs[i] === '"' || rawAttrs[i] === "'")) {
        const quote = rawAttrs[i]!;
        i += 1;
        const valStart = i;
        while (i < len && rawAttrs[i] !== quote) {
          i += 1;
        }
        value = decodeSafeEntities(rawAttrs.slice(valStart, i));
        if (i < len) {
          i += 1;
        }
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(rawAttrs[i]!)) {
          i += 1;
        }
        value = decodeSafeEntities(rawAttrs.slice(valStart, i));
      }
    }

    if (name.length === 0) {
      continue;
    }
    // Strip inline event handlers (onclick, onerror, onload, etc.)
    if (name.startsWith('on')) {
      continue;
    }
    // Strip javascript:/data:text/html URLs
    if (
      (name === 'href' ||
        name === 'src' ||
        name.endsWith(':href') ||
        name === 'xlink:href' ||
        name === 'action' ||
        name === 'formaction') &&
      isDangerousUrl(value)
    ) {
      continue;
    }
    attrs[name] = value;
  }

  return attrs;
}

/**
 * Pure, XXE-free, zero-dependency XML/XHTML parser.
 * Completely ignores <!DOCTYPE ... [...]> (including <!ENTITY SYSTEM/PUBLIC>)
 * and processing instructions, never touching the filesystem or network.
 */
function parseSafeXml(xmlText: string): XmlNode {
  const input = xmlText.charCodeAt(0) === 0xfeff ? xmlText.slice(1) : xmlText;
  const root: XmlNode = {
    kind: 'element',
    tag: '#root',
    attrs: {},
    children: [],
    text: '',
  };
  const stack: XmlNode[] = [root];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const lt = input.indexOf('<', i);
    if (lt === -1) {
      const tail = input.slice(i);
      if (tail.length > 0) {
        stack[stack.length - 1]!.children.push({
          kind: 'text',
          tag: '',
          attrs: {},
          children: [],
          text: decodeSafeEntities(tail),
        });
      }
      break;
    }

    if (lt > i) {
      const chunk = input.slice(i, lt);
      stack[stack.length - 1]!.children.push({
        kind: 'text',
        tag: '',
        attrs: {},
        children: [],
        text: decodeSafeEntities(chunk),
      });
    }

    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (input.startsWith('<![CDATA[', lt)) {
      const end = input.indexOf(']]>', lt + 9);
      const cdata = end === -1 ? input.slice(lt + 9) : input.slice(lt + 9, end);
      stack[stack.length - 1]!.children.push({
        kind: 'text',
        tag: '',
        attrs: {},
        children: [],
        text: cdata,
      });
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (input.startsWith('<?', lt)) {
      const end = input.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (input.startsWith('<!', lt)) {
      i = skipDoctype(input, lt + 2);
      continue;
    }

    // Closing tag
    if (input[lt + 1] === '/') {
      const gt = input.indexOf('>', lt + 2);
      if (gt === -1) {
        break;
      }
      const closeTag = input
        .slice(lt + 2, gt)
        .trim()
        .toLowerCase();
      const closeLocal = localName(closeTag);
      for (let s = stack.length - 1; s >= 1; s -= 1) {
        if (
          stack[s]!.tag === closeTag ||
          localName(stack[s]!.tag) === closeLocal
        ) {
          stack.length = s;
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    // Opening or self-closing tag
    let cursor = lt + 1;
    let quote: string | null = null;
    while (cursor < len) {
      const ch = input[cursor]!;
      if (quote !== null) {
        if (ch === quote) {
          quote = null;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      cursor += 1;
    }
    if (cursor >= len) {
      break;
    }

    const inner = input.slice(lt + 1, cursor);
    const trimmed = inner.trim();
    const selfClosing = trimmed.endsWith('/');
    const body = selfClosing ? trimmed.slice(0, -1) : trimmed;
    const match = /^([^\s/>]+)/.exec(body);
    if (!match) {
      i = cursor + 1;
      continue;
    }

    const tag = match[1]!.toLowerCase();
    const rawAttrs = body.slice(match[0]!.length);
    const attrs = parseAttributes(rawAttrs);
    const elem: XmlNode = {
      kind: 'element',
      tag,
      attrs,
      children: [],
      text: '',
    };

    stack[stack.length - 1]!.children.push(elem);

    if (!selfClosing && !VOID_TAGS.has(localName(tag))) {
      stack.push(elem);
    }

    i = cursor + 1;
  }

  return root;
}

function findElements(
  node: XmlNode,
  predicate: (el: XmlNode) => boolean,
  results: XmlNode[] = [],
): XmlNode[] {
  for (const child of node.children) {
    if (child.kind === 'element') {
      if (predicate(child)) {
        results.push(child);
      }
      findElements(child, predicate, results);
    }
  }
  return results;
}

function findFirstElement(
  node: XmlNode,
  predicate: (el: XmlNode) => boolean,
): XmlNode | undefined {
  for (const child of node.children) {
    if (child.kind === 'element') {
      if (predicate(child)) {
        return child;
      }
      const nested = findFirstElement(child, predicate);
      if (nested) {
        return nested;
      }
    }
  }
  return undefined;
}

function extractPlainText(node: XmlNode, collapseWhitespace = true): string {
  const parts: string[] = [];
  const walk = (cur: XmlNode) => {
    if (cur.kind === 'text') {
      parts.push(cur.text);
      return;
    }
    const ln = localName(cur.tag);
    if (STRIPPED_TAGS.has(ln)) {
      return;
    }
    if (ln === 'br') {
      parts.push('\n');
      return;
    }
    for (const child of cur.children) {
      walk(child);
    }
  };
  walk(node);
  const joined = parts.join('');
  return collapseWhitespace ? joined.replace(/\s+/g, ' ').trim() : joined;
}

function sniffImageDimensions(
  bytes: Buffer,
  mimeType: string,
): { readonly width: number | null; readonly height: number | null } {
  try {
    if (
      mimeType === 'image/png' &&
      bytes.length >= 24 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      if (width > 0 && height > 0) {
        return { width, height };
      }
    }
    if (
      mimeType === 'image/gif' &&
      bytes.length >= 10 &&
      bytes.subarray(0, 3).toString('ascii') === 'GIF'
    ) {
      const width = bytes.readUInt16LE(6);
      const height = bytes.readUInt16LE(8);
      if (width > 0 && height > 0) {
        return { width, height };
      }
    }
    if (
      mimeType === 'image/jpeg' &&
      bytes.length >= 4 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8
    ) {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = bytes[offset + 1]!;
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          const height = bytes.readUInt16BE(offset + 5);
          const width = bytes.readUInt16BE(offset + 7);
          if (width > 0 && height > 0) {
            return { width, height };
          }
          break;
        }
        const segLen = bytes.readUInt16BE(offset + 2);
        if (segLen < 2) {
          break;
        }
        offset += 2 + segLen;
      }
    }
  } catch {
    return { width: null, height: null };
  }
  return { width: null, height: null };
}

interface ManifestItem {
  readonly id: string;
  readonly href: string;
  readonly archivePath: string;
  readonly mediaType: string;
  readonly properties: ReadonlySet<string>;
}

interface SpineItem {
  readonly idref: string;
  readonly archivePath: string;
  readonly mediaType: string;
  readonly linear: boolean;
}

interface TocEntry {
  readonly title: string;
  readonly archivePath: string;
  readonly level: number;
}

interface EpubMetadata {
  readonly title: string | null;
  readonly author: string | null;
  readonly language: string | null;
}

interface ExtractedEpubImage {
  readonly logicalKey: string;
  readonly physicalPage: number;
  readonly mimeType: string;
  readonly ext: string;
  readonly bytes: Buffer;
  readonly width: number | null;
  readonly height: number | null;
  readonly altOrCaption: string | null;
}

interface ExtractedEpubFootnote {
  readonly logicalKey: string;
  readonly physicalPage: number;
  readonly footnoteText: string;
}

export interface ParsedEpubPage {
  readonly physicalPage: number;
  readonly spineItemId: string;
  readonly printedPage: string;
  readonly canonicalText: string;
  readonly paragraphs: readonly PdfParagraph[];
  readonly hasVisualFigures: boolean;
  readonly blocks: readonly SemanticBlock[];
}

interface ParsedEpubBook {
  readonly metadata: EpubMetadata;
  readonly pages: readonly ParsedEpubPage[];
  readonly chapters: readonly DetectedChapter[];
  readonly rawChapterAnchors: readonly RawChapterAnchor[];
  readonly chapterSource: ChapterSource;
  readonly chapterConfidence: number;
  readonly images: readonly ExtractedEpubImage[];
  readonly footnotes: readonly ExtractedEpubFootnote[];
  readonly sourceLanguage: BookSourceLanguage;
}

export function detectEpubChaptersFromAnchors(
  rawAnchors: readonly RawChapterAnchor[],
  pages: readonly ParsedEpubPage[],
  chapterSource: ChapterSource,
  fallbackTitle: string,
  granularity: ChapterGranularity = 'auto',
): DetectedChapter[] {
  const totalPages = pages.length;
  if (totalPages === 0) {
    return [];
  }
  if (rawAnchors.length === 0) {
    return [
      {
        chapterIndex: 0,
        title: fallbackTitle.trim().length > 0 ? fallbackTitle.trim() : '正文',
        level: 1,
        startPhysicalPage: 1,
        endPhysicalPage: totalPages,
        startPrintedPage: '1',
        endPrintedPage: String(totalPages),
        source: 'fallback',
        confidence: 0.5,
      },
    ];
  }
  const inferred = inferFlatOutlineLevels(rawAnchors);
  const folded = foldChapterAnchors(inferred, totalPages, granularity);
  const confidence = chapterSource === 'outline' ? 0.95 : 0.7;
  return buildDetectedChapters(folded, pages, chapterSource, confidence);
}

type RawBlock =
  | {
      kind: 'heading';
      level: 1 | 2 | 3 | 4;
      text: string;
    }
  | {
      kind: 'paragraph' | 'blockquote';
      text: string;
      footnoteRefs: Array<{
        logicalKey: string;
        renderedOffset: number;
        label: string;
      }>;
    }
  | {
      kind: 'code';
      language: string | null;
      text: string;
    }
  | {
      kind: 'list';
      ordered: boolean;
      items: string[];
    }
  | {
      kind: 'figure';
      assetLogicalKey: string;
      caption: string | null;
      image: ExtractedEpubImage;
    }
  | {
      kind: 'table';
      rows: string[][];
    }
  | {
      kind: 'divider';
    };

function hasToken(attrValue: string | undefined, token: string): boolean {
  if (!attrValue) {
    return false;
  }
  return attrValue.toLowerCase().split(/\s+/).includes(token.toLowerCase());
}

function isFootnoteBodyElement(el: XmlNode): boolean {
  const ln = localName(el.tag);
  const epubType = el.attrs['epub:type'] ?? getAttr(el, 'type');
  const role = el.attrs['role'];
  if (
    hasToken(epubType, 'footnote') ||
    hasToken(epubType, 'endnote') ||
    hasToken(epubType, 'rearnote') ||
    hasToken(role, 'doc-footnote') ||
    hasToken(role, 'doc-endnote')
  ) {
    return true;
  }
  if (ln === 'aside') {
    const cls = el.attrs['class'] ?? '';
    if (/footnote|endnote/i.test(cls)) {
      return true;
    }
  }
  return false;
}

function isNoterefAnchor(el: XmlNode): boolean {
  if (localName(el.tag) !== 'a') {
    return false;
  }
  const href = el.attrs['href'];
  if (!href || !href.startsWith('#')) {
    return false;
  }
  const epubType = el.attrs['epub:type'] ?? getAttr(el, 'type');
  const role = el.attrs['role'];
  return (
    hasToken(epubType, 'noteref') ||
    hasToken(role, 'doc-noteref') ||
    /^#(?:fn|footnote|note)[-_]?\d/i.test(href)
  );
}

function parseOpf(reader: SafeZipReader): {
  readonly opfPath: string;
  readonly metadata: EpubMetadata;
  readonly manifestById: Map<string, ManifestItem>;
  readonly manifestByPath: Map<string, ManifestItem>;
  readonly spine: SpineItem[];
  readonly tocId: string | undefined;
} {
  const containerXml = reader
    .readEntry('META-INF/container.xml')
    .toString('utf8');
  const containerDoc = parseSafeXml(containerXml);
  const rootfile = findFirstElement(
    containerDoc,
    (el) => localName(el.tag) === 'rootfile',
  );
  const opfRawPath = rootfile?.attrs['full-path'];
  if (!opfRawPath) {
    throw new EpubArchiveError(
      'Invalid EPUB container.xml: missing rootfile full-path.',
    );
  }
  const opfPath = resolveArchiveRelativePath('root', opfRawPath);
  const opfXml = reader.readEntry(opfPath).toString('utf8');
  const opfDoc = parseSafeXml(opfXml);

  const titleEl = findFirstElement(
    opfDoc,
    (el) => localName(el.tag) === 'title',
  );
  const creatorEl = findFirstElement(
    opfDoc,
    (el) => localName(el.tag) === 'creator',
  );
  const langEl = findFirstElement(
    opfDoc,
    (el) => localName(el.tag) === 'language',
  );

  const metadata: EpubMetadata = {
    title: titleEl ? extractPlainText(titleEl) || null : null,
    author: creatorEl ? extractPlainText(creatorEl) || null : null,
    language: langEl ? extractPlainText(langEl) || null : null,
  };

  const manifestById = new Map<string, ManifestItem>();
  const manifestByPath = new Map<string, ManifestItem>();
  const manifestItems = findElements(
    opfDoc,
    (el) => localName(el.tag) === 'item',
  );
  for (const el of manifestItems) {
    const id = el.attrs['id'];
    const href = el.attrs['href'];
    const mediaType = (el.attrs['media-type'] ?? '').toLowerCase().trim();
    if (!id || !href) {
      continue;
    }
    const archivePath = resolveArchiveRelativePath(opfPath, href);
    const props = new Set(
      (el.attrs['properties'] ?? '')
        .toLowerCase()
        .split(/\s+/)
        .filter((p) => p.length > 0),
    );
    const item: ManifestItem = {
      id,
      href,
      archivePath,
      mediaType,
      properties: props,
    };
    manifestById.set(id, item);
    manifestByPath.set(archivePath, item);
  }

  const spineEl = findFirstElement(
    opfDoc,
    (el) => localName(el.tag) === 'spine',
  );
  const tocId = spineEl?.attrs['toc'];
  const allSpine: SpineItem[] = [];
  if (spineEl) {
    const refs = findElements(spineEl, (el) => localName(el.tag) === 'itemref');
    for (const ref of refs) {
      const idref = ref.attrs['idref'];
      if (!idref) {
        continue;
      }
      const item = manifestById.get(idref);
      if (!item) {
        continue;
      }
      allSpine.push({
        idref,
        archivePath: item.archivePath,
        mediaType: item.mediaType,
        linear: (ref.attrs['linear'] ?? 'yes').toLowerCase() !== 'no',
      });
    }
  }
  const linearSpine = allSpine.filter((s) => s.linear);
  const spine = linearSpine.length > 0 ? linearSpine : allSpine;
  if (spine.length === 0) {
    throw new EpubArchiveError('EPUB archive has an empty reading spine.');
  }

  return { opfPath, metadata, manifestById, manifestByPath, spine, tocId };
}

function parseNavTocEntries(
  reader: SafeZipReader,
  navItem: ManifestItem,
): TocEntry[] {
  if (!reader.hasEntry(navItem.archivePath)) {
    return [];
  }
  const doc = parseSafeXml(
    reader.readEntry(navItem.archivePath).toString('utf8'),
  );
  const navEl = findFirstElement(doc, (el) => {
    if (localName(el.tag) !== 'nav') {
      return false;
    }
    const epubType = el.attrs['epub:type'] ?? getAttr(el, 'type');
    return hasToken(epubType, 'toc') || hasToken(el.attrs['role'], 'doc-toc');
  });
  if (!navEl) {
    return [];
  }
  const entries: TocEntry[] = [];
  const walkList = (node: XmlNode, level: number) => {
    for (const child of node.children) {
      if (child.kind !== 'element') {
        continue;
      }
      const ln = localName(child.tag);
      if (ln === 'ol' || ln === 'ul') {
        walkList(child, level);
      } else if (ln === 'li') {
        const anchor = child.children.find(
          (c) => c.kind === 'element' && localName(c.tag) === 'a',
        );
        if (anchor?.attrs['href']) {
          const title = extractPlainText(anchor);
          if (title.length > 0) {
            try {
              const target = resolveArchiveRelativePath(
                navItem.archivePath,
                anchor.attrs['href'],
              );
              entries.push({ title, archivePath: target, level });
            } catch {
              // Ignore malformed/external TOC links.
            }
          }
        }
        for (const sub of child.children) {
          if (
            sub.kind === 'element' &&
            (localName(sub.tag) === 'ol' || localName(sub.tag) === 'ul')
          ) {
            walkList(sub, Math.min(4, level + 1));
          }
        }
      }
    }
  };
  walkList(navEl, 1);
  return entries;
}

function parseNcxTocEntries(
  reader: SafeZipReader,
  ncxItem: ManifestItem,
): TocEntry[] {
  if (!reader.hasEntry(ncxItem.archivePath)) {
    return [];
  }
  const doc = parseSafeXml(
    reader.readEntry(ncxItem.archivePath).toString('utf8'),
  );
  const navMap = findFirstElement(doc, (el) => localName(el.tag) === 'navmap');
  if (!navMap) {
    return [];
  }
  const entries: TocEntry[] = [];
  const walkPoint = (point: XmlNode, level: number) => {
    const labelEl = point.children.find(
      (c) => c.kind === 'element' && localName(c.tag) === 'navlabel',
    );
    const contentEl = point.children.find(
      (c) => c.kind === 'element' && localName(c.tag) === 'content',
    );
    const textEl = labelEl
      ? findFirstElement(labelEl, (el) => localName(el.tag) === 'text')
      : undefined;
    const title = textEl ? extractPlainText(textEl) : '';
    const src = contentEl?.attrs['src'];
    if (title.length > 0 && src) {
      try {
        const target = resolveArchiveRelativePath(ncxItem.archivePath, src);
        entries.push({ title, archivePath: target, level });
      } catch {
        // Ignore malformed/external NCX links.
      }
    }
    for (const child of point.children) {
      if (child.kind === 'element' && localName(child.tag) === 'navpoint') {
        walkPoint(child, Math.min(4, level + 1));
      }
    }
  };
  for (const child of navMap.children) {
    if (child.kind === 'element' && localName(child.tag) === 'navpoint') {
      walkPoint(child, 1);
    }
  }
  return entries;
}

function extractInlineWithFootnotes(
  node: XmlNode,
  spineItemId: string,
  footnoteBodies: ReadonlyMap<string, string>,
): {
  readonly text: string;
  readonly footnoteRefs: Array<{
    logicalKey: string;
    renderedOffset: number;
    label: string;
  }>;
} {
  let out = '';
  const refs: Array<{
    logicalKey: string;
    renderedOffset: number;
    label: string;
  }> = [];

  const appendText = (raw: string) => {
    const normalized = raw.replace(/\s+/g, ' ');
    if (normalized.length === 0) {
      return;
    }
    if (normalized === ' ' && (out.length === 0 || out.endsWith(' '))) {
      return;
    }
    out += normalized;
  };

  const walk = (cur: XmlNode) => {
    if (cur.kind === 'text') {
      appendText(cur.text);
      return;
    }
    const ln = localName(cur.tag);
    if (STRIPPED_TAGS.has(ln) || isFootnoteBodyElement(cur)) {
      return;
    }
    if (ln === 'br') {
      out = out.trimEnd() + '\n';
      return;
    }
    if (isNoterefAnchor(cur)) {
      const href = cur.attrs['href'] ?? '';
      const targetId = href.slice(1);
      const label = extractPlainText(cur) || '[*]';
      const offset = out.length;
      if (targetId.length > 0 && footnoteBodies.has(targetId)) {
        const logicalKey = `${spineItemId}#${targetId}`;
        refs.push({ logicalKey, renderedOffset: offset, label });
      }
      out += label;
      return;
    }
    for (const child of cur.children) {
      walk(child);
    }
  };

  walk(node);
  const trimmedLeading = out.length - out.trimStart().length;
  const text = out.trim();
  const adjustedRefs = refs.map((ref) => ({
    logicalKey: ref.logicalKey,
    renderedOffset: Math.max(
      0,
      Math.min(text.length, ref.renderedOffset - trimmedLeading),
    ),
    label: ref.label,
  }));
  return { text, footnoteRefs: adjustedRefs };
}

function buildPageFromRawBlocks(
  physicalPage: number,
  spineItemId: string,
  rawBlocks: readonly RawBlock[],
): {
  readonly page: ParsedEpubPage;
  readonly images: ExtractedEpubImage[];
  readonly footnotePlacements: Map<string, number>;
} {
  const textParts: string[] = [];
  let cursor = 0;
  const blocks: SemanticBlock[] = [];
  const paragraphs: PdfParagraph[] = [];
  const images: ExtractedEpubImage[] = [];
  const footnotePlacements = new Map<string, number>();
  let hasVisualFigures = false;

  const appendTextSegment = (
    segment: string,
  ): { start: number; end: number } => {
    if (textParts.length > 0) {
      textParts.push('\n\n');
      cursor += 2;
    }
    const start = cursor;
    textParts.push(segment);
    cursor += segment.length;
    return { start, end: cursor };
  };

  rawBlocks.forEach((raw, idx) => {
    const blockId = `p${physicalPage}-b${idx}`;
    switch (raw.kind) {
      case 'divider': {
        blocks.push({ kind: 'divider', blockId });
        return;
      }
      case 'figure': {
        hasVisualFigures = true;
        const caption =
          raw.caption && raw.caption.trim().length > 0
            ? raw.caption.trim()
            : null;
        if (caption) {
          const { start, end } = appendTextSegment(caption);
          paragraphs.push({
            index: paragraphs.length,
            text: caption,
            startOffset: start,
            endOffset: end,
            yTop: 0,
            yBottom: 0,
            fontSize: 11,
            lineCount: 1,
          });
        }
        images.push({
          ...raw.image,
          physicalPage,
          altOrCaption: caption ?? raw.image.altOrCaption,
        });
        blocks.push({
          kind: 'figure',
          blockId,
          assetLogicalKey: raw.assetLogicalKey,
          physicalPage,
          regionBox: null,
          caption,
        });
        return;
      }
      case 'heading': {
        if (raw.text.length === 0) return;
        const { start, end } = appendTextSegment(raw.text);
        const piece: SpanPiece = {
          renderedStart: 0,
          renderedEnd: raw.text.length,
          physicalPage,
          rawStartOffset: start,
          rawEndOffset: end,
        };
        paragraphs.push({
          index: paragraphs.length,
          text: raw.text,
          startOffset: start,
          endOffset: end,
          yTop: 0,
          yBottom: 0,
          fontSize: raw.level === 1 ? 20 : raw.level === 2 ? 16 : 14,
          lineCount: 1,
        });
        blocks.push({
          kind: 'heading',
          blockId,
          level: raw.level,
          text: raw.text,
          pieces: [piece],
          sentences: splitPreSplitSentences(blockId, raw.text, [piece]),
        });
        return;
      }
      case 'paragraph':
      case 'blockquote': {
        if (raw.text.length === 0) return;
        const { start, end } = appendTextSegment(raw.text);
        const piece: SpanPiece = {
          renderedStart: 0,
          renderedEnd: raw.text.length,
          physicalPage,
          rawStartOffset: start,
          rawEndOffset: end,
        };
        for (const ref of raw.footnoteRefs) {
          if (!footnotePlacements.has(ref.logicalKey)) {
            footnotePlacements.set(ref.logicalKey, physicalPage);
          }
        }
        paragraphs.push({
          index: paragraphs.length,
          text: raw.text,
          startOffset: start,
          endOffset: end,
          yTop: 0,
          yBottom: 0,
          fontSize: 12,
          lineCount: 1,
        });
        blocks.push({
          kind: raw.kind,
          blockId,
          text: raw.text,
          pieces: [piece],
          sentences: splitPreSplitSentences(blockId, raw.text, [piece]),
          ...(raw.footnoteRefs.length > 0
            ? { footnoteRefs: raw.footnoteRefs }
            : {}),
        });
        return;
      }
      case 'code': {
        if (raw.text.length === 0) return;
        const { start, end } = appendTextSegment(raw.text);
        const piece: SpanPiece = {
          renderedStart: 0,
          renderedEnd: raw.text.length,
          physicalPage,
          rawStartOffset: start,
          rawEndOffset: end,
        };
        paragraphs.push({
          index: paragraphs.length,
          text: raw.text,
          startOffset: start,
          endOffset: end,
          yTop: 0,
          yBottom: 0,
          fontSize: 11,
          lineCount: raw.text.split('\n').length,
        });
        blocks.push({
          kind: 'code',
          blockId,
          language: raw.language,
          text: raw.text,
          pieces: [piece],
        });
        return;
      }
      case 'list': {
        const nonEmpty = raw.items.filter((item) => item.length > 0);
        if (nonEmpty.length === 0) return;
        const joined = nonEmpty.join('\n');
        const { start } = appendTextSegment(joined);
        let itemCursor = 0;
        const items = nonEmpty.map((itemText, itemIdx) => {
          const piece: SpanPiece = {
            renderedStart: 0,
            renderedEnd: itemText.length,
            physicalPage,
            rawStartOffset: start + itemCursor,
            rawEndOffset: start + itemCursor + itemText.length,
          };
          itemCursor += itemText.length + 1;
          return {
            text: itemText,
            pieces: [piece],
            sentences: splitPreSplitSentences(
              `${blockId}-i${itemIdx}`,
              itemText,
              [piece],
            ),
          };
        });
        paragraphs.push({
          index: paragraphs.length,
          text: joined,
          startOffset: start,
          endOffset: start + joined.length,
          yTop: 0,
          yBottom: 0,
          fontSize: 12,
          lineCount: nonEmpty.length,
        });
        blocks.push({
          kind: 'list',
          blockId,
          ordered: raw.ordered,
          items,
        });
        return;
      }
      case 'table': {
        if (raw.rows.length === 0) return;
        const joined = raw.rows.map((r) => r.join('\t')).join('\n');
        const { start, end } = appendTextSegment(joined);
        const piece: SpanPiece = {
          renderedStart: 0,
          renderedEnd: joined.length,
          physicalPage,
          rawStartOffset: start,
          rawEndOffset: end,
        };
        paragraphs.push({
          index: paragraphs.length,
          text: joined,
          startOffset: start,
          endOffset: end,
          yTop: 0,
          yBottom: 0,
          fontSize: 11,
          lineCount: raw.rows.length,
        });
        blocks.push({
          kind: 'table',
          blockId,
          rows: raw.rows,
          pieces: [piece],
        });
        return;
      }
    }
  });

  const canonicalText = textParts.join('');
  return {
    page: {
      physicalPage,
      spineItemId,
      printedPage: String(physicalPage),
      canonicalText,
      paragraphs,
      hasVisualFigures,
      blocks,
    },
    images,
    footnotePlacements,
  };
}

function estimateRawBlockChars(block: RawBlock): number {
  switch (block.kind) {
    case 'heading':
    case 'paragraph':
    case 'blockquote':
    case 'code':
      return block.text.length;
    case 'list':
      return block.items.reduce((sum, item) => sum + item.length + 1, 0);
    case 'table':
      return block.rows.reduce(
        (sum, row) => sum + row.reduce((s, cell) => s + cell.length + 1, 0),
        0,
      );
    case 'figure':
      return block.caption?.length ?? 0;
    case 'divider':
      return 0;
  }
}

export function parseEpubBuffer(
  epubBytes: Uint8Array,
  options?: {
    readonly targetPageChars?: number;
    readonly onlySpineItemId?: string;
    readonly startPhysicalPage?: number;
    readonly granularity?: ChapterGranularity;
    readonly onSpineProgress?: (
      processedSpines: number,
      totalSpines: number,
    ) => void;
  },
): ParsedEpubBook {
  const reader = openSafeZipBuffer(epubBytes);
  assertValidEpubArchive(reader);
  const targetPageChars = options?.targetPageChars ?? EPUB_TARGET_PAGE_CHARS;

  const { metadata, manifestById, manifestByPath, spine, tocId } =
    parseOpf(reader);
  const selectedSpine = options?.onlySpineItemId
    ? spine.filter((item) => item.idref === options.onlySpineItemId)
    : spine;
  if (options?.onlySpineItemId && selectedSpine.length === 0) {
    throw new EpubArchiveError(
      `EPUB spine item not found: "${options.onlySpineItemId}".`,
      422,
    );
  }

  const imageCache = new Map<string, ExtractedEpubImage | null>();

  function resolveRasterImage(
    xhtmlPath: string,
    rawSrc: string,
    altText: string | null,
  ): ExtractedEpubImage | null {
    if (!rawSrc || isDangerousUrl(rawSrc)) {
      return null;
    }
    let archivePath: string;
    try {
      archivePath = resolveArchiveRelativePath(xhtmlPath, rawSrc);
    } catch {
      return null;
    }
    if (imageCache.has(archivePath)) {
      const cached = imageCache.get(archivePath);
      return cached
        ? { ...cached, altOrCaption: altText ?? cached.altOrCaption }
        : null;
    }
    if (!reader.hasEntry(archivePath)) {
      imageCache.set(archivePath, null);
      return null;
    }
    const manifestItem = manifestByPath.get(archivePath);
    const mime =
      manifestItem?.mediaType &&
      ALLOWED_RASTER_IMAGE_MIMES.has(manifestItem.mediaType)
        ? manifestItem.mediaType
        : EXT_TO_IMAGE_MIME.get(extname(archivePath).toLowerCase());
    if (!mime) {
      // Strictly reject SVG or unknown non-raster types from raw embedding.
      imageCache.set(archivePath, null);
      return null;
    }
    const ext = ALLOWED_RASTER_IMAGE_MIMES.get(mime)!;
    const bytes = reader.readEntry(archivePath);
    const dims = sniffImageDimensions(bytes, mime);
    const extracted: ExtractedEpubImage = {
      logicalKey: archivePath,
      physicalPage: 1,
      mimeType: mime,
      ext,
      bytes,
      width: dims.width,
      height: dims.height,
      altOrCaption: altText,
    };
    imageCache.set(archivePath, extracted);
    return extracted;
  }

  const pages: ParsedEpubPage[] = [];
  const extractedImagesByKey = new Map<string, ExtractedEpubImage>();
  const allFootnotes = new Map<string, ExtractedEpubFootnote>();
  const spineFirstPage = new Map<string, number>();
  const spineHeadings = new Map<string, { title: string; level: number }>();

  let currentPhysicalPage = (options?.startPhysicalPage ?? 1) - 1;

  for (let sIdx = 0; sIdx < selectedSpine.length; sIdx += 1) {
    const spineItem = selectedSpine[sIdx]!;
    if (!reader.hasEntry(spineItem.archivePath)) {
      continue;
    }
    const xhtml = reader.readEntry(spineItem.archivePath).toString('utf8');
    const doc = parseSafeXml(xhtml);
    const bodyEl =
      findFirstElement(doc, (el) => localName(el.tag) === 'body') ?? doc;

    // Collect footnote bodies inside this spine first.
    const footnoteBodies = new Map<string, string>();
    const footnoteNodes = findElements(bodyEl, isFootnoteBodyElement);
    for (const fnNode of footnoteNodes) {
      const id = fnNode.attrs['id'];
      if (!id) continue;
      const text = extractPlainText(fnNode);
      if (text.length > 0) {
        footnoteBodies.set(id, text);
      }
    }

    const rawBlocks: RawBlock[] = [];
    const inlineBuffer: XmlNode[] = [];

    const flushInlineBuffer = () => {
      if (inlineBuffer.length === 0) return;
      const wrapper: XmlNode = {
        kind: 'element',
        tag: 'p',
        attrs: {},
        children: [...inlineBuffer],
        text: '',
      };
      inlineBuffer.length = 0;
      const { text, footnoteRefs } = extractInlineWithFootnotes(
        wrapper,
        spineItem.idref,
        footnoteBodies,
      );
      if (text.length > 0) {
        rawBlocks.push({ kind: 'paragraph', text, footnoteRefs });
      }
    };

    const visitElement = (el: XmlNode) => {
      const ln = localName(el.tag);
      if (STRIPPED_TAGS.has(ln) || isFootnoteBodyElement(el)) {
        return;
      }

      if (/^h[1-6]$/.test(ln)) {
        flushInlineBuffer();
        const levelNum = Math.min(4, Math.max(1, Number(ln[1]!))) as
          1 | 2 | 3 | 4;
        const text = extractPlainText(el);
        if (text.length > 0) {
          rawBlocks.push({ kind: 'heading', level: levelNum, text });
          if (
            (ln === 'h1' || ln === 'h2') &&
            !spineHeadings.has(spineItem.archivePath)
          ) {
            spineHeadings.set(spineItem.archivePath, {
              title: text,
              level: levelNum,
            });
          }
        }
        return;
      }

      if (ln === 'p') {
        flushInlineBuffer();
        // Check if paragraph only wraps an <img>
        const imgs = findElements(el, (c) => localName(c.tag) === 'img');
        const { text, footnoteRefs } = extractInlineWithFootnotes(
          el,
          spineItem.idref,
          footnoteBodies,
        );
        if (text.length > 0) {
          rawBlocks.push({ kind: 'paragraph', text, footnoteRefs });
        }
        for (const imgEl of imgs) {
          const src = imgEl.attrs['src'];
          if (!src) continue;
          const img = resolveRasterImage(
            spineItem.archivePath,
            src,
            imgEl.attrs['alt'] ?? null,
          );
          if (img) {
            rawBlocks.push({
              kind: 'figure',
              assetLogicalKey: img.logicalKey,
              caption: imgEl.attrs['alt'] ?? null,
              image: img,
            });
          }
        }
        return;
      }

      if (ln === 'blockquote') {
        flushInlineBuffer();
        const { text, footnoteRefs } = extractInlineWithFootnotes(
          el,
          spineItem.idref,
          footnoteBodies,
        );
        if (text.length > 0) {
          rawBlocks.push({ kind: 'blockquote', text, footnoteRefs });
        }
        return;
      }

      if (ln === 'pre') {
        flushInlineBuffer();
        const codeChild = findFirstElement(
          el,
          (c) => localName(c.tag) === 'code',
        );
        const cls = (
          codeChild?.attrs['class'] ??
          el.attrs['class'] ??
          ''
        ).trim();
        const langMatch = /(?:language|lang)-([A-Za-z0-9_+-]+)/i.exec(cls);
        const text = extractPlainText(el, false).replace(/^\n+|\n+$/g, '');
        if (text.length > 0) {
          rawBlocks.push({
            kind: 'code',
            language: langMatch?.[1] ?? null,
            text,
          });
        }
        return;
      }

      if (ln === 'ul' || ln === 'ol') {
        flushInlineBuffer();
        const items: string[] = [];
        for (const li of el.children) {
          if (li.kind === 'element' && localName(li.tag) === 'li') {
            const t = extractPlainText(li);
            if (t.length > 0) {
              items.push(t);
            }
          }
        }
        if (items.length > 0) {
          rawBlocks.push({ kind: 'list', ordered: ln === 'ol', items });
        }
        return;
      }

      if (ln === 'figure') {
        flushInlineBuffer();
        const captionEl = findFirstElement(
          el,
          (c) => localName(c.tag) === 'figcaption',
        );
        const caption = captionEl ? extractPlainText(captionEl) || null : null;
        const imgEl = findFirstElement(el, (c) => localName(c.tag) === 'img');
        const svgImgEl = !imgEl
          ? findFirstElement(el, (c) => localName(c.tag) === 'image')
          : undefined;
        const src =
          imgEl?.attrs['src'] ??
          svgImgEl?.attrs['href'] ??
          svgImgEl?.attrs['xlink:href'];
        if (src) {
          const img = resolveRasterImage(
            spineItem.archivePath,
            src,
            caption ?? imgEl?.attrs['alt'] ?? null,
          );
          if (img) {
            rawBlocks.push({
              kind: 'figure',
              assetLogicalKey: img.logicalKey,
              caption: caption ?? imgEl?.attrs['alt'] ?? null,
              image: img,
            });
          }
        }
        return;
      }

      if (ln === 'img') {
        flushInlineBuffer();
        const src = el.attrs['src'];
        if (src) {
          const img = resolveRasterImage(
            spineItem.archivePath,
            src,
            el.attrs['alt'] ?? null,
          );
          if (img) {
            rawBlocks.push({
              kind: 'figure',
              assetLogicalKey: img.logicalKey,
              caption: el.attrs['alt'] ?? null,
              image: img,
            });
          }
        }
        return;
      }

      if (ln === 'svg') {
        flushInlineBuffer();
        const svgImgEl = findFirstElement(
          el,
          (c) => localName(c.tag) === 'image',
        );
        const src = svgImgEl?.attrs['href'] ?? svgImgEl?.attrs['xlink:href'];
        if (src) {
          const img = resolveRasterImage(spineItem.archivePath, src, null);
          if (img) {
            rawBlocks.push({
              kind: 'figure',
              assetLogicalKey: img.logicalKey,
              caption: null,
              image: img,
            });
          }
        }
        return;
      }

      if (ln === 'table') {
        flushInlineBuffer();
        const trNodes = findElements(el, (c) => localName(c.tag) === 'tr');
        const rows: string[][] = [];
        for (const tr of trNodes) {
          const cells: string[] = [];
          for (const cell of tr.children) {
            if (
              cell.kind === 'element' &&
              (localName(cell.tag) === 'td' || localName(cell.tag) === 'th')
            ) {
              cells.push(extractPlainText(cell));
            }
          }
          if (cells.length > 0) {
            rows.push(cells);
          }
        }
        if (rows.length > 0) {
          rawBlocks.push({ kind: 'table', rows });
        }
        return;
      }

      if (ln === 'hr') {
        flushInlineBuffer();
        rawBlocks.push({ kind: 'divider' });
        return;
      }

      // Container elements: recurse so nested blocks are discovered cleanly.
      if (
        ln === 'div' ||
        ln === 'section' ||
        ln === 'article' ||
        ln === 'main' ||
        ln === 'header' ||
        ln === 'footer' ||
        ln === 'aside' ||
        ln === 'nav'
      ) {
        flushInlineBuffer();
        for (const child of el.children) {
          if (child.kind === 'text') {
            if (child.text.trim().length > 0) {
              inlineBuffer.push(child);
            }
          } else {
            visitElement(child);
          }
        }
        flushInlineBuffer();
        return;
      }

      inlineBuffer.push(el);
    };

    for (const child of bodyEl.children) {
      if (child.kind === 'text') {
        if (child.text.trim().length > 0) {
          inlineBuffer.push(child);
        }
      } else {
        visitElement(child);
      }
    }
    flushInlineBuffer();

    // Hard page break at every spine boundary (Guardrail 5):
    // Always start a brand new virtual physical_page for each spine item.
    const spineStartPage = currentPhysicalPage + 1;
    spineFirstPage.set(spineItem.archivePath, spineStartPage);

    const pageBuckets: RawBlock[][] = [];
    let bucket: RawBlock[] = [];
    let bucketChars = 0;

    for (const raw of rawBlocks) {
      const blockChars = estimateRawBlockChars(raw);
      if (bucket.length > 0 && bucketChars + blockChars > targetPageChars) {
        pageBuckets.push(bucket);
        bucket = [raw];
        bucketChars = blockChars;
      } else {
        bucket.push(raw);
        bucketChars += blockChars;
      }
    }
    if (bucket.length > 0 || pageBuckets.length === 0) {
      pageBuckets.push(bucket);
    }

    const spineFootnoteFirstPage = new Map<string, number>();
    for (const pageBucket of pageBuckets) {
      currentPhysicalPage += 1;
      const built = buildPageFromRawBlocks(
        currentPhysicalPage,
        spineItem.idref,
        pageBucket,
      );
      pages.push(built.page);
      for (const img of built.images) {
        if (!extractedImagesByKey.has(img.logicalKey)) {
          extractedImagesByKey.set(img.logicalKey, img);
        }
      }
      for (const [key, pg] of built.footnotePlacements.entries()) {
        if (!spineFootnoteFirstPage.has(key)) {
          spineFootnoteFirstPage.set(key, pg);
        }
      }
    }

    for (const [fnId, fnText] of footnoteBodies.entries()) {
      const logicalKey = `${spineItem.idref}#${fnId}`;
      allFootnotes.set(logicalKey, {
        logicalKey,
        physicalPage: spineFootnoteFirstPage.get(logicalKey) ?? spineStartPage,
        footnoteText: fnText,
      });
    }

    options?.onSpineProgress?.(sIdx + 1, selectedSpine.length);
  }

  if (pages.length === 0) {
    throw new EpubArchiveError('EPUB archive produced zero readable pages.');
  }

  // Resolve TOC: EPUB 3 nav -> EPUB 2 NCX -> spine headings -> spine fallback
  let tocEntries: TocEntry[] = [];
  let chapterSource: ChapterSource = 'outline';

  const navItem = Array.from(manifestById.values()).find((item) =>
    item.properties.has('nav'),
  );
  if (navItem) {
    tocEntries = parseNavTocEntries(reader, navItem);
  }
  if (tocEntries.length === 0) {
    const ncxItem =
      (tocId ? manifestById.get(tocId) : undefined) ??
      Array.from(manifestById.values()).find(
        (item) => item.mediaType === 'application/x-dtbncx+xml',
      );
    if (ncxItem) {
      tocEntries = parseNcxTocEntries(reader, ncxItem);
    }
  }
  if (tocEntries.length === 0) {
    chapterSource = 'heuristic';
    for (const sp of spine) {
      const heading = spineHeadings.get(sp.archivePath);
      if (heading) {
        tocEntries.push({
          title: heading.title,
          archivePath: sp.archivePath,
          level: heading.level,
        });
      }
    }
  }
  if (tocEntries.length === 0) {
    chapterSource = 'fallback';
    for (let i = 0; i < spine.length; i += 1) {
      const sp = spine[i]!;
      if (spineFirstPage.has(sp.archivePath)) {
        tocEntries.push({
          title: `Section ${i + 1}`,
          archivePath: sp.archivePath,
          level: 1,
        });
      }
    }
  }

  const rawChapterAnchors: RawChapterAnchor[] = [];
  const seenStarts = new Set<string>();
  let anchorOrder = 0;

  for (const entry of tocEntries) {
    const startPage = spineFirstPage.get(entry.archivePath);
    if (startPage === undefined) {
      continue;
    }
    const dedupeKey = `${startPage}:${entry.title}`;
    if (seenStarts.has(dedupeKey)) {
      continue;
    }
    seenStarts.add(dedupeKey);
    rawChapterAnchors.push({
      title: entry.title,
      level: Math.max(1, entry.level),
      startPhysicalPage: startPage,
      order: anchorOrder,
    });
    anchorOrder += 1;
  }

  const chapterConfidence =
    rawChapterAnchors.length === 0
      ? 0.5
      : chapterSource === 'outline'
        ? 0.95
        : 0.7;
  const chapters = detectEpubChaptersFromAnchors(
    rawChapterAnchors,
    pages,
    chapterSource,
    metadata.title ?? '正文',
    options?.granularity ?? 'auto',
  );

  return {
    metadata,
    pages,
    chapters,
    rawChapterAnchors,
    chapterSource,
    chapterConfidence,
    images: Array.from(extractedImagesByKey.values()),
    footnotes: Array.from(allFootnotes.values()),
    sourceLanguage: detectBookSourceLanguage(pages),
  };
}

export function persistExtractedEpubImages(
  dataDir: DataDirLayout,
  bookId: string,
  images: readonly ExtractedEpubImage[],
): Map<string, string> {
  const imageRelPaths = new Map<string, string>();
  if (images.length === 0) {
    return imageRelPaths;
  }
  const assetDir = dataDir.resolveRelative('derived', 'epub-assets', bookId);
  mkdirSync(assetDir.absolutePath, { recursive: true });
  for (const img of images) {
    const safeId = `img_${createHash('sha256').update(img.logicalKey).digest('hex').slice(0, 16)}`;
    const fileName = `${safeId}.${img.ext}`;
    const resolved = dataDir.resolveRelative(
      'derived',
      'epub-assets',
      bookId,
      fileName,
    );
    writeFileSync(resolved.absolutePath, img.bytes, { mode: 0o600 });
    imageRelPaths.set(img.logicalKey, resolved.relativePath);
  }
  return imageRelPaths;
}

export function persistParsedEpubBook(options: {
  readonly db: DatabaseSync;
  readonly dataDir: DataDirLayout;
  readonly bookId: string;
  readonly parsed: ParsedEpubBook;
  readonly chapters?: readonly DetectedChapter[];
  readonly nowIso: string;
}): {
  readonly pageCount: number;
  readonly chapters: readonly DetectedChapter[];
  readonly imageCount: number;
  readonly footnoteCount: number;
} {
  const { db, dataDir, bookId, parsed, nowIso } = options;
  const chapters = options.chapters ?? parsed.chapters;

  // Persist extracted raster images under derived/epub-assets/<bookId>/
  const imageRelPaths = persistExtractedEpubImages(
    dataDir,
    bookId,
    parsed.images,
  );

  const sectionFields = classifyChaptersByRules(chapters, parsed.pages);

  const persist = () => {
    db.prepare(`DELETE FROM book_page_blocks WHERE book_id = ?`).run(bookId);
    db.prepare(`DELETE FROM book_pages WHERE book_id = ?`).run(bookId);
    db.prepare(`DELETE FROM book_chapters WHERE book_id = ?`).run(bookId);
    db.prepare(`DELETE FROM book_media_assets WHERE book_id = ?`).run(bookId);

    const insertPage = db.prepare(
      `INSERT INTO book_pages (
         book_id, physical_page, layer_type, printed_page,
         canonical_text, paragraphs_json, has_native_text, char_count,
         width, height, has_visual_figures, spine_item_id, extracted_at
       )
       VALUES (?, ?, 'native', ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
    );

    const insertBlock = db.prepare(
      `INSERT INTO book_page_blocks (
         book_id, physical_page, layer_type,
         has_stitched_next_prefix, skipped_head_end_offset,
         blocks_json, schema_ver, updated_at
       )
       VALUES (?, ?, 'native', 0, 0, ?, ?, ?)`,
    );

    for (const page of parsed.pages) {
      insertPage.run(
        bookId,
        page.physicalPage,
        page.printedPage,
        page.canonicalText,
        JSON.stringify(page.paragraphs),
        page.canonicalText.trim().length > 0 ? 1 : 0,
        page.canonicalText.length,
        page.hasVisualFigures ? 1 : 0,
        page.spineItemId,
        nowIso,
      );
      insertBlock.run(
        bookId,
        page.physicalPage,
        JSON.stringify(page.blocks),
        PAGE_BLOCKS_SCHEMA_VER,
        nowIso,
      );
    }

    const insertChapter = db.prepare(
      `INSERT INTO book_chapters (
         id, book_id, chapter_index, title, level,
         start_physical_page, end_physical_page,
         start_printed_page, end_printed_page,
         source, confidence, created_at,
         section_kind, kind_source, kind_confidence, kind_disagreement,
         prep_start_physical_page, prep_end_physical_page
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const bookRow = db
      .prepare('SELECT file_hash FROM books WHERE id = ?')
      .get(bookId) as { readonly file_hash: string } | undefined;
    const fileHash = bookRow?.file_hash ?? bookId;
    const usedChapterIds = new Set<string>();

    for (const ch of chapters) {
      let chId = computeDeterministicChapterId(
        fileHash,
        ch.title,
        ch.startPhysicalPage,
      );
      let suffix = ch.chapterIndex;
      while (usedChapterIds.has(chId)) {
        chId = computeDeterministicChapterId(
          fileHash,
          `${ch.title}#${suffix++}`,
          ch.startPhysicalPage,
        );
      }
      usedChapterIds.add(chId);
      const sf = sectionFields.get(ch.chapterIndex);
      insertChapter.run(
        chId,
        bookId,
        ch.chapterIndex,
        ch.title,
        ch.level,
        ch.startPhysicalPage,
        ch.endPhysicalPage,
        ch.startPrintedPage,
        ch.endPrintedPage,
        ch.source,
        ch.confidence,
        nowIso,
        sf?.sectionKind ?? 'content',
        sf?.kindSource ?? 'rule',
        sf?.kindConfidence ?? 0.5,
        sf?.kindDisagreement ? 1 : 0,
        sf?.prepStartPhysicalPage ?? ch.startPhysicalPage,
        sf?.prepEndPhysicalPage ?? ch.endPhysicalPage,
      );
    }

    const insertAsset = db.prepare(
      `INSERT INTO book_media_assets (
         id, book_id, asset_kind, logical_key, physical_page,
         mime_type, derived_rel_path, alt_or_caption, footnote_text,
         width, height, created_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const img of parsed.images) {
      const assetId = `asset_${randomBytes(8).toString('hex')}`;
      insertAsset.run(
        assetId,
        bookId,
        'image',
        img.logicalKey,
        img.physicalPage,
        img.mimeType,
        imageRelPaths.get(img.logicalKey) ?? null,
        img.altOrCaption,
        null,
        img.width,
        img.height,
        nowIso,
      );
    }

    for (const fn of parsed.footnotes) {
      const assetId = `asset_${randomBytes(8).toString('hex')}`;
      insertAsset.run(
        assetId,
        bookId,
        'footnote',
        fn.logicalKey,
        fn.physicalPage,
        null,
        null,
        null,
        fn.footnoteText,
        null,
        null,
        nowIso,
      );
    }

    db.prepare(
      `UPDATE books
       SET file_format = 'epub',
           preferred_render_mode = 'reflow',
           source_language = ?,
           page_count = ?,
           updated_at = ?
       WHERE id = ? AND deleted_at IS NULL`,
    ).run(parsed.sourceLanguage, parsed.pages.length, nowIso, bookId);
  };

  if (db.isTransaction) {
    persist();
  } else {
    withImmediateTransaction(db, persist);
  }

  return {
    pageCount: parsed.pages.length,
    chapters,
    imageCount: parsed.images.length,
    footnoteCount: parsed.footnotes.length,
  };
}

export function parseAndPersistEpubBook(options: {
  readonly db: DatabaseSync;
  readonly dataDir: DataDirLayout;
  readonly bookId: string;
  readonly epubBytes: Uint8Array;
  readonly nowIso: string;
  readonly granularity?: ChapterGranularity;
  readonly onSpineProgress?: (
    processedSpines: number,
    totalSpines: number,
  ) => void;
}): {
  readonly pageCount: number;
  readonly chapters: readonly DetectedChapter[];
  readonly imageCount: number;
  readonly footnoteCount: number;
} {
  const granularity = options.granularity ?? 'auto';
  const parsed = parseEpubBuffer(options.epubBytes, {
    granularity,
    onSpineProgress: options.onSpineProgress,
  });
  const chapters =
    granularity === 'auto' &&
    parsed.chapterSource === 'outline' &&
    isFragmentedUnhierarchicalOutline(parsed.chapters, parsed.pages.length)
      ? mergeFragmentedFlatChapters(parsed.chapters, parsed.pages.length)
      : parsed.chapters;

  return persistParsedEpubBook({
    db: options.db,
    dataDir: options.dataDir,
    bookId: options.bookId,
    parsed,
    chapters,
    nowIso: options.nowIso,
  });
}
