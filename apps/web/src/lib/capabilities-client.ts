import {
  API_ROUTES,
  createSystemClock,
  type CapabilitiesResponse,
  type Clock,
} from '@qiandu/shared';

export const CAPABILITIES_CACHE_TTL_MS = 60_000;

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

interface CapabilitiesClientOptions {
  readonly clock?: Clock;
  readonly fetchImpl?: FetchLike;
  readonly ttlMs?: number;
  readonly endpoint?: string;
}

export interface CapabilitiesClient {
  get(options?: {
    readonly force?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<CapabilitiesResponse>;
  getForBook(
    bookId: string,
    signal?: AbortSignal,
  ): Promise<CapabilitiesResponse>;
  getCapabilities(options?: {
    readonly bookId?: string;
    readonly force?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<CapabilitiesResponse>;
  invalidate(): void;
  peek(): CapabilitiesResponse | null;
}

interface CacheEntry {
  readonly data: CapabilitiesResponse;
  readonly expiresAtMs: number;
}

function createAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

function withCallerAbortSignal<T>(
  sharedPromise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) {
    return sharedPromise;
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    sharedPromise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function createCapabilitiesClient(
  options?: CapabilitiesClientOptions,
): CapabilitiesClient {
  const clock = options?.clock ?? createSystemClock();
  const fetchImpl: FetchLike =
    options?.fetchImpl ?? ((input, init) => fetch(input, init));
  const ttlMs = options?.ttlMs ?? CAPABILITIES_CACHE_TTL_MS;
  const endpoint = options?.endpoint ?? API_ROUTES.capabilities;

  let cached: CacheEntry | null = null;
  let inFlight: {
    readonly generation: number;
    readonly promise: Promise<CapabilitiesResponse>;
  } | null = null;
  let generation = 0;

  function peek(): CapabilitiesResponse | null {
    if (cached === null) {
      return null;
    }
    if (clock.nowMs() >= cached.expiresAtMs) {
      cached = null;
      return null;
    }
    return cached.data;
  }

  function invalidate(): void {
    generation += 1;
    cached = null;
    inFlight = null;
  }

  function get(getOptions?: {
    readonly force?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<CapabilitiesResponse> {
    if (getOptions?.signal?.aborted) {
      return Promise.reject(createAbortError(getOptions.signal));
    }

    if (getOptions?.force) {
      // Bump generation so any slower earlier in-flight fetch cannot overwrite this refresh.
      generation += 1;
      inFlight = null;
    } else {
      const fresh = peek();
      if (fresh !== null) {
        return Promise.resolve(fresh);
      }
      if (inFlight !== null) {
        return withCallerAbortSignal(inFlight.promise, getOptions?.signal);
      }
    }

    const requestGeneration = generation;
    const sharedPromise = (async () => {
      const response = await fetchImpl(endpoint, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });

      if (!response.ok) {
        throw new Error(
          `Capabilities request failed with HTTP ${response.status}`,
        );
      }

      const data = (await response.json()) as CapabilitiesResponse;
      if (generation === requestGeneration) {
        cached = {
          data,
          expiresAtMs: clock.nowMs() + ttlMs,
        };
      }
      return data;
    })();

    const tracker = { generation: requestGeneration, promise: sharedPromise };
    inFlight = tracker;

    void sharedPromise.finally(() => {
      if (inFlight === tracker) {
        inFlight = null;
      }
    });

    return withCallerAbortSignal(sharedPromise, getOptions?.signal);
  }

  async function getForBook(
    bookId: string,
    signal?: AbortSignal,
  ): Promise<CapabilitiesResponse> {
    const response = await fetchImpl(
      `${endpoint}?bookId=${encodeURIComponent(bookId)}`,
      {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        signal,
      },
    );

    if (!response.ok) {
      throw new Error(
        `Book capabilities request failed with HTTP ${response.status}`,
      );
    }

    return (await response.json()) as CapabilitiesResponse;
  }

  function getCapabilities(capOptions?: {
    readonly bookId?: string;
    readonly force?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<CapabilitiesResponse> {
    if (capOptions?.bookId) {
      return getForBook(capOptions.bookId, capOptions.signal);
    }
    return get({ force: capOptions?.force, signal: capOptions?.signal });
  }

  return {
    get,
    getForBook,
    getCapabilities,
    invalidate,
    peek,
  };
}

export const capabilitiesClient = createCapabilitiesClient();
