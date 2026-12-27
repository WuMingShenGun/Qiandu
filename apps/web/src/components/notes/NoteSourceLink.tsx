import type { NoteRecord } from '@qiandu/shared';

export function NoteSourceLink({
  note,
  title,
  chapterTitle,
  page,
  href,
  onCopy,
}: {
  note: NoteRecord;
  title: string;
  chapterTitle?: string | null;
  page: number;
  href: string;
  onCopy: () => void;
}) {
  const location =
    note.anchor.kind === 'quote' || note.anchor.kind === 'region'
      ? '第 ' + page + ' 页'
      : (chapterTitle ?? '全书体悟');
  return (
    <div className="flex flex-wrap gap-3 text-xs">
      <a href={href} className="text-[var(--qiandu-accent)]">
        {title} · {location} · 回到原文
      </a>
      <button onClick={onCopy} className="underline">
        复制定位链接
      </button>
    </div>
  );
}
