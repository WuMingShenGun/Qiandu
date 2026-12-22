import { parseArgs } from 'node:util';
import {
  API_ROUTES,
  APP_CODENAME,
  ERROR_CATEGORIES,
} from '../packages/shared/src/contracts.ts';
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  MODEL_API_ROUTES,
} from '../packages/shared/src/model-contracts.ts';
import {
  DEFAULT_OCR_TIMEOUT_MS,
  MAX_OCR_TIMEOUT_MS,
  MIN_OCR_TIMEOUT_MS,
  OCR_API_ROUTES,
} from '../packages/shared/src/ocr-contracts.ts';
import {
  requestDiagnostic,
  type Phase,
  type Outcome,
  type Stage,
} from './lib/diagnose-http.ts';

const usage = [
  'Usage: node scripts/diagnose.ts <network|provider|ocr> [--help]',
  'All commands require QIANDU_DIAG_BASE_URL (the Qiandu server origin).',
  'provider: set QIANDU_DIAG_PROVIDER_ID for a saved HTTP provider.',
  '  Set QIANDU_DIAG_MODEL_ID to send a synthetic ping instead of listing models.',
  'ocr: set QIANDU_DIAG_OCR_BASE_URL and QIANDU_DIAG_OCR_API_KEY for a test endpoint.',
  '  The existing OCR test endpoint supplies an in-memory PNG.',
  'provider and ocr: set QIANDU_DIAG_SESSION to a test owner session token.',
  '  Omit the token for a server running with auth mode none.',
  'Optional: QIANDU_DIAG_TRANSPORT_TIMEOUT_MS (default 3000 per transport stage).',
  'Optional: QIANDU_DIAG_REQUEST_TIMEOUT_MS (default 10000 for health).',
  'Optional: QIANDU_DIAG_UPSTREAM_TIMEOUT_MS (default 8000 for provider, 120000 for OCR).',
  'Test HTTP requests use the upstream timeout plus the request timeout as their deadline.',
].join('\n');

function parseOrigin(value: string | undefined): URL | undefined {
  const url = parseEndpoint(value);
  if (url?.pathname === '/') return url;
  return undefined;
}

function parseEndpoint(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
      return url;
  } catch {
    // Configuration errors are reported without echoing the input URL.
  }
  return undefined;
}

function deadline(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isInteger(parsed) ||
    parsed < minimum ||
    parsed > maximum
  )
    throw new Error('Invalid deadline');
  return parsed;
}

function inspectProvider(body: Record<string, unknown>): Outcome {
  if (typeof body.ok !== 'boolean') return { failure: 'invalid_response' };
  const status = body.httpStatus;
  const upstreamHttpStatus =
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
      ? status
      : undefined;
  const result = upstreamHttpStatus === undefined ? {} : { upstreamHttpStatus };
  if (body.ok) return result;
  // The provider contract gives its own deadline as a message and has no timeout code.
  if (
    typeof body.message === 'string' &&
    /^(?:Provider test|Protocol probe) timed out after \d+ms\.$/.test(
      body.message,
    )
  )
    return { ...result, failure: 'upstream_timeout' };
  if (upstreamHttpStatus === 401 || upstreamHttpStatus === 403)
    return { ...result, failure: 'auth' };
  return { ...result, failure: 'upstream' };
}

function inspectOcr(body: Record<string, unknown>): Outcome {
  if (typeof body.ok !== 'boolean') return { failure: 'invalid_response' };
  if (body.ok) return {};
  const category = ERROR_CATEGORIES.find(
    (value) => value === body.errorCategory,
  );
  if (
    category === 'network' &&
    typeof body.message === 'string' &&
    /^PaddleOCR (?:request timed out after \d+ms\.|[^\r\n]+超时（\d+ms）。)$/.test(
      body.message,
    )
  )
    return { failure: 'upstream_timeout' };
  return { failure: category ?? 'upstream' };
}

async function main() {
  const stages: Stage[] = [];
  let command: 'network' | 'provider' | 'ocr' | undefined;
  let ok: boolean;
  let phase: Phase = 'config';
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { help: { type: 'boolean', short: 'h' } },
    });
    const [mode] = positionals;
    if (values.help) {
      console.log(usage);
      return;
    }
    if (
      positionals.length !== 1 ||
      (mode !== 'network' && mode !== 'provider' && mode !== 'ocr')
    )
      throw new Error('Invalid command');
    command = mode;
    const env = process.env;
    const origin = parseOrigin(env.QIANDU_DIAG_BASE_URL);
    if (!origin) throw new Error('Invalid server origin');
    const transportTimeoutMs = deadline(
      env.QIANDU_DIAG_TRANSPORT_TIMEOUT_MS,
      3000,
      50,
      30_000,
    );
    const requestTimeoutMs = deadline(
      env.QIANDU_DIAG_REQUEST_TIMEOUT_MS,
      10_000,
      50,
      60_000,
    );
    const common = { stages, transportTimeoutMs, requestTimeoutMs };
    let test: Parameters<typeof requestDiagnostic>[0] | undefined;
    if (mode !== 'network') {
      const session = env.QIANDU_DIAG_SESSION?.trim() || undefined;
      const upstreamTimeout = env.QIANDU_DIAG_UPSTREAM_TIMEOUT_MS;
      if (mode === 'provider') {
        const id = env.QIANDU_DIAG_PROVIDER_ID?.trim();
        if (!id || id === '.' || id === '..')
          throw new Error('Invalid provider ID');
        const modelId = env.QIANDU_DIAG_MODEL_ID?.trim() || undefined;
        const timeoutMs = deadline(
          upstreamTimeout,
          DEFAULT_PROBE_TIMEOUT_MS,
          50,
          30_000,
        );
        test = {
          ...common,
          phase: 'provider-test',
          url: new URL(
            MODEL_API_ROUTES.providers + '/' + encodeURIComponent(id) + '/test',
            origin,
          ),
          requestTimeoutMs: timeoutMs + requestTimeoutMs,
          payload: JSON.stringify({ modelId, timeoutMs }),
          session,
          inspect: inspectProvider,
        };
      } else {
        const endpoint = parseEndpoint(env.QIANDU_DIAG_OCR_BASE_URL);
        const apiKey = env.QIANDU_DIAG_OCR_API_KEY?.trim();
        if (!endpoint || !apiKey)
          throw new Error('Missing test OCR endpoint or key');
        const timeoutMs = deadline(
          upstreamTimeout,
          DEFAULT_OCR_TIMEOUT_MS,
          MIN_OCR_TIMEOUT_MS,
          MAX_OCR_TIMEOUT_MS,
        );
        test = {
          ...common,
          phase: 'ocr-test',
          url: new URL(OCR_API_ROUTES.test, origin),
          requestTimeoutMs: timeoutMs + requestTimeoutMs,
          payload: JSON.stringify({
            baseUrl: endpoint.href,
            apiKey,
            timeoutMs,
          }),
          session,
          inspect: inspectOcr,
        };
      }
    }
    phase = 'health';
    ok = await requestDiagnostic({
      ...common,
      phase: 'health',
      url: new URL(API_ROUTES.health, origin),
      inspect: (body) =>
        body.status === 'ok' && body.service === APP_CODENAME
          ? {}
          : { failure: 'invalid_response' },
    });
    if (ok && test) {
      phase = test.phase;
      ok = await requestDiagnostic(test);
    }
  } catch {
    stages.push({
      phase,
      elapsedMs: 0,
      failure: phase === 'config' ? 'invalid_input' : 'connection_error',
    });
    ok = false;
  }
  console.log(JSON.stringify({ command: command ?? null, ok, stages }));
  process.exitCode = ok ? 0 : 1;
}

await main();
