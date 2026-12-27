import type { ReviewQueueSummaryResponse } from '@qiandu/shared';
import { BookOpenCheck, LibraryBig, NotebookPen, Settings } from 'lucide-react';

const tabs = [
  { path: '/', label: '书架', Icon: LibraryBig },
  { path: '/review', label: '今日复习', Icon: BookOpenCheck },
  { path: '/notes', label: '我的笔记', Icon: NotebookPen },
  { path: '/settings/models', label: '设置', Icon: Settings },
];

export function MobileBottomTabBar({
  route,
  counts,
  reviewAvailable = true,
}: {
  route: string;
  reviewAvailable?: boolean;
  counts?: Pick<
    ReviewQueueSummaryResponse,
    'dueCount' | 'newCount' | 'groupCount'
  > | null;
}) {
  const section = route.startsWith('/settings/')
    ? '/settings/models'
    : route.endsWith('/notes')
      ? '/notes'
      : route;
  return (
    <nav
      data-mobile-bottom-tab-bar="true"
      aria-label="底部导航"
      className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] py-1 text-xs text-[var(--qiandu-muted)]"
      style={{ paddingBottom: 'calc(4px + env(safe-area-inset-bottom))' }}
    >
      {tabs.map(({ path, label, Icon }) => {
        const disabled = path === '/review' && !reviewAvailable;
        return (
          <a
            key={path}
            aria-disabled={disabled || undefined}
            href={disabled ? undefined : '#' + path}
            aria-current={section === path ? 'page' : undefined}
            className="flex min-h-11 min-w-11 flex-col items-center justify-center gap-1 rounded-lg aria-disabled:opacity-50 aria-[current=page]:font-medium aria-[current=page]:text-[var(--qiandu-accent)]"
          >
            <Icon aria-hidden size={19} />
            {label}
            {path === '/review' && counts && (
              <small className="sr-only">
                {counts.dueCount} 到期 · {counts.newCount} 新 ·{' '}
                {counts.groupCount} 组
              </small>
            )}
          </a>
        );
      })}
    </nav>
  );
}
