import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { QuoteAnchor } from '@qiandu/shared';

interface CompanionAskPayload {
  readonly content: string;
  readonly physicalPage: number;
  readonly anchor?: QuoteAnchor;
}

type CompanionAskHandler = (payload: CompanionAskPayload) => boolean;

interface CompanionInterjectionBridgeValue {
  readonly busy: boolean;
  readonly register: (handler: CompanionAskHandler | null) => void;
  readonly setBusy: (busy: boolean) => void;
  readonly ask: (payload: CompanionAskPayload) => boolean;
}

const CompanionInterjectionContext =
  createContext<CompanionInterjectionBridgeValue>({
    busy: false,
    register: () => undefined,
    setBusy: () => undefined,
    ask: () => false,
  });

export function CompanionInterjectionBridge({
  children,
}: {
  readonly children: ReactNode;
}) {
  const handlerRef = useRef<CompanionAskHandler | null>(null);
  const [busy, setBusy] = useState(false);
  const value = useMemo<CompanionInterjectionBridgeValue>(
    () => ({
      busy,
      register(handler) {
        handlerRef.current = handler;
      },
      setBusy,
      ask(payload) {
        const handler = handlerRef.current;
        if (!handler || busy) return false;
        return handler(payload) === true;
      },
    }),
    [busy],
  );
  return (
    <CompanionInterjectionContext.Provider value={value}>
      {children}
    </CompanionInterjectionContext.Provider>
  );
}

export function useCompanionInterjectionBridge() {
  return useContext(CompanionInterjectionContext);
}

export function canAskCompanionFromSelection(input: {
  readonly readingMode?: string | null;
  readonly sidebarOpen: boolean;
  readonly activeTab?: string | null;
}): boolean {
  return (
    input.readingMode === 'cognitive' &&
    input.sidebarOpen &&
    input.activeTab === 'companion'
  );
}
