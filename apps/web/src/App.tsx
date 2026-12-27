import { useResponsiveShell } from './lib/use-responsive-layout.ts';
import { AlertCircle, Cpu, Loader2, RefreshCw, Shield } from 'lucide-react';
import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import type {
  AuthStatusResponse,
  BookSummary,
  HealthResponse,
  ReviewQueueSummaryResponse,
} from '@qiandu/shared';
import { AccessPrivacySettingsPanel } from './components/AccessPrivacySettingsPanel.tsx';
import { GlossarySettingsPanel } from './components/settings/GlossarySettingsPanel.tsx';
import { AuthGatePanel } from './components/AuthGatePanel.tsx';
import { BookDetailPanel } from './components/BookDetailPanel.tsx';
import { GraphPage } from './components/GraphPage.tsx';
import { NotesPage } from './components/NotesPage.tsx';
import { ReviewRoute } from './components/ReviewRoute.tsx';
import { QuizWorkshopView } from './components/quiz/QuizWorkshopView.tsx';
import { BookshelfView } from './components/bookshelf/BookshelfView.tsx';
import { AppTopBar } from './components/editorial/AppTopBar.tsx';
import { DialogueDrawerProvider } from './components/dialogue/DialogueDrawerProvider.tsx';
import { QianduBrandMark } from './components/editorial/EditorialArtwork.tsx';
import { ThemeCycleButton } from './components/ThemeCycleButton.tsx';
import { ImportWizardPanel } from './components/import-wizard/ImportWizardPanel.tsx';
import { ModelSettingsPanel } from './components/model-settings/ModelSettingsPanel.tsx';
import { OcrSettingsPanel } from './components/OcrSettingsPanel.tsx';
import { OfflineCacheControlSection } from './components/OfflineCacheControlSection.tsx';
import { OfflineReplayBootstrap } from './components/OfflineReplayBootstrap.tsx';
import { authClient } from './lib/auth-client.ts';

const ZenPdfReaderView = lazy(() =>
  import('./components/reader/ZenPdfReaderView.tsx').then((mod) => ({
    default: mod.ZenPdfReaderView,
  })),
);
import { capabilitiesClient } from './lib/capabilities-client.ts';
import {
  buildBookHashUrl,
  normalizeHashRoute,
  parseBookReadRouteId,
  parseBookReadPage,
  parseBookRouteId,
  parseBookGraphRouteId,
  parseBookQuizRouteId,
  parseBookNotesRouteId,
  parseBookReadNoteId,
  parseBookReadRange,
} from './lib/hash-route.ts';
import { fetchHealth } from './lib/health-client.ts';
import {
  isGenuineNetworkError,
  shouldEnterOfflineBootstrap,
} from './lib/network-error.ts';
import { offlineCache } from './lib/offline-cache.ts';
import { reviewEntryAvailable } from './lib/p3-entry-gates.ts';
import { setNoteWritesBlocked } from './lib/note-write-lifecycle.ts';
import { usePairHashBootstrap } from './lib/use-pair-hash-bootstrap.ts';

type BootstrapState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly health: HealthResponse;
      readonly auth: AuthStatusResponse;
    }
  | { readonly status: 'offline' }
  | { readonly status: 'error'; readonly message: string };

export function App() {
  const isMobileLayout = useResponsiveShell();
  const [hash, setHash] = useState(() => window.location.hash);
  const route = normalizeHashRoute(hash);
  const [state, setState] = useState<BootstrapState>({ status: 'loading' });
  const [searchQuery, setSearchQuery] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [reviewSummary, setReviewSummary] =
    useState<ReviewQueueSummaryResponse | null>(null);
  const [reviewAvailable, setReviewAvailable] = useState(false);

  const handleOfflineDetected = useCallback(() => {
    setNoteWritesBlocked(true);
    setReviewAvailable(false);
    setState((prev) =>
      prev.status === 'offline' ? prev : { status: 'offline' },
    );
  }, []);

  useEffect(() => {
    const controller = new AbortController();

    async function bootstrap() {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        handleOfflineDetected();
        return;
      }

      try {
        const [health, auth] = await Promise.all([
          fetchHealth(controller.signal),
          authClient.getStatus(controller.signal),
        ]);
        if (!controller.signal.aborted) {
          setNoteWritesBlocked(false);
          setState({ status: 'ready', health, auth });
        }
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        if (isGenuineNetworkError(error)) {
          const cachedBooks = await offlineCache.listBooks().catch(() => []);
          if (controller.signal.aborted) {
            return;
          }
          if (
            shouldEnterOfflineBootstrap({
              error,
              hasCachedBooks: cachedBooks.length > 0,
            })
          ) {
            handleOfflineDetected();
            return;
          }
        }
        const message =
          error instanceof Error ? error.message : '无法连接到个人服务端';
        setState({ status: 'error', message });
      }
    }

    void bootstrap();
    return () => {
      controller.abort();
    };
  }, [reloadTick, handleOfflineDetected]);

  useEffect(() => {
    if (
      state.status !== 'ready' ||
      (typeof navigator !== 'undefined' && !navigator.onLine)
    )
      return;
    const controller = new AbortController();
    void capabilitiesClient
      .get({ signal: controller.signal })
      .then((capabilities) => {
        if (!controller.signal.aborted)
          setReviewAvailable(reviewEntryAvailable(capabilities, false));
      })
      .catch(() => {
        if (!controller.signal.aborted) setReviewAvailable(false);
      });
    return () => controller.abort();
  }, [state.status, reloadTick, route]);

  const handleRefresh = useCallback(() => {
    capabilitiesClient.invalidate();
    setReviewAvailable(false);
    setState({ status: 'loading' });
    setReloadTick((count) => count + 1);
  }, []);
  const { pairNotice, isPairError } = usePairHashBootstrap(handleRefresh);

  useEffect(() => {
    const onHashChange = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onHashChange);
    window.addEventListener('online', handleRefresh);
    window.addEventListener('offline', handleOfflineDetected);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      window.removeEventListener('online', handleRefresh);
      window.removeEventListener('offline', handleOfflineDetected);
    };
  }, [handleOfflineDetected, handleRefresh]);

  const handleOpenBook = useCallback((book: BookSummary) => {
    window.location.hash = buildBookHashUrl(book.id);
  }, []);

  const readBookId = parseBookReadRouteId(route);
  const detailBookId = parseBookRouteId(route);
  const graphBookId = parseBookGraphRouteId(route);
  const quizBookId = parseBookQuizRouteId(route);
  const notesBookId = parseBookNotesRouteId(route);
  const showNotes = route === '/notes' || notesBookId !== null;
  const showAccessSettings = route === '/settings/access';
  const showGlossarySettings = route === '/settings/glossary';
  const showModelSettings = route === '/settings/models';
  const showOcrSettings = route === '/settings/ocr';
  const showImport = route === '/import';
  const showBookRead = readBookId !== null;
  const showBookDetail = detailBookId !== null;
  const showGraph = graphBookId !== null;
  const showQuiz = quizBookId !== null;
  const showReview = route === '/review';
  const showBookshelf = !(
    showAccessSettings ||
    showGlossarySettings ||
    showModelSettings ||
    showOcrSettings ||
    showImport ||
    showNotes ||
    showBookDetail ||
    showGraph ||
    showQuiz ||
    showReview ||
    showBookRead
  );

  const isOffline = state.status === 'offline';
  const requiresAuth =
    state.status === 'ready' &&
    state.auth.authMode === 'password' &&
    !state.auth.authenticated;
  const reader = showBookRead ? (
    <Suspense
      fallback={
        <div className="flex h-dvh items-center justify-center gap-2.5 bg-[var(--qiandu-canvas)] font-sans text-sm text-[var(--qiandu-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>正在加载阅读工作台…</span>
        </div>
      }
    >
      <ZenPdfReaderView
        key={readBookId}
        bookId={readBookId}
        requestedPage={parseBookReadPage(hash, readBookId)}
        requestedNoteId={parseBookReadNoteId(hash, readBookId)}
        requestedRange={parseBookReadRange(hash, readBookId)}
        isOffline={isOffline}
        onOfflineDetected={handleOfflineDetected}
        onRetryOnline={handleRefresh}
        onAuthRequired={handleRefresh}
      />
    </Suspense>
  ) : null;

  // Loading or unauthenticated password gate renders a calm Warm Paper centered card.
  if (state.status === 'loading' || state.status === 'error' || requiresAuth) {
    return (
      <div className="qiandu-scroll-screen bg-[var(--qiandu-paper)] text-[var(--qiandu-ink)]">
        <main className="mx-auto flex min-h-full max-w-xl flex-col justify-center px-5 py-12">
          <section className="rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-7 shadow-sm sm:p-8">
            <header className="mb-6 flex items-center justify-between gap-3 border-b border-[var(--qiandu-border)] pb-5">
              <QianduBrandMark />
              <ThemeCycleButton
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-accent)]"
                iconClassName="h-[18px] w-[18px]"
              />
            </header>

            {state.status === 'loading' && (
              <div className="flex items-center gap-2.5 py-6 font-sans text-sm text-[var(--qiandu-muted)]">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>正在连接个人服务端…</span>
              </div>
            )}

            {state.status === 'ready' && requiresAuth && (
              <div className="space-y-3">
                {pairNotice && (
                  <p
                    role={isPairError ? 'alert' : 'status'}
                    className="font-sans text-xs text-[var(--qiandu-warn-text)]"
                  >
                    {pairNotice}
                  </p>
                )}
                <AuthGatePanel
                  status={state.auth}
                  onAuthenticated={handleRefresh}
                />
              </div>
            )}

            {state.status === 'error' && (
              <div className="space-y-4 font-sans text-sm">
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-4 text-[var(--qiandu-warn-text)]"
                >
                  <AlertCircle
                    className="mt-0.5 h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                  <div>
                    <p className="font-medium">个人服务端暂不可达</p>
                    <p className="mt-1 text-xs">{state.message}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleRefresh}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-xs font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90"
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  重新检测连接
                </button>
              </div>
            )}
          </section>
        </main>
      </div>
    );
  }

  return (
    <DialogueDrawerProvider
      key={route}
      bookId={readBookId ?? undefined}
      offline={isOffline}
    >
      <OfflineReplayBootstrap />
      {reader ?? (
        <div className="qiandu-scroll-screen bg-[var(--qiandu-paper)] text-[var(--qiandu-ink)]">
          <AppTopBar
            mobile={isMobileLayout}
            route={route}
            isOffline={isOffline}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            showSearch={showBookshelf}
            reviewSummary={showReview ? reviewSummary : null}
            showReview={reviewAvailable && !isOffline}
          />

          {showBookshelf && (
            <BookshelfView
              searchQuery={searchQuery}
              onClearSearch={() => setSearchQuery('')}
              isOffline={isOffline}
              onOfflineDetected={handleOfflineDetected}
              onRetryOnline={handleRefresh}
            />
          )}

          {showBookDetail && (
            <main className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6">
              <section className="rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6 shadow-xs sm:p-8">
                <BookDetailPanel bookId={detailBookId} isOffline={isOffline} />
              </section>
            </main>
          )}
          {showReview && (
            <ReviewRoute onSummary={setReviewSummary} isOffline={isOffline} />
          )}

          {showGraph && (
            <GraphPage bookId={graphBookId} isOffline={isOffline} />
          )}

          {showQuiz && <QuizWorkshopView bookId={quizBookId} />}
          {showNotes && (
            <NotesPage
              key={route}
              onReload={handleRefresh}
              bookId={notesBookId ?? undefined}
              offline={isOffline}
            />
          )}

          {showImport && (
            <main className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6">
              <section className="rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6 shadow-xs sm:p-8">
                {isOffline ? (
                  <div
                    role="status"
                    className="space-y-3 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-4 font-sans text-xs text-[var(--qiandu-warn-text)]"
                  >
                    <p className="font-medium">离线只读模式下不可导入新 PDF</p>
                    <p>请恢复网络连接后再上传与解析 PDF 文档。</p>
                    <a
                      href="#/"
                      className="inline-flex rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-medium text-[var(--qiandu-ink)]"
                    >
                      返回离线书架
                    </a>
                  </div>
                ) : (
                  <ImportWizardPanel onOpenExistingBook={handleOpenBook} />
                )}
              </section>
            </main>
          )}

          {(showModelSettings ||
            showOcrSettings ||
            showAccessSettings ||
            showGlossarySettings) && (
            <main className="mx-auto w-full max-w-4xl px-4 py-8 sm:px-6">
              <nav
                aria-label="设置分区"
                className="mb-5 flex flex-wrap items-center gap-2 font-sans text-xs"
              >
                <a
                  href="#/settings/models"
                  aria-current={showModelSettings ? 'page' : undefined}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 font-medium transition ${
                    showModelSettings
                      ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]'
                      : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]'
                  }`}
                >
                  <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
                  AI 助手
                </a>
                <a
                  href="#/settings/access"
                  aria-current={showAccessSettings ? 'page' : undefined}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 font-medium transition ${
                    showAccessSettings
                      ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]'
                      : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]'
                  }`}
                >
                  <Shield className="h-3.5 w-3.5" aria-hidden="true" />
                  访问与隐私
                </a>
                <a
                  href="#/settings/glossary"
                  aria-current={showGlossarySettings ? 'page' : undefined}
                  className="inline-flex items-center rounded-lg px-3.5 py-2 font-medium"
                >
                  术语说明
                </a>
                <a
                  href="#/settings/ocr"
                  aria-current={showOcrSettings ? 'page' : undefined}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 font-medium transition ${
                    showOcrSettings
                      ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]'
                      : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]'
                  }`}
                >
                  OCR 设置
                </a>
              </nav>

              <section className="space-y-5 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6 shadow-xs sm:p-8">
                {isOffline ? (
                  <>
                    <div
                      role="status"
                      className="space-y-3 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-4 font-sans text-xs text-[var(--qiandu-warn-text)]"
                    >
                      <p className="font-medium">
                        离线状态下无法修改服务端设置
                      </p>
                      <p>
                        请恢复网络连接后再管理模型接入点、全局 AI
                        开关或登录会话。
                        {showAccessSettings
                          ? '本机已缓存的离线只读数据仍可在下方立即清理。'
                          : ''}
                      </p>
                      <button
                        type="button"
                        onClick={handleRefresh}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-medium text-[var(--qiandu-ink)]"
                      >
                        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                        重新连线
                      </button>
                    </div>
                    {showAccessSettings && (
                      <OfflineCacheControlSection showInlineFeedback />
                    )}
                  </>
                ) : showModelSettings ? (
                  <ModelSettingsPanel />
                ) : showGlossarySettings ? (
                  <GlossarySettingsPanel />
                ) : showOcrSettings ? (
                  <OcrSettingsPanel />
                ) : (
                  <AccessPrivacySettingsPanel
                    authStatus={state.auth}
                    onAuthChanged={handleRefresh}
                  />
                )}
              </section>
            </main>
          )}
        </div>
      )}
    </DialogueDrawerProvider>
  );
}
