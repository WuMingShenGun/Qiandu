import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createServer as createTcpServer,
  type Server as TcpServer,
  type Socket,
} from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME } from '../apps/server/src/http/cookies.ts';
import { createQianduServer } from '../apps/server/src/http/server.ts';
import { startPaddleOcrStubServer } from '../apps/server/test/paddleocr-stub.ts';

const servers: Server[] = [];
const cli = fileURLToPath(new URL('./diagnose.ts', import.meta.url));
const fixtureValue = 'diagnose-fixture-echo-01';

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  return listenServer(server);
}

async function listenServer(server: TcpServer) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected TCP address');
  return 'http://127.0.0.1:' + address.port;
}

function run(mode: string, origin: string, options: NodeJS.ProcessEnv = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith('QIANDU_DIAG_'),
    ),
  );
  return new Promise<{ code: number | string | undefined; stdout: string }>(
    (resolve, reject) => {
      execFile(
        process.execPath,
        [cli, mode],
        {
          env: { ...env, QIANDU_DIAG_BASE_URL: origin, ...options },
          timeout: 3000,
        },
        (error, stdout, stderr) => {
          if (error?.killed || stderr)
            return reject(new Error('Unexpected CLI process failure'));
          resolve({ code: error ? (error.code ?? undefined) : 0, stdout });
        },
      );
    },
  );
}

function result(
  output: Awaited<ReturnType<typeof run>>,
  command: string,
  ok: boolean,
) {
  expect(output.code).toBe(ok ? 0 : 1);
  expect(output.stdout).not.toContain(fixtureValue);
  const parsed = JSON.parse(output.stdout);
  expect(parsed).toMatchObject({ command, ok });
  return parsed.stages;
}

const health = JSON.stringify({
  status: 'ok',
  service: 'qiandu',
  ignored: fixtureValue,
});

function authorizedFixture(
  reply: (response: Parameters<RequestListener>[1]) => void,
) {
  const requests: Array<{
    method?: string;
    path?: string;
    session?: string;
    payload: string;
  }> = [];
  const handler: RequestListener = (request, response) => {
    request.setEncoding('utf8');
    let payload = '';
    request.on('data', (chunk: string) => {
      payload += chunk;
    });
    request.on('end', () => {
      requests.push({
        method: request.method,
        path: request.url,
        session: request.headers.cookie,
        payload,
      });
      if (request.url === '/v1/health') response.end(health);
      else reply(response);
    });
  };
  return { requests, handler };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
});

it('checks DNS, TCP and server health with a credential-free GET', async () => {
  const fixture = authorizedFixture((response) =>
    response.writeHead(500).end(),
  );
  const base = await listen(fixture.handler);
  const output = await run('network', base.replace('127.0.0.1', 'localhost'), {
    QIANDU_DIAG_SESSION: fixtureValue,
  });
  expect(result(output, 'network', true)).toMatchObject([
    { phase: 'dns' },
    { phase: 'tcp' },
    { phase: 'health', httpStatus: 200 },
  ]);
  expect(fixture.requests).toEqual([
    { method: 'GET', path: '/v1/health', payload: '' },
  ]);
});

it('posts the provider test with its own upstream budget and reports the provider deadline', async () => {
  const fixture = authorizedFixture((response) =>
    response.end(
      JSON.stringify({
        ok: false,
        message: 'Protocol probe timed out after 120ms.',
        ignored: fixtureValue,
      }),
    ),
  );
  const output = await run('provider', await listen(fixture.handler), {
    QIANDU_DIAG_PROVIDER_ID: fixtureValue,
    QIANDU_DIAG_MODEL_ID: 'fixture/model',
    QIANDU_DIAG_SESSION: fixtureValue,
    QIANDU_DIAG_UPSTREAM_TIMEOUT_MS: '120',
  });
  expect(result(output, 'provider', false).at(-1)).toMatchObject({
    phase: 'provider-test',
    httpStatus: 200,
    failure: 'upstream_timeout',
  });
  expect(fixture.requests).toEqual([
    { method: 'GET', path: '/v1/health', payload: '' },
    {
      method: 'POST',
      path: '/v1/providers/' + fixtureValue + '/test',
      session: SESSION_COOKIE_NAME + '=' + fixtureValue,
      payload: JSON.stringify({ modelId: 'fixture/model', timeoutMs: 120 }),
    },
  ]);
});

it('passes the temporary OCR endpoint and key as JSON to the authorized test route', async () => {
  const fixture = authorizedFixture((response) =>
    response.end(
      JSON.stringify({
        ok: false,
        errorCategory: 'network',
        message: 'PaddleOCR 轮询任务超时（200ms）。',
        ignored: fixtureValue,
      }),
    ),
  );
  const origin = await listen(fixture.handler);
  const endpoint = origin + '/synthetic-ocr';
  const output = await run('ocr', origin, {
    QIANDU_DIAG_OCR_BASE_URL: endpoint,
    QIANDU_DIAG_OCR_API_KEY: fixtureValue,
    QIANDU_DIAG_SESSION: fixtureValue,
    QIANDU_DIAG_UPSTREAM_TIMEOUT_MS: '200',
  });
  expect(result(output, 'ocr', false).at(-1)).toMatchObject({
    phase: 'ocr-test',
    httpStatus: 200,
    failure: 'upstream_timeout',
  });
  expect(fixture.requests.at(-1)).toEqual({
    method: 'POST',
    path: '/v1/ocr/test',
    session: SESSION_COOKIE_NAME + '=' + fixtureValue,
    payload: JSON.stringify({
      baseUrl: endpoint,
      apiKey: fixtureValue,
      timeoutMs: 200,
    }),
  });
  expect(output.stdout).not.toContain(endpoint);
});

it.each([
  [401, 'auth'],
  [302, 'redirect'],
  [502, 'http_error'],
] as const)(
  'classifies HTTP %i with no second request or echoed response fields',
  async (status, failure) => {
    const fixture = authorizedFixture((response) =>
      response
        .writeHead(status, { location: '/echo/' + fixtureValue })
        .end(fixtureValue),
    );
    const output = await run('provider', await listen(fixture.handler), {
      QIANDU_DIAG_PROVIDER_ID: 'fixture',
      QIANDU_DIAG_SESSION: fixtureValue,
    });
    expect(result(output, 'provider', false).at(-1)).toMatchObject({
      phase: 'provider-test',
      httpStatus: status,
      failure,
    });
    expect(fixture.requests).toHaveLength(2);
  },
);

it('classifies a stalled response body at the HTTP deadline', async () => {
  const origin = await listen((_request, response) => {
    response.write('partial');
  });
  const output = await run('network', origin, {
    QIANDU_DIAG_REQUEST_TIMEOUT_MS: '80',
  });
  expect(result(output, 'network', false).at(-1)).toMatchObject({
    phase: 'health',
    httpStatus: 200,
    failure: 'request_timeout',
  });
});

it('classifies a stalled TLS handshake at the transport deadline', async () => {
  const sockets: Socket[] = [];
  const server = createTcpServer((socket) => sockets.push(socket));
  const origin = await listenServer(server);
  try {
    const output = await run('network', origin.replace('http:', 'https:'), {
      QIANDU_DIAG_TRANSPORT_TIMEOUT_MS: '100',
    });
    expect(result(output, 'network', false)).toMatchObject([
      { phase: 'tcp' },
      { phase: 'tls', failure: 'transport_timeout' },
    ]);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('rejects an invalid health payload before calling the authorized endpoint', async () => {
  const calls: Array<string | undefined> = [];
  const origin = await listen((request, response) => {
    calls.push(request.url);
    response.end(JSON.stringify({ status: 'ok', service: fixtureValue }));
  });
  const output = await run('provider', origin, {
    QIANDU_DIAG_PROVIDER_ID: 'fixture',
  });
  expect(result(output, 'provider', false).at(-1)).toMatchObject({
    phase: 'health',
    failure: 'invalid_response',
  });
  expect(calls).toEqual(['/v1/health']);
});

it('runs the OCR test through Qiandu and submits its synthetic PNG to a loopback stub', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'qiandu-diagnose-'));
  try {
    const paddle = await startPaddleOcrStubServer({
      expectedApiKey: fixtureValue,
      onSubmit: () => ({ pollStatuses: ['done'] }),
    });
    try {
      const server = createQianduServer({
        host: '127.0.0.1',
        port: 0,
        authMode: 'none',
        dataDir: join(temp, 'data'),
        webDistDir: join(temp, 'web'),
      });
      try {
        const { url } = await server.start();
        const output = await run('ocr', url, {
          QIANDU_DIAG_OCR_BASE_URL: paddle.baseUrl,
          QIANDU_DIAG_OCR_API_KEY: fixtureValue,
        });
        expect(result(output, 'ocr', true).at(-1)).toMatchObject({
          phase: 'ocr-test',
          httpStatus: 200,
        });
        expect(paddle.submissions).toMatchObject([
          { filename: 'connectivity-probe.png', isPngHeader: true },
        ]);
      } finally {
        await server.stop();
      }
    } finally {
      await paddle.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
