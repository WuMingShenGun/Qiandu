import { MAX_PAGE_OFFSET, MIN_PAGE_OFFSET } from '@qiandu/shared';
import { SlidersHorizontal } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';

export function computePageOffsetFromBookPage(
  currentPhysicalPage: number,
  rawBookPageInput: string,
): number | null {
  const trimmed = rawBookPageInput.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const bookPage = Number(trimmed);
  if (!Number.isInteger(bookPage) || bookPage < 1) return null;
  const offset = Math.floor(currentPhysicalPage) - bookPage;
  return offset >= MIN_PAGE_OFFSET && offset <= MAX_PAGE_OFFSET ? offset : null;
}

interface PageOffsetPopoverProps {
  readonly currentPhysicalPage: number;
  readonly pageOffset: number | null;
  readonly defaultOpen?: boolean;
  readonly onSavePageOffset: (nextOffset: number | null) => Promise<boolean>;
}

export function PageOffsetPopover({
  currentPhysicalPage,
  pageOffset,
  defaultOpen = false,
  onSavePageOffset,
}: PageOffsetPopoverProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [inputValue, setInputValue] = useState(() => {
    if (pageOffset !== null) {
      const derived = currentPhysicalPage - pageOffset;
      return derived >= 1 ? String(derived) : '1';
    }
    return String(currentPhysicalPage);
  });
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [open]);

  const handleOpenToggle = () => {
    if (!open) {
      const derived =
        pageOffset !== null
          ? currentPhysicalPage - pageOffset
          : currentPhysicalPage;
      setInputValue(derived >= 1 ? String(derived) : '1');
      setErrorMsg(null);
    }
    setOpen((prev) => !prev);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const computed = computePageOffsetFromBookPage(
      currentPhysicalPage,
      inputValue,
    );
    if (computed === null) {
      setErrorMsg(
        `请输入有效的正整数纸书页码（偏移范围 ${MIN_PAGE_OFFSET}..${MAX_PAGE_OFFSET}）`,
      );
      return;
    }
    setSaving(true);
    setErrorMsg(null);
    try {
      const ok = await onSavePageOffset(computed);
      if (ok) setOpen(false);
      else setErrorMsg('保存失败，请稍后重试。');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    setErrorMsg(null);
    try {
      const ok = await onSavePageOffset(null);
      if (ok) setOpen(false);
      else setErrorMsg('恢复默认失败，请稍后重试。');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div ref={containerRef} className="relative inline-flex items-center">
      <button
        type="button"
        onClick={handleOpenToggle}
        aria-expanded={open}
        aria-label="校准印刷页码偏移"
        data-page-offset-calibrated={pageOffset !== null ? 'true' : 'false'}
        title={
          pageOffset !== null
            ? `已校准页码偏移：${pageOffset >= 0 ? `+${pageOffset}` : pageOffset}（点击修改）`
            : '校准纸书印刷页码与 PDF 物理页码的偏移'
        }
        className={`inline-flex h-7 w-7 items-center justify-center rounded-full transition ${
          pageOffset !== null
            ? 'bg-[var(--qiandu-tint)] text-[var(--qiandu-accent)]'
            : 'text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-accent)]'
        }`}
      >
        <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="校准纸书页码偏移"
          className="absolute bottom-10 left-1/2 z-30 w-64 -translate-x-1/2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 font-sans text-xs text-[var(--qiandu-ink)] shadow-xl"
        >
          <p className="mb-2 leading-relaxed text-[var(--qiandu-muted)]">
            当前这一页（PDF 第 {currentPhysicalPage} 页）在纸书上印的是第几页？
          </p>
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-2">
            <input
              type="text"
              inputMode="numeric"
              aria-label="纸书印刷页码"
              value={inputValue}
              onChange={(event) => {
                setInputValue(event.target.value);
                setErrorMsg(null);
              }}
              placeholder="例如：1"
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-canvas)] px-2.5 py-1.5 text-xs text-[var(--qiandu-ink)] tabular-nums focus:border-[var(--qiandu-accent)] focus:outline-none"
            />
            {errorMsg && (
              <p className="text-[11px] text-[var(--qiandu-danger-text)]">
                {errorMsg}
              </p>
            )}
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleReset()}
                className="rounded-lg px-2 py-1 text-[11px] text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)] disabled:opacity-50"
              >
                恢复默认
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-1 text-[11px] font-medium text-white transition hover:opacity-90 disabled:opacity-50"
              >
                保存偏移
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
