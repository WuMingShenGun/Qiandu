import { resolveDefaultIdbFactory } from './offline-cache.ts';

const logoutKey = 'qiandu:note-write:last-logout';
let login = new AbortController();
let writes = new AbortController();
let watching: Promise<boolean> | undefined;

function invalidateLogin() {
  const previous = login;
  login = new AbortController();
  watching = undefined;
  previous.abort();
  if (!writes.signal.aborted) {
    writes.abort();
    writes = new AbortController();
  }
}

function listenForLogout() {
  if (!('window' in globalThis)) return null;
  try {
    const channel = new BroadcastChannel(logoutKey);
    channel.onmessage = invalidateLogin;
    return channel;
  } catch {
    return null;
  }
}

const logoutChannel = listenForLogout();
export const receivesLogoutBroadcasts = logoutChannel !== null;

export function noteLoginSignal() {
  return login.signal;
}

export function watchNoteLogin() {
  const signal = login.signal;
  watching ??= new Promise<boolean>((resolve) => {
    const request = resolveDefaultIdbFactory()?.open(logoutKey);
    if (!request) return resolve(false);
    request.onerror = () => resolve(false);
    request.onsuccess = () => {
      const database = request.result;
      if (signal.aborted) {
        database.close();
        resolve(false);
        return;
      }
      signal.addEventListener('abort', () => database.close(), { once: true });
      database.onversionchange = database.onclose = () => {
        if (!signal.aborted) invalidateLogin();
      };
      resolve(true);
    };
  }).catch(() => false);
  return watching;
}

export function endNoteWriteSession() {
  invalidateLogin();
  if (!('window' in globalThis)) return;
  try {
    logoutChannel?.postMessage(null);
  } catch {
    logoutChannel?.close();
  }
  return new Promise<void>((resolve) => {
    const request = resolveDefaultIdbFactory()?.deleteDatabase(logoutKey);
    if (!request) return resolve();
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  }).catch(() => undefined);
}

export function setNoteWritesBlocked(next: boolean) {
  if (next) writes.abort();
  else if (writes.signal.aborted) writes = new AbortController();
}

export function noteWriteSignal() {
  return writes.signal;
}
