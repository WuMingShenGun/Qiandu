import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  ExternalLink,
  Info,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  WifiOff,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  buildBookPdfRoute,
  type BookChapterSummary,
  type BookImportStatus,
  type BookSummary,
  type CapabilitiesResponse,
} from '@qiandu/shared';
import { capabilitiesClient } from '../lib/capabilities-client.ts';
import { buildBookReadHashUrl } from '../lib/hash-route.ts';
import { libraryClient } from '../lib/library-client.ts';
import { isGenuineNetworkError } from '../lib/network-error.ts';
import { offlineCache, type CachedBookMetadata } from '../lib/offline-cache.ts';
import { readingPositionStore } from '../lib/reading-position.ts';
import { BookCoverArt } from './editorial/EditorialArtwork.tsx';
import { BookPrepProgressSection } from './book-detail/BookPrepProgressSection.tsx';
import { BookReadingSettings } from './book-detail/BookReadingSettings.tsx';
import {
  RedetectChaptersDialog,
  useRedetectChapters,
} from './book-detail/RedetectChaptersDialog.tsx';
import { ReflectiveStructureSection } from './book-detail/ReflectiveStructureSection.tsx';
import { GraphEntryLink } from './book-detail/GraphEntryLink.tsx';

interface BookDetailPanelProps {
  readonly bookId: string;
  readonly isOffline?: boolean;
}

const IMPORT_STATUS_LABELS: Readonly<Record<BookImportStatus, string>> = {
  uploading: '上传建档中',
  parsing: '后台解析中',
  parse_failed: '解析失败（可断点重试）',
  parse_canceled: '已取消解析（可继续）',
  readable: '已就绪可读',
};

type BookDetailState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly book: BookSummary;
      readonly chapters: readonly BookChapterSummary[];
      readonly capabilities: CapabilitiesResponse | null;
      readonly offline: false;
    }
  | {
      readonly status: 'offline';
      readonly book: CachedBookMetadata;
      readonly offline: true;
    }
  | { readonly status: 'error'; readonly message: string };

export function BookDetailPanel({
  bookId,
  isOffline = false,
}: BookDetailPanelProps) {
  const [state, setState] = useState<BookDetailState>({ status: 'loading' });
  const [revision, setRevision] = useState(0);
  const redetect = useRedetectChapters(bookId, (result) => {
    setState((previous) =>
      previous.status === 'ready' && previous.book.id === bookId
        ? { ...previous, chapters: result.chapters }
        : previous,
    );
    setRevision((previous) => previous + 1);
  });

  useEffect(() => {
    const controller = new AbortController();

    async function loadOffline() {
      const cached = await offlineCache.getBook(bookId);
      if (controller.signal.aborted) {
        return;
      }
      if (cached) {
        setState({ status: 'offline', book: cached, offline: true });
      } else {
        setState({
          status: 'error',
          message: '离线状态下未找到本书缓存，请恢复联网后查看详情。',
        });
      }
    }

    async function load() {
      if (
        isOffline ||
        (typeof navigator !== 'undefined' && !navigator.onLine)
      ) {
        await loadOffline();
        return;
      }

      try {
        const [detail, caps] = await Promise.all([
          libraryClient.getBookDetail(bookId, controller.signal),
          capabilitiesClient
            .getCapabilities({ bookId, signal: controller.signal })
            .catch(() => null),
        ]);
        if (controller.signal.aborted) {
          return;
        }
        setState({
          status: 'ready',
          book: detail.book,
          chapters: detail.chapters,
          capabilities: caps,
          offline: false,
        });
        void offlineCache
          .cacheBook({
            id: detail.book.id,
            title: detail.book.title,
            readingMode: detail.book.readingMode,
            pageCount: detail.book.pageCount,
            allowOutboundContent: detail.book.allowOutboundContent,
            updatedAt: detail.book.updatedAt,
          })
          .catch(() => undefined);
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        if (isGenuineNetworkError(error)) {
          await loadOffline();
          return;
        }
        setState({
          status: 'error',
          message:
            error instanceof Error ? error.message : '无法加载书籍详情。',
        });
      }
    }

    void load();
    return () => {
      controller.abort();
    };
  }, [bookId, isOffline, revision]);

  if (
    state.status === 'loading' ||
    (state.status !== 'error' && state.book.id !== bookId)
  ) {
    return (
      <div className="flex items-center gap-2 py-8 font-sans text-xs text-[var(--qiandu-muted)]">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        <span>正在加载书籍详情…</span>
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className="space-y-4 font-sans">
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3.5 text-xs text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{state.message}</span>
        </div>
        <a
          href="#/"
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          返回书架
        </a>
      </div>
    );
  }

  const book = state.book;
  const chapters = state.status === 'ready' ? state.chapters : [];
  const aiOff =
    state.status === 'ready' && state.capabilities?.aiEnabled === false;
  const outboundDisabled = !book.allowOutboundContent;
  const readUrl = buildBookReadHashUrl(book.id);

  let quietReadingNote: string | null = null;
  if (aiOff && outboundDisabled) {
    quietReadingNote =
      '全局 AI 总开关与本书原文外发授权均已关闭，当前保持安静本地阅读模式，阅读、缩放、目录与离线缓存正常可用。';
  } else if (aiOff) {
    quietReadingNote =
      '全局 AI 总开关已关闭，当前为安静阅读模式，阅读工作台、缩放、目录与本地离线缓存不受影响。';
  } else if (outboundDisabled) {
    quietReadingNote =
      '本书已禁止原文外发，保持纯本地安静阅读，所有阅读工作台与离线只读缓存功能完整可用。';
  }

  const handlePrepareChapter = (physicalPage: number) => {
    const existing = readingPositionStore.get(book.id);
    readingPositionStore.save(book.id, {
      physicalPage,
      scrollRatio: 0,
      zoom: existing?.zoom,
    });
  };

  return (
    <div className="space-y-6 font-sans text-sm">
      <div className="flex flex-col gap-6 sm:flex-row sm:items-start">
        <div className="w-[126px] shrink-0">
          <BookCoverArt
            bookId={book.id}
            title={book.title}
            readingMode={book.readingMode}
          />
        </div>

        <div className="min-w-0 flex-1 space-y-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="font-serif text-2xl font-bold text-[var(--qiandu-ink)]">
                《{book.title}》
              </h1>
              {state.offline && (
                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--qiandu-warn-text)]">
                  <WifiOff className="h-3 w-3" aria-hidden="true" />
                  离线只读缓存
                </span>
              )}
            </div>
            {state.status === 'ready' && (
              <p className="text-xs text-[var(--qiandu-muted)]">
                {state.book.originalFilename} ·{' '}
                {IMPORT_STATUS_LABELS[state.book.importStatus]}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 pt-1 text-xs">
            <a
              href={readUrl}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 font-semibold text-[var(--qiandu-contrast)] transition hover:opacity-90"
            >
              <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
              进入阅读工作台
            </a>
            {!state.offline && (
              <a
                href={buildBookPdfRoute(book.id)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                打开原版 PDF
              </a>
            )}
            <a
              href={`#/books/${encodeURIComponent(book.id)}/notes`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
            >
              我的笔记
            </a>
            {state.status === 'ready' && book.readingMode === 'cognitive' && (
              <GraphEntryLink
                book={state.book}
                capabilities={state.capabilities}
                offline={state.offline}
              />
            )}
            <a
              href="#/"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 font-medium text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              返回书架
            </a>
          </div>
        </div>
      </div>

      {/* Calm non-blocking inline note when AI master switch is off or outbound auth is disabled */}
      {quietReadingNote && (
        <p
          role="note"
          className="flex items-center gap-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2.5 text-xs text-[var(--qiandu-muted)]"
        >
          <Info
            className="h-3.5 w-3.5 shrink-0 text-[var(--qiandu-sage)]"
            aria-hidden="true"
          />
          <span>{quietReadingNote}</span>
        </p>
      )}

      <dl className="grid grid-cols-2 gap-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs sm:grid-cols-3">
        <div>
          <dt className="text-[var(--qiandu-muted)]">阅读模式</dt>
          <dd className="mt-1 font-medium text-[var(--qiandu-ink)]">
            {book.readingMode === 'cognitive' ? '认知理解' : '阅读体悟'}
          </dd>
        </div>
        <div>
          <dt className="text-[var(--qiandu-muted)]">原文外发授权</dt>
          <dd className="mt-1 flex items-center gap-1 font-medium">
            {book.allowOutboundContent ? (
              <>
                <ShieldCheck
                  className="h-3.5 w-3.5 text-[var(--qiandu-sage)]"
                  aria-hidden="true"
                />
                允许
              </>
            ) : (
              <>
                <ShieldAlert
                  className="h-3.5 w-3.5 text-[var(--qiandu-warn-text)]"
                  aria-hidden="true"
                />
                已禁止（纯本地）
              </>
            )}
          </dd>
        </div>
        <div>
          <dt className="text-[var(--qiandu-muted)]">页数 / 章节</dt>
          <dd className="mt-1 font-mono font-medium">
            {book.pageCount} 页 · {chapters.length} 章
          </dd>
        </div>
      </dl>
      {state.status === 'ready' && !isOffline && (
        <BookReadingSettings
          key={book.id}
          book={state.book}
          onChanged={(updated) => {
            setState({ ...state, book: updated, capabilities: null });
            setRevision((previous) => previous + 1);
          }}
        />
      )}

      {state.status === 'ready' && state.book.readingGoal && (
        <section className="rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs">
          <h2 className="font-medium text-[var(--qiandu-muted)]">阅读目标</h2>
          <p className="mt-1.5 leading-relaxed text-[var(--qiandu-ink)]">
            {state.book.readingGoal}
          </p>
        </section>
      )}

      {state.status === 'ready' &&
        state.book.readingMode === 'cognitive' &&
        !isOffline &&
        state.book.id === bookId && (
          <BookPrepProgressSection
            key={`${bookId}:${revision}`}
            book={state.book}
            chapters={state.chapters}
            capabilities={state.capabilities}
            redetectPending={redetect.pending}
            redetectNotice={redetect.notice}
            redetectError={redetect.error}
            onRedetectChapters={redetect.run}
            onJump={handlePrepareChapter}
          />
        )}
      {state.status === 'ready' &&
        state.book.readingMode === 'reflective' &&
        !isOffline && (
          <ReflectiveStructureSection
            key={`${book.id}:${revision}`}
            book={state.book}
            capabilities={state.capabilities}
          />
        )}
      {book.readingMode !== 'cognitive' && chapters.length > 0 && (
        <section className="space-y-2.5 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-serif text-sm font-bold text-[var(--qiandu-ink)]">
              目录与章节
            </h2>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-[var(--qiandu-muted)]">
                点击章节直达对应页码
              </span>
              {state.status === 'ready' && !isOffline && (
                <RedetectChaptersDialog
                  disabled={state.book.importStatus !== 'readable'}
                  pending={redetect.pending}
                  hasExistingPrep={redetect.needsClearPrep}
                  hasLearningHistory={false}
                  onConfirm={redetect.run}
                />
              )}
            </div>
          </div>
          {redetect.notice && (
            <p role="status" className="text-[var(--qiandu-sage)]">
              {redetect.notice}
            </p>
          )}
          {redetect.error && (
            <p role="alert" className="text-[var(--qiandu-warn-text)]">
              {redetect.error}
            </p>
          )}
          <ol className="space-y-1.5">
            {chapters.map((chapter) => (
              <li key={chapter.id}>
                <a
                  href={readUrl}
                  onClick={() =>
                    handlePrepareChapter(chapter.startPhysicalPage)
                  }
                  className="flex w-full items-center justify-between gap-2 rounded-lg bg-[var(--qiandu-surface)] px-3 py-2 text-left transition hover:bg-[var(--qiandu-wash)]"
                >
                  <span className="truncate font-serif text-[13px] font-medium text-[var(--qiandu-ink)]">
                    {chapter.title}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] text-[var(--qiandu-muted)]">
                    p.{chapter.startPrintedPage}–{chapter.endPrintedPage}
                  </span>
                </a>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
