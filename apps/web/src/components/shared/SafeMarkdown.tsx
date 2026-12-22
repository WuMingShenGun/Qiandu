import { createElement, type ReactNode } from 'react';
import { BookOpen } from 'lucide-react';
import {
  useMarkdownPageJump,
  type MarkdownPageJumpContextValue,
} from './MarkdownPageJumpContext.tsx';
import { tokenizePageCitations } from './markdown-page-citations.ts';

function renderTextWithPageJumps(
  text: string,
  keyPrefix: string,
  pageJump: MarkdownPageJumpContextValue | null,
): ReactNode {
  if (!text || !pageJump || pageJump.totalPages <= 0) return text;
  const segments = tokenizePageCitations(text, {
    totalPages: pageJump.totalPages,
    pages: pageJump.pages,
  });
  if (segments.length === 1 && segments[0]?.type === 'text') {
    return text;
  }
  return segments.map((segment, index) => {
    if (segment.type === 'text') return segment.text;
    const title = `跳转到 PDF 第 ${segment.physicalPage} 页`;
    return (
      <button
        key={`${keyPrefix}-p-${index}`}
        type="button"
        data-page-jump={segment.physicalPage}
        title={title}
        aria-label={`${segment.label}（${title}）`}
        onClick={() => pageJump.onJumpToPage(segment.physicalPage)}
        className="mx-0.5 inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-tint)] px-1.5 py-0.5 align-baseline text-[0.85em] font-medium leading-tight text-[var(--qiandu-accent)] transition hover:border-[var(--qiandu-accent)] hover:bg-[var(--qiandu-wash)]"
      >
        <BookOpen size={12} className="shrink-0" aria-hidden="true" />
        <span>{segment.label}</span>
      </button>
    );
  });
}

function inline(text: string, pageJump: MarkdownPageJumpContextValue | null) {
  const tokens =
    /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^\][\n]+)\]\(([^\s()]+)\)/g;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(tokens)) {
    const [raw, code, bold, italic, label, href] = match;
    const key = match.index;
    nodes.push(
      renderTextWithPageJumps(text.slice(cursor, key), `t-${key}`, pageJump),
    );
    if (code)
      nodes.push(
        <code key={key} className="rounded bg-[var(--qiandu-wash)] px-1">
          {code}
        </code>,
      );
    else if (bold)
      nodes.push(
        <strong key={key}>
          {renderTextWithPageJumps(bold, `b-${key}`, pageJump)}
        </strong>,
      );
    else if (italic)
      nodes.push(
        <em key={key}>
          {renderTextWithPageJumps(italic, `i-${key}`, pageJump)}
        </em>,
      );
    else if (href && /^https?:\/\//i.test(href) && URL.canParse(href)) {
      nodes.push(
        <a
          key={key}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[var(--qiandu-accent)] underline"
        >
          {label}
        </a>,
      );
    } else nodes.push(raw);
    cursor = key + raw.length;
  }
  nodes.push(
    renderTextWithPageJumps(text.slice(cursor), `e-${cursor}`, pageJump),
  );
  return nodes;
}

const blockStart = /^(?:```|#{1,6}\s|>|[-+*]\s|\d+\.\s|\s*$)/;

export function SafeMarkdown({
  children,
  className = 'text-sm',
}: {
  children: string;
  className?: string;
}) {
  const pageJump = useMarkdownPageJump();
  const lines = children.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    const key = cursor;
    const line = lines[cursor++]!;
    if (!line.trim()) continue;
    const heading = /^(#{1,6})\s+(.+)/.exec(line);
    if (line.startsWith('```')) {
      const start = cursor;
      while (cursor < lines.length && !lines[cursor]!.startsWith('```'))
        cursor++;
      blocks.push(
        <pre
          key={key}
          className="overflow-x-auto rounded-lg bg-[var(--qiandu-wash)] p-3"
        >
          <code>{lines.slice(start, cursor++).join('\n')}</code>
        </pre>,
      );
    } else if (heading) {
      blocks.push(
        createElement(
          `h${Math.max(3, heading[1]!.length)}`,
          { key, className: 'font-serif font-semibold' },
          inline(heading[2]!, null),
        ),
      );
    } else if (line.startsWith('>')) {
      while (lines[cursor]?.startsWith('>')) cursor++;
      blocks.push(
        <blockquote
          key={key}
          className="border-l-2 border-[var(--qiandu-sage)] pl-3"
        >
          {inline(
            lines
              .slice(key, cursor)
              .map((item) => item.replace(/^>\s?/, ''))
              .join('\n'),
            pageJump,
          )}
        </blockquote>,
      );
    } else if (/^(?:[-+*]|\d+\.)\s/.test(line)) {
      const ordered = /^\d/.test(line);
      const marker = ordered ? /^\d+\.\s+/ : /^[-+*]\s+/;
      const List = ordered ? 'ol' : 'ul';
      while (cursor < lines.length && marker.test(lines[cursor]!)) cursor++;
      blocks.push(
        <List
          key={key}
          className={ordered ? 'list-decimal pl-5' : 'list-disc pl-5'}
        >
          {lines.slice(key, cursor).map((item, index) => (
            <li key={index}>{inline(item.replace(marker, ''), pageJump)}</li>
          ))}
        </List>,
      );
    } else {
      while (cursor < lines.length && !blockStart.test(lines[cursor]!))
        cursor++;
      blocks.push(
        <p key={key}>
          {inline(lines.slice(key, cursor).join('\n'), pageJump)}
        </p>,
      );
    }
  }
  return (
    <div
      className={`space-y-2 ${className} leading-relaxed [overflow-wrap:anywhere]`}
    >
      {blocks}
    </div>
  );
}
