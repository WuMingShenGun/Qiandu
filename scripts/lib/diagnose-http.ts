import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { SESSION_COOKIE_NAME } from '../../apps/server/src/http/cookies.ts';

export type Phase =
  'config' | 'dns' | 'tcp' | 'tls' | 'health' | 'provider-test' | 'ocr-test';
type Failure =
  | 'invalid_input'
  | 'dns_error'
  | 'connection_error'
  | 'tls_error'
  | 'transport_timeout'
  | 'request_timeout'
  | 'upstream_timeout'
  | 'redirect'
  | 'auth'
  | 'http_error'
  | 'invalid_response'
  | 'network'
  | 'model_unavailable'
  | 'upstream'
  | 'task_failed';

export interface Stage {
  phase: Phase;
  elapsedMs: number;
  failure?: Failure;
  httpStatus?: number;
  upstreamHttpStatus?: number;
}

export type Outcome = Pick<Stage, 'failure' | 'upstreamHttpStatus'>;
const MAX_RESPONSE_BYTES = 64 * 1024;

export function requestDiagnostic(options: {
  url: URL;
  phase: 'health' | 'provider-test' | 'ocr-test';
  stages: Stage[];
  transportTimeoutMs: number;
  requestTimeoutMs: number;
  payload?: string;
  session?: string;
  inspect(body: Record<string, unknown>): Outcome;
}): Promise<boolean> {
  const { url, stages, payload, session } = options;
  const https = url.protocol === 'https:';
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let phase: Phase = isIP(hostname) ? 'tcp' : 'dns';
  // Health reports the transport stages individually. Test calls retain their
  // own transport failure category under the test phase.
  const isHealth = options.phase === 'health';
  let started = performance.now();
  let timer: NodeJS.Timeout;
  let finished = false;
  let httpStatus: number | undefined;

  return new Promise((resolve) => {
    const request = (https ? httpsRequest : httpRequest)(url, {
      agent: false,
      ...(https ? { rejectUnauthorized: true } : {}),
      method: payload === undefined ? 'GET' : 'POST',
      headers: {
        accept: 'application/json',
        ...(payload === undefined
          ? {}
          : {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            }),
        ...(session === undefined
          ? {}
          : {
              cookie: SESSION_COOKIE_NAME + '=' + encodeURIComponent(session),
            }),
      },
    });

    function record(outcome: Outcome = {}) {
      stages.push({
        phase: isHealth ? phase : options.phase,
        elapsedMs: Math.round(performance.now() - started),
        ...(httpStatus === undefined ? {} : { httpStatus }),
        ...outcome,
      });
    }

    function finish(outcome: Outcome) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      record(outcome);
      request.destroy();
      resolve(outcome.failure === undefined);
    }

    function armTimeout() {
      clearTimeout(timer);
      const awaitingResponse = phase === options.phase;
      timer = setTimeout(
        () =>
          finish({
            failure: awaitingResponse ? 'request_timeout' : 'transport_timeout',
          }),
        awaitingResponse
          ? options.requestTimeoutMs
          : options.transportTimeoutMs,
      );
    }

    function advance(next: Phase) {
      if (finished) return;
      if (isHealth) {
        record();
        started = performance.now();
      }
      phase = next;
      armTimeout();
    }

    function transportFailure(error: NodeJS.ErrnoException): Failure {
      if (error.code === 'ETIMEDOUT') {
        return phase === options.phase
          ? 'request_timeout'
          : 'transport_timeout';
      }
      if (phase === 'dns') return 'dns_error';
      if (phase === 'tls') return 'tls_error';
      return 'connection_error';
    }

    armTimeout();
    request.on('error', (error) =>
      finish({ failure: transportFailure(error) }),
    );
    request.on('socket', (socket) => {
      if (phase === 'dns') {
        // Happy Eyeballs can emit lookup once per candidate address.
        socket.on('lookup', (error) => {
          if (phase === 'dns' && !error) advance('tcp');
        });
      }
      socket.once('connect', () => advance(https ? 'tls' : options.phase));
      if (https) socket.once('secureConnect', () => advance(options.phase));
    });
    request.once('response', (response) => {
      const status = response.statusCode ?? 0;
      httpStatus = status;
      response.on('error', () => finish({ failure: 'connection_error' }));
      if (status !== 200) {
        const failure =
          status >= 300 && status < 400
            ? 'redirect'
            : status === 401 || status === 403
              ? 'auth'
              : 'http_error';
        finish({ failure });
        return;
      }
      let bytes = 0;
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_RESPONSE_BYTES) {
          finish({ failure: 'invalid_response' });
          return;
        }
        chunks.push(chunk);
      });
      response.once('end', () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          finish({ failure: 'invalid_response' });
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish({ failure: 'invalid_response' });
          return;
        }
        finish(options.inspect(parsed as Record<string, unknown>));
      });
    });
    request.end(payload);
  });
}
