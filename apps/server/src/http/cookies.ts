import type { IncomingMessage } from 'node:http';

export const SESSION_COOKIE_NAME = 'qiandu_session';

function parseCookies(headerValue: string | undefined): Record<string, string> {
  if (!headerValue) {
    return {};
  }

  const cookies: Record<string, string> = {};
  for (const part of headerValue.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) {
      continue;
    }
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) {
      continue;
    }
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

export function readSessionTokenFromRequest(
  req: IncomingMessage,
): string | undefined {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME];
  return token && token.length > 0 ? token : undefined;
}

function parseFirstForwardedElement(
  headerValue: string | string[] | undefined,
): Readonly<Record<string, string>> {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return {};
  }

  // Extract the first comma-separated forwarded element (client-facing hop), respecting quoted strings.
  let firstElement = raw;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ',' && !inQuotes) {
      firstElement = raw.slice(0, i);
      break;
    }
  }

  // Split parameters on unquoted semicolons.
  const params: Record<string, string> = {};
  const parts: string[] = [];
  let start = 0;
  inQuotes = false;
  escaped = false;
  for (let i = 0; i <= firstElement.length; i += 1) {
    const ch = i < firstElement.length ? firstElement[i]! : ';';
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ';' && !inQuotes) {
      parts.push(firstElement.slice(start, i));
      start = i + 1;
    }
  }

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = part.slice(0, eqIdx).trim().toLowerCase();
    let val = part.slice(eqIdx + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    if (key) {
      params[key] = val;
    }
  }

  return params;
}

export function isSecureRequest(req: IncomingMessage): boolean {
  if (
    'encrypted' in req.socket &&
    Boolean((req.socket as { encrypted?: boolean }).encrypted)
  ) {
    return true;
  }

  const forwardedParams = parseFirstForwardedElement(req.headers.forwarded);
  if (forwardedParams.proto !== undefined) {
    return forwardedParams.proto.trim().toLowerCase() === 'https';
  }

  const forwardedProto = req.headers['x-forwarded-proto'];
  const raw = Array.isArray(forwardedProto)
    ? forwardedProto[0]
    : forwardedProto;
  if (typeof raw === 'string') {
    const firstProto = raw.split(',')[0]?.trim().toLowerCase();
    if (firstProto === 'https') {
      return true;
    }
  }

  return false;
}

export function resolveExpectedRequestOrigin(
  req: IncomingMessage,
): string | null {
  const forwardedParams = parseFirstForwardedElement(req.headers.forwarded);
  const forwardedHostHeader = req.headers['x-forwarded-host'];
  const rawForwardedHost = Array.isArray(forwardedHostHeader)
    ? forwardedHostHeader[0]
    : forwardedHostHeader;
  const firstForwardedHost =
    typeof rawForwardedHost === 'string'
      ? rawForwardedHost.split(',')[0]?.trim()
      : undefined;

  const host =
    forwardedParams.host?.trim() ||
    firstForwardedHost ||
    (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');

  if (!host) {
    return null;
  }

  const protocol = isSecureRequest(req) ? 'https:' : 'http:';
  try {
    return new URL(`${protocol}//${host}`).origin;
  } catch {
    return null;
  }
}

export function serializeSessionCookie(
  token: string,
  options: { readonly maxAgeSeconds: number; readonly secure: boolean },
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function serializeClearSessionCookie(secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function extractClientIp(req: IncomingMessage): string | null {
  const forwardedFor = req.headers['x-forwarded-for'];
  const raw = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;
  if (typeof raw === 'string') {
    const first = raw.split(',')[0]?.trim();
    if (first) {
      return first.slice(0, 128);
    }
  }
  const remote = req.socket.remoteAddress;
  return remote ? remote.slice(0, 128) : null;
}

export function deriveDeviceLabel(
  explicitLabel: string | undefined,
  userAgent: string | null,
): string {
  const cleanedExplicit = explicitLabel?.replace(/[\r\n\t]/g, ' ').trim();
  if (cleanedExplicit) {
    return cleanedExplicit.slice(0, 80);
  }
  if (!userAgent) {
    return 'Web Browser';
  }

  const browser = /Edg\//i.test(userAgent)
    ? 'Edge'
    : /Firefox\//i.test(userAgent)
      ? 'Firefox'
      : /Chrome\//i.test(userAgent)
        ? 'Chrome'
        : /Safari\//i.test(userAgent)
          ? 'Safari'
          : /curl\//i.test(userAgent)
            ? 'curl'
            : 'Browser';

  const platform = /iPhone|iPad|iOS/i.test(userAgent)
    ? 'iOS'
    : /Android/i.test(userAgent)
      ? 'Android'
      : /Macintosh|Mac OS X/i.test(userAgent)
        ? 'macOS'
        : /Windows/i.test(userAgent)
          ? 'Windows'
          : /Linux/i.test(userAgent)
            ? 'Linux'
            : null;

  return platform ? `${browser} on ${platform}` : browser;
}
