import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { MessagesSquare } from 'lucide-react';
import type {
  ReflectiveDialogueContext,
  SelectionContext,
} from '@qiandu/shared';
import { SharedDialogueDrawer } from './SharedDialogueDrawer.tsx';

export type Destination =
  | { kind: 'free_chat'; prefillDraft?: string; chapterId?: string }
  | ({ kind: 'reflective_dialogue' } & ReflectiveDialogueContext)
  | ({ kind: 'selection_query'; bookId: string } & SelectionContext)
  | { kind: 'history'; threadId: string };
type Reader = {
  offline: boolean;
  dialogueOpen: boolean;
  openDialogue: () => void;
  closeDialogue: () => void;
  refreshNotes: () => Promise<void>;
};
type Request = {
  readonly target: Destination | null;
  readonly seq: number;
};
type Controls = {
  open: boolean;
  show: (target: Destination) => void;
  close: () => void;
  resetRequest: () => void;
  register: (reader: Reader) => () => void;
  request: Request;
};
const Context = createContext<Controls | null>(null);
export function useOptionalDialogueDrawer() {
  return useContext(Context);
}
export function useDialogueDrawer() {
  const controls = useContext(Context);
  if (!controls) throw new Error('DialogueDrawerProvider missing');
  return controls;
}

export function useReaderDialogue(
  offline: boolean,
  closeSidebar: () => void,
  refreshNotes: () => Promise<void>,
  state: {
    readonly sidebarOpen: boolean;
    readonly dialogueOpen: boolean;
    readonly openDialogue: () => void;
  },
) {
  const { register, close, show, resetRequest } = useDialogueDrawer();
  const { sidebarOpen, dialogueOpen, openDialogue } = state;
  useLayoutEffect(
    () =>
      register({
        offline,
        dialogueOpen,
        openDialogue,
        closeDialogue: closeSidebar,
        refreshNotes,
      }),
    [register, offline, dialogueOpen, openDialogue, closeSidebar, refreshNotes],
  );
  useEffect(() => {
    if (!sidebarOpen) resetRequest();
  }, [sidebarOpen, resetRequest]);
  const reflect = useCallback(
    (context: ReflectiveDialogueContext) =>
      show({ kind: 'reflective_dialogue', ...context }),
    [show],
  );
  return { close, reflect };
}

export function DialogueButton({ offline }: { offline: boolean }) {
  const { open, show, close } = useDialogueDrawer();
  return (
    <button
      type="button"
      disabled={offline}
      aria-label="自由对话"
      aria-expanded={open}
      title={offline ? '离线只读，联网后可对话' : '自由对话（⌘J / Ctrl+J）'}
      onClick={() => (open ? close() : show({ kind: 'free_chat' }))}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-2 text-xs text-[var(--qiandu-accent)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
    >
      <MessagesSquare size={17} />
      <span className="hidden lg:inline">对话</span>
    </button>
  );
}

export function DialogueDrawerProvider({
  children,
  bookId,
  offline,
}: {
  children: ReactNode;
  bookId?: string;
  offline: boolean;
}) {
  const [request, setRequest] = useState<Request>({
    target: null,
    seq: 0,
  });
  const [session, setSession] = useState(0);
  const [hasOpenedDrawer, setHasOpenedDrawer] = useState(false);
  const [readerPresent, setReaderPresent] = useState(false);
  const [readerOpen, setReaderOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const reader = useRef<Reader | null>(null);
  const [width, setWidth] = useState(410);
  const register = useCallback((value: Reader) => {
    reader.current = value;
    setReaderPresent(true);
    setReaderOpen(value.dialogueOpen);
    return () => {
      if (reader.current !== value) return;
      reader.current = null;
      setReaderPresent(false);
      setReaderOpen(false);
    };
  }, []);
  const resetRequest = useCallback(() => {
    setRequest((previous) =>
      previous.target === null ? previous : { ...previous, target: null },
    );
  }, []);
  const close = useCallback(() => {
    resetRequest();
    reader.current?.closeDialogue();
  }, [resetRequest]);
  const show = useCallback(
    (next: Destination) => {
      if (offline || reader.current?.offline) return;
      if (reader.current) {
        setRequest((previous) => ({
          target: next,
          seq: previous.seq + 1,
        }));
        reader.current.openDialogue();
        return;
      }
      if (!request.target && document.activeElement instanceof HTMLElement)
        opener.current = document.activeElement;
      setSession((value) => value + 1);
      setHasOpenedDrawer(true);
      setRequest((previous) => ({
        target: next,
        seq: previous.seq + 1,
      }));
    },
    [offline, request.target],
  );
  useLayoutEffect(() => {
    if (readerPresent || request.target) return;
    if (opener.current?.isConnected)
      opener.current.focus({ preventScroll: true });
    opener.current = null;
  }, [readerPresent, request.target]);
  useEffect(() => {
    const toggle = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.isComposing ||
        event.key.toLowerCase() !== 'j'
      )
        return;
      event.preventDefault();
      if (event.repeat) return;
      const host = reader.current;
      if (host) {
        if (offline || host.offline) return;
        if (readerOpen) close();
        else show({ kind: 'free_chat' });
        return;
      }
      if (request.target) close();
      else show({ kind: 'free_chat' });
    };
    window.addEventListener('keydown', toggle);
    return () => window.removeEventListener('keydown', toggle);
  }, [close, offline, readerOpen, request.target, show]);
  const open = !offline && (readerPresent ? readerOpen : !!request.target);
  const drawerOpen = !offline && !readerPresent && !!request.target;
  return (
    <Context.Provider
      value={{ open, show, close, resetRequest, register, request }}
    >
      <div
        className="contents"
        style={
          {
            '--dialogue-width': drawerOpen ? `${width}px` : '0px',
          } as React.CSSProperties
        }
      >
        {children}
      </div>
      {hasOpenedDrawer && !offline && !readerPresent && (
        <SharedDialogueDrawer
          key={session}
          open={drawerOpen}
          bookId={bookId}
          width={width}
          resize={setWidth}
          onSaved={(id) => {
            if (id === bookId)
              void reader.current?.refreshNotes().catch(() => undefined);
          }}
        />
      )}
    </Context.Provider>
  );
}
