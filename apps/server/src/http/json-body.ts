import type { IncomingMessage } from 'node:http';

const DEFAULT_MAX_JSON_BODY_BYTES = 64 * 1024;

export class JsonBodyError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'JsonBodyError';
    this.statusCode = statusCode;
  }
}

export function hasRequestBody(req: IncomingMessage): boolean {
  const contentType = req.headers['content-type'];
  if (typeof contentType === 'string' && contentType.trim().length > 0) {
    return true;
  }
  const contentLength = req.headers['content-length'];
  if (typeof contentLength === 'string' && Number(contentLength) > 0) {
    return true;
  }
  const transferEncoding = req.headers['transfer-encoding'];
  if (
    typeof transferEncoding === 'string' &&
    transferEncoding.trim().length > 0
  ) {
    return true;
  }
  return false;
}

function assertJsonContentType(req: IncomingMessage): void {
  const rawHeader = req.headers['content-type'];
  const raw = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const mediaType =
    typeof raw === 'string'
      ? (raw.split(';')[0]?.trim().toLowerCase() ?? '')
      : '';

  if (mediaType !== 'application/json') {
    throw new JsonBodyError(415, 'Content-Type must be application/json.');
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_JSON_BODY_BYTES,
  options?: {
    readonly rejectDuplicateKeys?: boolean;
    readonly rejectEmptyBody?: boolean;
  },
): Promise<Record<string, unknown>> {
  assertJsonContentType(req);

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      throw new JsonBodyError(
        413,
        'Request body exceeds maximum allowed size.',
      );
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0 && !options?.rejectEmptyBody) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new JsonBodyError(400, 'Request body must be valid JSON.');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new JsonBodyError(400, 'Request body must be a JSON object.');
  }

  if (options?.rejectDuplicateKeys) {
    const stack: Array<{ keys: Set<string>; expectingKey: boolean } | null> =
      [];
    for (const match of raw.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],]/g)) {
      const token = match[0];
      if (token === '{') stack.push({ keys: new Set(), expectingKey: true });
      else if (token === '[') stack.push(null);
      else if (token === '}' || token === ']') stack.pop();
      else {
        const object = stack.at(-1);
        if (token === ',' && object) object.expectingKey = true;
        else if (token.startsWith('"') && object?.expectingKey) {
          const key = JSON.parse(token) as string;
          if (object.keys.has(key))
            throw new JsonBodyError(400, 'Duplicate request field.');
          object.keys.add(key);
          object.expectingKey = false;
        }
      }
    }
  }

  return parsed as Record<string, unknown>;
}
