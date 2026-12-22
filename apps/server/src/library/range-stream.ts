import { createReadStream, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiErrorBody } from '@qiandu/shared';

type ParsedByteRange =
  | { readonly status: 'ok'; readonly start: number; readonly end: number }
  | { readonly status: 'unsatisfiable' };

const DIGITS_ONLY = /^\d+$/;

/**
 * Parses an RFC 9110 single-range HTTP `Range` header (`bytes=start-end`,
 * `bytes=start-`, or `bytes=-suffixLength`).
 */
function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number,
): ParsedByteRange {
  if (totalSize <= 0) {
    return { status: 'unsatisfiable' };
  }

  const trimmed = rangeHeader.trim();
  const eqIndex = trimmed.indexOf('=');
  if (eqIndex === -1) {
    return { status: 'unsatisfiable' };
  }

  const unit = trimmed.slice(0, eqIndex).trim().toLowerCase();
  if (unit !== 'bytes') {
    return { status: 'unsatisfiable' };
  }

  const spec = trimmed.slice(eqIndex + 1).trim();
  // Single-range only; reject multi-range or empty specs cleanly.
  if (spec.length === 0 || spec.includes(',')) {
    return { status: 'unsatisfiable' };
  }

  const dashIndex = spec.indexOf('-');
  if (dashIndex === -1 || spec.indexOf('-', dashIndex + 1) !== -1) {
    return { status: 'unsatisfiable' };
  }

  const rawStart = spec.slice(0, dashIndex).trim();
  const rawEnd = spec.slice(dashIndex + 1).trim();

  // Suffix range: bytes=-<suffixLength>
  if (rawStart.length === 0) {
    if (!DIGITS_ONLY.test(rawEnd)) {
      return { status: 'unsatisfiable' };
    }
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { status: 'unsatisfiable' };
    }
    const start = Math.max(0, totalSize - suffixLength);
    return { status: 'ok', start, end: totalSize - 1 };
  }

  if (!DIGITS_ONLY.test(rawStart)) {
    return { status: 'unsatisfiable' };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { status: 'unsatisfiable' };
  }

  // Open-ended range: bytes=<start>-
  if (rawEnd.length === 0) {
    return { status: 'ok', start, end: totalSize - 1 };
  }

  if (!DIGITS_ONLY.test(rawEnd)) {
    return { status: 'unsatisfiable' };
  }
  const requestedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return { status: 'unsatisfiable' };
  }

  // RFC 9110 §14.1.2: clamp last-pos to totalSize - 1 when beyond EOF.
  const end = Math.min(requestedEnd, totalSize - 1);
  return { status: 'ok', start, end };
}

function getRangeHeader(req: IncomingMessage): string | null {
  const header = req.headers.range;
  if (typeof header === 'string') {
    return header;
  }
  if (Array.isArray(header) && typeof header[0] === 'string') {
    return header[0];
  }
  return null;
}

function pipeFileStream(
  res: ServerResponse,
  filePath: string,
  range?: { readonly start: number; readonly end: number },
  createReadStreamImpl: typeof createReadStream = createReadStream,
): Promise<void> {
  return new Promise<void>((resolveStream) => {
    const stream = range
      ? createReadStreamImpl(filePath, { start: range.start, end: range.end })
      : createReadStreamImpl(filePath);

    let settled = false;
    const settle = () => {
      if (settled) {
        return;
      }
      settled = true;
      res.off('close', onClose);
      res.off('finish', onFinish);
      resolveStream();
    };

    const onClose = () => {
      stream.destroy();
      settle();
    };

    const onFinish = () => {
      settle();
    };

    res.once('close', onClose);
    res.once('finish', onFinish);
    stream.once('error', (error) => {
      // Headers have already been sent via res.writeHead; terminate the response
      // socket cleanly rather than rejecting into sendDomainError (ERR_HTTP_HEADERS_SENT).
      stream.unpipe(res);
      if (!res.destroyed) {
        res.destroy(error);
      }
      settle();
    });

    stream.pipe(res);
  });
}

export async function streamPdfWithRange(options: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly filePath: string;
  readonly headOnly: boolean;
  readonly createReadStreamImpl?: typeof createReadStream;
}): Promise<void> {
  const { req, res, filePath, headOnly, createReadStreamImpl } = options;
  const totalSize = statSync(filePath).size;
  const rangeHeader = getRangeHeader(req);

  const baseHeaders = {
    'accept-ranges': 'bytes',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };

  if (rangeHeader === null) {
    res.writeHead(200, {
      ...baseHeaders,
      'content-type': 'application/pdf',
      'content-length': totalSize,
    });
    if (headOnly) {
      res.end();
      return;
    }
    await pipeFileStream(res, filePath, undefined, createReadStreamImpl);
    return;
  }

  const parsed = parseSingleByteRange(rangeHeader, totalSize);
  if (parsed.status === 'unsatisfiable') {
    const body: ApiErrorBody = {
      error: {
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: 'Requested byte range is not satisfiable.',
        retryable: false,
      },
    };
    const serialized = JSON.stringify(body);
    res.writeHead(416, {
      ...baseHeaders,
      'content-type': 'application/json; charset=utf-8',
      'content-range': `bytes */${totalSize}`,
      'content-length': Buffer.byteLength(serialized),
    });
    if (headOnly) {
      res.end();
      return;
    }
    res.end(serialized);
    return;
  }

  const chunkLength = parsed.end - parsed.start + 1;
  res.writeHead(206, {
    ...baseHeaders,
    'content-type': 'application/pdf',
    'content-range': `bytes ${parsed.start}-${parsed.end}/${totalSize}`,
    'content-length': chunkLength,
  });

  if (headOnly) {
    res.end();
    return;
  }

  await pipeFileStream(
    res,
    filePath,
    { start: parsed.start, end: parsed.end },
    createReadStreamImpl,
  );
}
