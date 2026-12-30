import {
  ArrowLeft,
  BookMarked,
  ChevronLeft,
  ChevronRight,
  Crop,
  FlaskConical,
  Scan,
  Eye,
  Info,
  List,
  Minus,
  PanelRight,
  PanelRightClose,
  Plus,
  WifiOff,
} from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { formatDualPageLabel, type ReadingMode } from '@qiandu/shared';
import { buildBookHashUrl } from '../../lib/hash-route.ts';
import {
  DEFAULT_READER_ZOOM,
  MAX_READER_ZOOM,
  MIN_READER_ZOOM,
  READER_ZOOM_STEP,
} from '../../lib/reading-position.ts';
import { useTheme } from '../../lib/theme.ts';
import { DialogueButton } from '../dialogue/DialogueDrawerProvider.tsx';
import { ThemeCycleButton } from '../ThemeCycleButton.tsx';
import { sidebarToggleText } from './reader-sidebar-state.ts';
import { PageOffsetPopover } from './PageOffsetPopover.tsx';

interface ReaderZenHudProps {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly currentPhysicalPage: number;
  readonly currentPrintedPage: string;
  readonly pageOffset?: number | null;
  readonly selecting?: boolean;
  readonly renderModeToggle?: React.ReactNode;
  readonly onToggleRegion?: () => void;
  readonly cropEnabled?: boolean;
  readonly cropBusy?: boolean;
  readonly totalPages: number;
  readonly zoom: number;
  readonly pinned: boolean;
  readonly chaptersOpen: boolean;
  readonly sidebarOpen: boolean;
  readonly noteCount?: number;
  readonly isOffline: boolean;
  readonly readingMode: ReadingMode;
  readonly onTogglePin: () => void;
  readonly onToggleChapters: () => void;
  readonly onToggleSidebar: () => void;
  readonly onPrevPage: () => void;
  readonly onNextPage: () => void;
  readonly onJumpByInput: (
    rawInput: string,
    mode?: 'printed' | 'physical',
  ) => boolean;
  readonly onChangeZoom: (nextZoom: number) => void;
  readonly onToggleCrop?: () => void;
  readonly onSavePageOffset?: (nextOffset: number | null) => Promise<boolean>;
}

export function ReaderZenHud({
  bookId,
  bookTitle,
  currentPhysicalPage,
  currentPrintedPage,
  pageOffset = null,
  selecting,
  renderModeToggle,
  onToggleRegion,
  cropEnabled = false,
  cropBusy = false,
  totalPages,
  zoom,
  pinned,
  chaptersOpen,
  sidebarOpen,
  noteCount = 0,
  isOffline,
  readingMode,
  onTogglePin,
  onToggleChapters,
  onToggleSidebar,
  onPrevPage,
  onNextPage,
  onJumpByInput,
  onChangeZoom,
  onToggleCrop,
  onSavePageOffset,
}: ReaderZenHudProps) {
  const { resolvedTheme, darkPdfDim, toggleDarkPdfDim } = useTheme();
  const sidebarLabel = sidebarToggleText(readingMode, isOffline);
  const [jumpMode, setJumpMode] = useState<'printed' | 'physical'>('printed');
  const dualPageLabel = formatDualPageLabel(
    currentPhysicalPage,
    currentPrintedPage,
    pageOffset,
  );
  const activeBookPage =
    pageOffset !== null && currentPhysicalPage - pageOffset >= 1
      ? String(currentPhysicalPage - pageOffset)
      : null;
  const displayedInputDefault =
    pageOffset !== null
      ? jumpMode === 'physical'
        ? String(currentPhysicalPage)
        : (activeBookPage ?? String(currentPhysicalPage))
      : currentPrintedPage;
  const [pageInput, setPageInput] = useState(displayedInputDefault);
  const [jumpInvalid, setJumpInvalid] = useState(false);
  const composingRef = useRef(false);

  useEffect(() => {
    if (!composingRef.current) {
      setPageInput(displayedInputDefault);
      setJumpInvalid(false);
    }
  }, [displayedInputDefault]);

  const handleJumpSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (composingRef.current) {
      return;
    }
    const ok = onJumpByInput(pageInput, jumpMode);
    if (ok) {
      setJumpInvalid(false);
    } else {
      setJumpInvalid(true);
    }
  };

  return (
    <>
      {/* Whisper-thin top HUD */}
      <header className="qiandu-zen-hud pointer-events-auto absolute inset-x-0 top-0 z-20 border-b border-[var(--qiandu-border)]/80">
        <div className="mx-auto flex h-12 max-w-[1140px] items-center justify-between gap-2 px-3 font-sans text-xs sm:px-5">
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2.5">
            <a
              href="#/"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1.5 font-medium text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>书架</span>
            </a>

            <button
              type="button"
              onClick={onToggleChapters}
              aria-expanded={chaptersOpen}
              aria-label="打开章节目录"
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium transition ${
                chaptersOpen
                  ? 'bg-[var(--qiandu-wash)] text-[var(--qiandu-accent)]'
                  : 'text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]'
              }`}
            >
              <List className="h-3.5 w-3.5" aria-hidden="true" />
              <span>目录</span>
            </button>

            <span className="hidden h-4 w-px bg-[var(--qiandu-border)] sm:block" />

            <span
              title={bookTitle}
              className="truncate font-serif text-sm font-semibold text-[var(--qiandu-ink)]"
            >
              {bookTitle}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            {isOffline && (
              <span className="hidden items-center gap-1 rounded-full border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--qiandu-warn-text)] sm:inline-flex">
                <WifiOff className="h-3 w-3" aria-hidden="true" />
                离线只读
              </span>
            )}

            {renderModeToggle}
            {onToggleRegion && (
              <button
                type="button"
                title="框选读图"
                aria-label="框选读图"
                aria-pressed={selecting}
                onClick={onToggleRegion}
                className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] aria-pressed:bg-[var(--qiandu-tint)] aria-pressed:text-[var(--qiandu-accent)]"
              >
                <Scan className="size-4" aria-hidden="true" />
                <span className="hidden md:inline">框选读图</span>
              </button>
            )}
            <DialogueButton offline={isOffline} />
            {readingMode === 'cognitive' && (
              <a
                href={`#/books/${encodeURIComponent(bookId)}/quiz`}
                aria-label="深度测验工坊"
                title="深度测验工坊"
                className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
              >
                <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden lg:inline">深度测验工坊</span>
              </a>
            )}
            <a
              href={buildBookHashUrl(bookId)}
              aria-label="书籍详情"
              title="书籍详情"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
            >
              <Info className="h-4 w-4" aria-hidden="true" />
            </a>

            <button
              type="button"
              onClick={onTogglePin}
              aria-pressed={pinned}
              aria-label={pinned ? '取消固定阅读工具栏' : '固定阅读工具栏'}
              title={pinned ? '取消固定工具栏' : '固定阅读工具栏'}
              className={`inline-flex h-8 w-8 items-center justify-center rounded-lg transition ${
                pinned
                  ? 'bg-[var(--qiandu-wash)] text-[var(--qiandu-accent)]'
                  : 'text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]'
              }`}
            >
              <BookMarked className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={onToggleSidebar}
              aria-expanded={sidebarOpen}
              aria-label={sidebarOpen ? '收起阅读侧栏' : '展开阅读侧栏'}
              title={
                sidebarOpen
                  ? `收起${sidebarLabel}侧栏`
                  : `展开${sidebarLabel}侧栏`
              }
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium transition ${
                sidebarOpen
                  ? 'bg-[var(--qiandu-wash)] text-[var(--qiandu-accent)]'
                  : 'text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]'
              }`}
            >
              {sidebarOpen ? (
                <PanelRightClose className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <PanelRight className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span className="hidden sm:inline">{sidebarLabel}</span>
              {!sidebarOpen && noteCount > 0 && (
                <span
                  data-sidebar-note-count={noteCount}
                  className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[var(--qiandu-tint)] px-1 text-[10px] font-semibold text-[var(--qiandu-accent)] tabular-nums"
                >
                  {noteCount > 99 ? '99+' : noteCount}
                </span>
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Whisper-thin bottom floating pill controls */}
      <footer className="qiandu-zen-hud pointer-events-auto absolute bottom-5 left-1/2 z-20 max-w-[calc(100%_-_24px)] -translate-x-1/2 rounded-full border border-[var(--qiandu-border)] px-2.5 py-1.5 font-sans text-xs shadow-lg">
        <div className="flex items-center gap-1.5 sm:gap-2">
          {/* Page navigation & printed page jump */}
          <div className="flex items-center gap-0.5 rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)]/80 px-1 py-0.5">
            <button
              type="button"
              onClick={onPrevPage}
              disabled={currentPhysicalPage <= 1}
              aria-label="上一页"
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-accent)] disabled:opacity-35"
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            </button>

            <form
              onSubmit={handleJumpSubmit}
              className="flex items-center gap-1 px-1"
              title={
                pageOffset !== null
                  ? `${dualPageLabel} · 物理页 ${currentPhysicalPage} / ${totalPages}（可输入 pdf:页码 直跳物理页）`
                  : `印刷页 ${currentPrintedPage} · 物理页 ${currentPhysicalPage} / ${totalPages}`
              }
            >
              {pageOffset !== null ? (
                <button
                  type="button"
                  onClick={() =>
                    setJumpMode((m) =>
                      m === 'printed' ? 'physical' : 'printed',
                    )
                  }
                  aria-label="切换印刷页或 PDF 物理页跳转模式"
                  title="点击切换跳转口径（也可直接输入 pdf:页码）"
                  className="rounded px-1 py-0.5 text-[10px] font-medium text-[var(--qiandu-accent)] transition hover:bg-[var(--qiandu-wash)]"
                >
                  {jumpMode === 'physical' ? 'PDF' : '印'}
                </button>
              ) : (
                <span className="font-serif text-[11px] text-[var(--qiandu-muted)]">
                  p.
                </span>
              )}
              <input
                type="text"
                inputMode="text"
                aria-label="输入印刷页码跳转"
                value={pageInput}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={(event) => {
                  composingRef.current = false;
                  setPageInput(event.currentTarget.value);
                }}
                onChange={(event) => {
                  setPageInput(event.target.value);
                  setJumpInvalid(false);
                }}
                onBlur={() => {
                  if (
                    pageInput.trim() === '' ||
                    pageInput === displayedInputDefault
                  ) {
                    setPageInput(displayedInputDefault);
                    setJumpInvalid(false);
                  }
                }}
                className={`w-11 rounded border bg-transparent px-1 py-0.5 text-center font-serif text-xs text-[var(--qiandu-ink)] tabular-nums focus:outline-none ${
                  jumpInvalid
                    ? 'border-[var(--qiandu-danger-text)]'
                    : 'border-transparent focus:border-[var(--qiandu-accent)]'
                }`}
              />
              {pageOffset !== null ? (
                <span
                  data-dual-page-label="true"
                  className="hidden max-w-[140px] truncate text-[11px] text-[var(--qiandu-muted)] tabular-nums sm:inline"
                >
                  {dualPageLabel}
                </span>
              ) : (
                <span className="hidden text-[11px] text-[var(--qiandu-muted)] tabular-nums sm:inline">
                  / {totalPages || '—'}
                </span>
              )}
            </form>

            {!isOffline && onSavePageOffset && (
              <PageOffsetPopover
                currentPhysicalPage={currentPhysicalPage}
                pageOffset={pageOffset}
                onSavePageOffset={onSavePageOffset}
              />
            )}

            <button
              type="button"
              onClick={onNextPage}
              disabled={totalPages > 0 && currentPhysicalPage >= totalPages}
              aria-label="下一页"
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-accent)] disabled:opacity-35"
            >
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {/* Zoom controls */}
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() =>
                onChangeZoom(Math.max(MIN_READER_ZOOM, zoom - READER_ZOOM_STEP))
              }
              disabled={zoom <= MIN_READER_ZOOM}
              aria-label="缩小页面"
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-accent)] disabled:opacity-35"
            >
              <Minus className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => onChangeZoom(DEFAULT_READER_ZOOM)}
              title="点击重置为 100%"
              className="min-w-[42px] rounded-md px-1 py-1 text-center text-[11px] font-medium text-[var(--qiandu-ink)] tabular-nums transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-accent)]"
            >
              {zoom}%
            </button>
            <button
              type="button"
              onClick={() =>
                onChangeZoom(Math.min(MAX_READER_ZOOM, zoom + READER_ZOOM_STEP))
              }
              disabled={zoom >= MAX_READER_ZOOM}
              aria-label="放大页面"
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-accent)] disabled:opacity-35"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          <span className="h-4 w-px bg-[var(--qiandu-border)]" />

          {/* Auto-crop PDF white margins toggle */}
          {onToggleCrop && (
            <button
              type="button"
              onClick={onToggleCrop}
              disabled={cropBusy}
              aria-pressed={cropEnabled}
              aria-label="自动裁白边"
              title={
                cropEnabled
                  ? '关闭自动裁白边'
                  : '开启自动裁白边（奇偶页安全留白）'
              }
              className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium whitespace-nowrap transition disabled:opacity-50 ${
                cropEnabled
                  ? 'bg-[var(--qiandu-tint)] text-[var(--qiandu-accent)]'
                  : 'text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]'
              }`}
            >
              <Crop className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="hidden md:inline">
                {cropBusy ? '分析中…' : '裁白边'}
              </span>
            </button>
          )}

          {/* Three-state theme toggle */}
          <ThemeCycleButton
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-accent)]"
            iconClassName="h-3.5 w-3.5"
          />

          {/* Dark-mode PDF rendering toggle: 原色 / 柔和调暗 */}
          {resolvedTheme === 'dark' && (
            <button
              type="button"
              onClick={() => toggleDarkPdfDim()}
              aria-pressed={darkPdfDim}
              title="切换深色模式下 PDF 原色或柔和调暗"
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition ${
                darkPdfDim
                  ? 'bg-[var(--qiandu-tint)] text-[var(--qiandu-accent)]'
                  : 'text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]'
              }`}
            >
              <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{darkPdfDim ? '柔和调暗' : '原色'}</span>
            </button>
          )}
        </div>
      </footer>
    </>
  );
}
