import {
  createContext,
  useContext,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import type { QuoteAnchor } from '@qiandu/shared';

interface CompanionAskPayload {
  readonly content: string;
  readonly physicalPage: number;
  readonly anchor?: QuoteAnchor;
}

type CompanionAskHandler = (payload: CompanionAskPayload) => void;

interface CompanionInterjectionBridgeValue {
  readonly mode: 'legacy' | 'dialogue';
  readonly register: (handler: CompanionAskHandler | null) => void;
  readonly ask: (payload: CompanionAskPayload) => boolean;
}

const CompanionInterjectionContext =
  createContext<CompanionInterjectionBridgeValue>({
    mode: 'legacy',
    register: () => undefined,
    ask: () => false,
  });

export function CompanionInterjectionBridge({
  mode,
  children,
}: {
  readonly mode: 'legacy' | 'dialogue';
  readonly children: ReactNode;
}) {
  const handlerRef = useRef<CompanionAskHandler | null>(null);
  const value = useMemo<CompanionInterjectionBridgeValue>(
    () => ({
      mode,
      register(handler) {
        handlerRef.current = handler;
      },
      ask(payload) {
        const handler = handlerRef.current;
        if (!handler) return false;
        handler(payload);
        return true;
      },
    }),
    [mode],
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
  readonly mode: 'legacy' | 'dialogue';
}): boolean {
  return (
    input.readingMode === 'cognitive' &&
    input.sidebarOpen &&
    input.activeTab === 'companion' &&
    input.mode === 'dialogue'
  );
}
