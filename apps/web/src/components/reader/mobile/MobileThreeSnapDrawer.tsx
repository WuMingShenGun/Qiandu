import {
  DEFAULT_DRAWER_HEIGHT_DVH,
  readDrawerHeight,
  writeDrawerHeight,
} from '../reader-sidebar-resize.ts';
import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from 'react';

const snapHeight = { half: DEFAULT_DRAWER_HEIGHT_DVH, full: 90 };
const snaps = ['collapsed', 'half', 'full'] as const;
type Snap = (typeof snaps)[number];
const labels = { collapsed: '收起', half: '半屏', full: '全屏' };
interface Viewport {
  viewportHeight: number;
  visualViewportHeight: number;
  keyboardOpen: boolean;
  offsetTop?: number;
}

export function computeMobileDrawerStyle({
  viewportHeight,
  visualViewportHeight,
  keyboardOpen,
  offsetTop = 0,
  snap = 'half',
}: Viewport & { snap?: Snap }) {
  const shrink = viewportHeight - visualViewportHeight;
  const locked = keyboardOpen || shrink > 120;
  const height = locked
    ? Math.min(
        Math.round((viewportHeight * snapHeight.half) / 100),
        visualViewportHeight,
      )
    : snap === 'collapsed'
      ? 48
      : Math.round((viewportHeight * snapHeight[snap]) / 100);
  return {
    height: height + 'px',
    bottom: Math.max(0, shrink - offsetTop) + 'px',
  };
}

function measure(): Viewport {
  const viewport = window.visualViewport;
  const viewportHeight = window.innerHeight;
  const visualViewportHeight = viewport?.height ?? viewportHeight;
  const shrink = viewportHeight - visualViewportHeight;
  return {
    viewportHeight,
    visualViewportHeight,
    offsetTop: viewport?.offsetTop,
    keyboardOpen:
      shrink > 120 ||
      (shrink > 0 && !!document.activeElement?.matches('input,textarea')),
  };
}

interface Props {
  open: boolean;
  asideRef?: Ref<HTMLElement>;
  shareViewport?: boolean;
  children?: ReactNode;
  viewport?: Viewport;
  // Keep the same panel subtree mounted when a split window crosses the breakpoint.
  desktop?: { style: CSSProperties; separator: ReactNode; resizing: boolean };
}

export function MobileThreeSnapDrawer({
  open,
  asideRef,
  shareViewport = false,
  desktop,
  children,
  viewport,
}: Props) {
  const mobile = !desktop;
  const [bounds, setBounds] = useState(
    () => viewport ?? (typeof window !== 'undefined' ? measure() : null),
  );
  const [snap, setSnap] = useState<Snap>(() =>
    readDrawerHeight() >= (snapHeight.half + snapHeight.full) / 2
      ? 'full'
      : 'half',
  );
  function selectSnap(next: Snap) {
    if (next !== 'collapsed') writeDrawerHeight(snapHeight[next]);
    setSnap(next);
  }
  const drag = useRef<{ start: number; id: number } | null>(null);
  useLayoutEffect(() => {
    if (!mobile || !open) return;
    const visual = window.visualViewport;
    const update = () => setBounds(measure());
    update();
    window.addEventListener('resize', update);
    visual?.addEventListener('resize', update);
    visual?.addEventListener('scroll', update);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', update);
    return () => {
      window.removeEventListener('resize', update);
      visual?.removeEventListener('resize', update);
      visual?.removeEventListener('scroll', update);
      document.removeEventListener('focusin', update);
      document.removeEventListener('focusout', update);
    };
  }, [open, mobile]);
  if ((!open || !mobile) && snap === 'collapsed') setSnap('half');
  const current = bounds?.keyboardOpen ? 'half' : snap;
  const index = snaps.indexOf(current);
  function step(delta: number) {
    selectSnap(snaps[Math.max(0, Math.min(2, index + delta))]!);
  }
  const drawerStyle =
    bounds && computeMobileDrawerStyle({ ...bounds, snap: current });
  const drawer = (
    <aside
      ref={asideRef}
      role={mobile && !shareViewport ? 'dialog' : undefined}
      aria-modal={mobile && open && !shareViewport ? true : undefined}
      aria-label="阅读侧栏"
      aria-hidden={!open}
      inert={!open}
      data-state={open ? 'open' : 'closed'}
      data-resizing={desktop?.resizing ? 'true' : undefined}
      data-reader-sidebar-layout={mobile ? 'bottom-drawer' : 'right-docked'}
      data-keyboard-open={mobile && bounds?.keyboardOpen ? true : undefined}
      data-mobile-three-snap-drawer={mobile ? current : undefined}
      style={
        desktop?.style ?? {
          ...drawerStyle,
          overflowAnchor: 'none',
        }
      }
      className={
        mobile
          ? 'qiandu-reader-sidebar fixed inset-x-0 bottom-0 z-40 flex flex-col overflow-hidden rounded-t-2xl border-t border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] font-sans text-[var(--qiandu-ink)] shadow-2xl [&_input]:text-[length:max(16px,var(--text-sm))] [&_textarea]:text-[length:max(16px,var(--text-sm))]'
          : 'qiandu-reader-sidebar relative z-40 flex max-w-[42vw] shrink-0 flex-col border-l border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] font-sans text-[var(--qiandu-ink)] shadow-2xl'
      }
    >
      {desktop ? (
        desktop.separator
      ) : (
        <div className="flex h-12 shrink-0 items-center gap-1 px-3 text-xs">
          <div
            role="separator"
            tabIndex={0}
            aria-label="拖拽或按上下方向键调整底部抽屉高度"
            aria-orientation="horizontal"
            aria-valuemin={0}
            aria-valuemax={2}
            aria-valuenow={index}
            aria-valuetext={labels[current]}
            className="flex h-11 flex-1 touch-none items-center justify-center"
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { start: event.clientY, id: event.pointerId };
            }}
            onPointerUp={(event) => {
              if (drag.current?.id !== event.pointerId) return;
              const delta = drag.current.start - event.clientY;
              drag.current = null;
              if (Math.abs(delta) > 24) step(Math.sign(delta));
            }}
            onPointerCancel={() => {
              drag.current = null;
            }}
            onKeyDown={(event) => {
              const delta = { ArrowUp: 1, ArrowDown: -1, Home: -2, End: 2 }[
                event.key
              ];
              if (!delta) return;
              event.preventDefault();
              step(delta);
            }}
          >
            <span className="h-1 w-12 rounded-full bg-[var(--qiandu-muted)]" />
          </div>
          {snaps.map((value) => (
            <button
              type="button"
              key={value}
              aria-pressed={current === value}
              onClick={() => selectSnap(value)}
              className="min-h-11 min-w-11 rounded-lg aria-pressed:bg-[var(--qiandu-wash)] aria-pressed:text-[var(--qiandu-accent)]"
            >
              {labels[value]}
            </button>
          ))}
        </div>
      )}
      <div
        hidden={mobile && current === 'collapsed'}
        className={mobile && current === 'collapsed' ? 'hidden' : 'contents'}
      >
        {children}
      </div>
    </aside>
  );
  return (
    <>
      {mobile && shareViewport && open && drawerStyle && (
        <div
          aria-hidden
          className="shrink-0 motion-safe:transition-[height]"
          style={{
            height: `calc(${drawerStyle.height} + ${drawerStyle.bottom})`,
          }}
        />
      )}
      {drawer}
    </>
  );
}
