import {
  HOST_LAN_ACTIONS,
  type HostLanAction,
  type HostLanActionRequest,
  type HostLanState,
} from '@qiandu/shared';

const VALID_ACTIONS: ReadonlySet<string> = new Set(HOST_LAN_ACTIONS);
const MAX_ERROR_LENGTH = 240;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;

function createUnsupportedHostLanState(
  updatedAt: string = new Date().toISOString(),
): HostLanState {
  return {
    supported: false,
    enabled: false,
    restarting: false,
    requiresPasswordSetup: false,
    lastError: null,
    updatedAt,
  };
}

function sanitizeErrorText(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.length <= MAX_ERROR_LENGTH
    ? trimmed
    : trimmed.slice(0, MAX_ERROR_LENGTH);
}

export function parseHostLanActionRequest(
  body: Record<string, unknown>,
):
  | { readonly ok: true; readonly request: HostLanActionRequest }
  | { readonly ok: false; readonly message: string } {
  const keys = Object.keys(body);
  if (
    keys.length === 0 ||
    keys.length > 2 ||
    !keys.includes('action') ||
    keys.some((key) => key !== 'action' && key !== 'password')
  ) {
    return {
      ok: false,
      message:
        'Request body must contain "action" and optional "password" only.',
    };
  }
  const action = body.action;
  if (typeof action !== 'string' || !VALID_ACTIONS.has(action)) {
    return {
      ok: false,
      message:
        'Field "action" must be one of "enable", "disable", or "dismiss_error".',
    };
  }
  const typedAction = action as HostLanAction;
  const hasPassword = Object.prototype.hasOwnProperty.call(body, 'password');
  if (!hasPassword || body.password === undefined) {
    return { ok: true, request: { action: typedAction } };
  }
  if (typedAction !== 'enable') {
    return {
      ok: false,
      message: 'Field "password" is only allowed when action is "enable".',
    };
  }
  if (
    typeof body.password !== 'string' ||
    body.password.length < MIN_PASSWORD_LENGTH ||
    body.password.length > MAX_PASSWORD_LENGTH
  ) {
    return {
      ok: false,
      message: `Field "password" must be a string between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
    };
  }
  return {
    ok: true,
    request: { action: typedAction, password: body.password },
  };
}

export function parseHostLanStateMessage(raw: unknown): HostLanState | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const envelope = raw as { channel?: unknown; state?: unknown };
  if (envelope.channel !== 'qiandu:host-lan') {
    return null;
  }
  if (typeof envelope.state !== 'object' || envelope.state === null) {
    return null;
  }
  const rawState = envelope.state as Record<string, unknown>;
  if (
    typeof rawState.supported !== 'boolean' ||
    typeof rawState.enabled !== 'boolean' ||
    typeof rawState.restarting !== 'boolean' ||
    typeof rawState.requiresPasswordSetup !== 'boolean'
  ) {
    return null;
  }
  return {
    supported: rawState.supported,
    enabled: rawState.enabled,
    restarting: rawState.restarting,
    requiresPasswordSetup: rawState.requiresPasswordSetup,
    lastError: sanitizeErrorText(rawState.lastError),
    updatedAt:
      typeof rawState.updatedAt === 'string' && rawState.updatedAt.length > 0
        ? rawState.updatedAt
        : new Date().toISOString(),
  };
}

export interface HostLanStore {
  get(): HostLanState;
  set(
    next: Partial<HostLanState> & { readonly supported: boolean },
  ): HostLanState;
  onAction(listener: (request: HostLanActionRequest) => void): () => void;
  dispatchAction(request: HostLanActionRequest): boolean;
}

export function createHostLanStore(): HostLanStore {
  let state: HostLanState = createUnsupportedHostLanState();
  const listeners = new Set<(request: HostLanActionRequest) => void>();

  return {
    get(): HostLanState {
      return { ...state };
    },
    set(
      next: Partial<HostLanState> & { readonly supported: boolean },
    ): HostLanState {
      const updatedAt =
        typeof next.updatedAt === 'string' && next.updatedAt.length > 0
          ? next.updatedAt
          : new Date().toISOString();
      if (!next.supported) {
        state = createUnsupportedHostLanState(updatedAt);
        return { ...state };
      }
      state = {
        supported: true,
        enabled: next.enabled === true,
        restarting: next.restarting === true,
        requiresPasswordSetup: next.requiresPasswordSetup === true,
        lastError: sanitizeErrorText(next.lastError),
        updatedAt,
      };
      return { ...state };
    },
    onAction(listener: (request: HostLanActionRequest) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispatchAction(request: HostLanActionRequest): boolean {
      if (listeners.size === 0) {
        return false;
      }
      for (const listener of [...listeners]) {
        listener(request);
      }
      return true;
    },
  };
}
