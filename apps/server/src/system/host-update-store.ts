import {
  HOST_UPDATE_ACTIONS,
  HOST_UPDATE_PHASES,
  type HostUpdateAction,
  type HostUpdatePhase,
  type HostUpdateState,
} from '@qiandu/shared';

export type { HostUpdateAction, HostUpdatePhase, HostUpdateState };

const VALID_PHASES: ReadonlySet<string> = new Set(HOST_UPDATE_PHASES);
const VALID_ACTIONS: ReadonlySet<string> = new Set(HOST_UPDATE_ACTIONS);
const MAX_MESSAGE_LENGTH = 240;
const MAX_VERSION_LENGTH = 64;
const MAX_URL_LENGTH = 512;

function createIdleHostUpdateState(
  updatedAt: string = new Date().toISOString(),
): HostUpdateState {
  return {
    phase: 'idle',
    version: null,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: null,
    message: null,
    releasePageUrl: null,
    updatedAt,
  };
}

function sanitizeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeShortText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength);
}

function sanitizeNonNegativeBytes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

function sanitizePercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function isHostUpdateAction(value: unknown): value is HostUpdateAction {
  return typeof value === 'string' && VALID_ACTIONS.has(value);
}

export function parseHostUpdateStateMessage(
  raw: unknown,
): (Partial<HostUpdateState> & { phase: HostUpdatePhase }) | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const envelope = raw as { channel?: unknown; state?: unknown };
  if (envelope.channel !== 'qiandu:host-update') {
    return null;
  }
  if (typeof envelope.state !== 'object' || envelope.state === null) {
    return null;
  }
  const rawState = envelope.state as Record<string, unknown>;
  if (typeof rawState.phase !== 'string' || !VALID_PHASES.has(rawState.phase)) {
    return null;
  }
  const phase = rawState.phase as HostUpdatePhase;
  return {
    phase,
    version: sanitizeShortText(rawState.version, MAX_VERSION_LENGTH),
    downloadedBytes: sanitizeNonNegativeBytes(rawState.downloadedBytes),
    totalBytes: sanitizeNonNegativeBytes(rawState.totalBytes),
    percent: sanitizePercent(rawState.percent),
    message: sanitizeShortText(rawState.message, MAX_MESSAGE_LENGTH),
    releasePageUrl: sanitizeHttpUrl(rawState.releasePageUrl),
    updatedAt:
      typeof rawState.updatedAt === 'string' && rawState.updatedAt.length > 0
        ? rawState.updatedAt
        : new Date().toISOString(),
  };
}

export interface HostUpdateStore {
  get(): HostUpdateState;
  set(
    next: Partial<HostUpdateState> & { phase: HostUpdatePhase },
  ): HostUpdateState;
  onAction(listener: (action: HostUpdateAction) => void): () => void;
  dispatchAction(action: HostUpdateAction): boolean;
}

export function createHostUpdateStore(): HostUpdateStore {
  let state: HostUpdateState = createIdleHostUpdateState();
  const listeners = new Set<(action: HostUpdateAction) => void>();

  return {
    get(): HostUpdateState {
      return { ...state };
    },
    set(
      next: Partial<HostUpdateState> & { phase: HostUpdatePhase },
    ): HostUpdateState {
      const updatedAt =
        typeof next.updatedAt === 'string' && next.updatedAt.length > 0
          ? next.updatedAt
          : new Date().toISOString();
      if (next.phase === 'idle') {
        state = createIdleHostUpdateState(updatedAt);
        return { ...state };
      }
      state = {
        phase: next.phase,
        version: sanitizeShortText(next.version, MAX_VERSION_LENGTH),
        downloadedBytes: sanitizeNonNegativeBytes(next.downloadedBytes),
        totalBytes: sanitizeNonNegativeBytes(next.totalBytes),
        percent: sanitizePercent(next.percent),
        message: sanitizeShortText(next.message, MAX_MESSAGE_LENGTH),
        releasePageUrl:
          next.phase === 'error' ? sanitizeHttpUrl(next.releasePageUrl) : null,
        updatedAt,
      };
      return { ...state };
    },
    onAction(listener: (action: HostUpdateAction) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispatchAction(action: HostUpdateAction): boolean {
      if (listeners.size === 0) {
        return false;
      }
      for (const listener of [...listeners]) {
        listener(action);
      }
      return true;
    },
  };
}
