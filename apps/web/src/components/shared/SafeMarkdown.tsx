import { createElement, type ReactNode } from 'react';

function inline(text: string) {
  const tokens =
    /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^\][\n]+)\]\(([^\s()]+)\)/g;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(tokens)) {
    const [raw, code, bold, italic, label, href] = match;
    const key = match.index;
    nodes.push(text.slice(cursor, key));
    if (code)
      nodes.push(
        <code key={key} className="rounded bg-[var(--qiandu-wash)] px-1">
          {code}
        </code>,
      );
    else if (bold) nodes.push(<strong key={key}>{bold}</strong>);
    else if (italic) nodes.push(<em key={key}>{italic}</em>);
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
  nodes.push(text.slice(cursor));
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
          inline(heading[2]!),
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
            <li key={index}>{inline(item.replace(marker, ''))}</li>
          ))}
        </List>,
      );
    } else {
      while (cursor < lines.length && !blockStart.test(lines[cursor]!))
        cursor++;
      blocks.push(
        <p key={key}>{inline(lines.slice(key, cursor).join('\n'))}</p>,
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
