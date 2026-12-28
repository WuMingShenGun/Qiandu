import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

export interface PaddleOcrStubSubmission {
  readonly index: number;
  readonly jobId: string;
  readonly authorization: string | undefined;
  readonly model: string | null;
  readonly optionalPayload: Record<string, unknown> | null;
  readonly filename: string | null;
  readonly fileByteLength: number;
  readonly isPngHeader: boolean;
}

export interface PaddleOcrStubPollRecord {
  readonly jobId: string;
  readonly pollNumber: number;
  readonly authorization: string | undefined;
}

export interface PaddleOcrStubJobPlan {
  readonly submitStatusCode?: number;
  readonly submitBody?: unknown;
  readonly submitHeaders?: Record<string, string>;
  readonly redirectTo?: string;
  readonly pollStatuses?: readonly string[];
  readonly pollDelayMs?: number;
  readonly pollStatusCode?: number;
  readonly pollErrorBody?: unknown;
  readonly resultPayload?: unknown;
  readonly resultJsonUrl?: string;
  readonly errorMessage?: string;
}

export interface PaddleOcrStubOptions {
  readonly expectedApiKey?: string;
  readonly echoKeyOnUnauthorized?: boolean;
  readonly onSubmit?: (
    submission: PaddleOcrStubSubmission,
  ) => PaddleOcrStubJobPlan | void;
}

export interface PaddleOcrStubServer {
  readonly baseUrl: string;
  readonly submissions: readonly PaddleOcrStubSubmission[];
  readonly polls: readonly PaddleOcrStubPollRecord[];
  readonly jsonDownloads: readonly {
    readonly path: string;
    readonly authorization: string | undefined;
  }[];
  close(): Promise<void>;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

export async function startPaddleOcrStubServer(
  options: PaddleOcrStubOptions = {},
): Promise<PaddleOcrStubServer> {
  const submissions: PaddleOcrStubSubmission[] = [];
  const polls: PaddleOcrStubPollRecord[] = [];
  const jsonDownloads: Array<{
    readonly path: string;
    readonly authorization: string | undefined;
  }> = [];

  const jobs = new Map<
    string,
    {
      readonly plan: PaddleOcrStubJobPlan;
      pollCount: number;
    }
  >();

  let nextJobSeq = 0;

  const server: Server = createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      const rawUrl = req.url ?? '/';
      const pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
      const authorization =
        typeof req.headers.authorization === 'string'
          ? req.headers.authorization
          : undefined;

      // JSON result artifact download route (simulating resultUrl.jsonUrl)
      if (method === 'GET' && pathname.startsWith('/results/')) {
        jsonDownloads.push({ path: pathname, authorization });
        const jobId = pathname.slice('/results/'.length).replace(/\.json$/, '');
        const entry = jobs.get(jobId);
        if (!entry) {
          sendJson(res, 404, { error: 'Result not found' });
          return;
        }
        sendJson(res, 200, entry.plan.resultPayload ?? {});
        return;
      }

      // Auth validation when expectedApiKey is configured
      if (options.expectedApiKey !== undefined) {
        const expectedHeader = `Bearer ${options.expectedApiKey}`;
        if (authorization !== expectedHeader) {
          const leakedMsg = options.echoKeyOnUnauthorized
            ? `Unauthorized token: ${authorization ?? 'missing'}`
            : 'Invalid PaddleOCR access token';
          sendJson(res, 401, { code: 401, message: leakedMsg });
          return;
        }
      }

      // POST /api/v2/ocr/jobs
      if (method === 'POST' && pathname === '/api/v2/ocr/jobs') {
        const rawBuf = await readBody(req);
        const contentType = String(req.headers['content-type'] ?? '');
        let model: string | null = null;
        let optionalPayload: Record<string, unknown> | null = null;
        let filename: string | null = null;
        let fileByteLength = 0;
        let isPngHeader = false;

        if (contentType.toLowerCase().includes('multipart/form-data')) {
          const parsedForm = await new Response(Uint8Array.from(rawBuf), {
            headers: { 'content-type': contentType },
          }).formData();
          const modelVal = parsedForm.get('model');
          model = typeof modelVal === 'string' ? modelVal : null;
          const optVal = parsedForm.get('optionalPayload');
          if (typeof optVal === 'string' && optVal.trim().length > 0) {
            optionalPayload = JSON.parse(optVal) as Record<string, unknown>;
          }
          const fileVal = parsedForm.get('file');
          if (fileVal instanceof Blob) {
            const fileBuf = Buffer.from(await fileVal.arrayBuffer());
            fileByteLength = fileBuf.byteLength;
            isPngHeader =
              fileBuf.byteLength >= PNG_MAGIC.byteLength &&
              fileBuf.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC);
            filename =
              'name' in fileVal &&
              typeof (fileVal as { name?: unknown }).name === 'string'
                ? (fileVal as { name: string }).name
                : null;
          }
        } else if (contentType.toLowerCase().includes('application/json')) {
          const parsed = JSON.parse(rawBuf.toString('utf8')) as Record<
            string,
            unknown
          >;
          model = typeof parsed.model === 'string' ? parsed.model : null;
          optionalPayload =
            typeof parsed.optionalPayload === 'object' &&
            parsed.optionalPayload !== null
              ? (parsed.optionalPayload as Record<string, unknown>)
              : null;
        }

        nextJobSeq += 1;
        const jobId = `paddle_job_${nextJobSeq}`;
        const submission: PaddleOcrStubSubmission = {
          index: nextJobSeq,
          jobId,
          authorization,
          model,
          optionalPayload,
          filename,
          fileByteLength,
          isPngHeader,
        };
        submissions.push(submission);

        const plan = options.onSubmit?.(submission) ?? {};
        if (plan.redirectTo !== undefined) {
          res.writeHead(302, { location: plan.redirectTo });
          res.end();
          return;
        }
        if (
          plan.submitStatusCode !== undefined &&
          plan.submitStatusCode >= 400
        ) {
          sendJson(
            res,
            plan.submitStatusCode,
            plan.submitBody ?? {
              code: plan.submitStatusCode,
              message: `Stub submit error ${plan.submitStatusCode}`,
            },
            plan.submitHeaders,
          );
          return;
        }

        jobs.set(jobId, { plan, pollCount: 0 });
        sendJson(
          res,
          plan.submitStatusCode ?? 200,
          plan.submitBody ?? {
            code: 0,
            data: {
              jobId,
              state: 'pending',
            },
          },
        );
        return;
      }

      // GET /api/v2/ocr/jobs/:jobId
      if (method === 'GET' && pathname.startsWith('/api/v2/ocr/jobs/')) {
        const jobId = decodeURIComponent(
          pathname.slice('/api/v2/ocr/jobs/'.length),
        );
        const entry = jobs.get(jobId);
        if (!entry) {
          sendJson(res, 404, { code: 404, message: `Unknown job ${jobId}` });
          return;
        }

        entry.pollCount += 1;
        polls.push({ jobId, pollNumber: entry.pollCount, authorization });

        if (entry.plan.pollDelayMs && entry.plan.pollDelayMs > 0) {
          await new Promise<void>((resolveDelay) => {
            const timer = setTimeout(resolveDelay, entry.plan.pollDelayMs);
            req.once('close', () => {
              clearTimeout(timer);
              resolveDelay();
            });
          });
          if (res.writableEnded || req.destroyed) {
            return;
          }
        }

        if (
          entry.plan.pollStatusCode !== undefined &&
          entry.plan.pollStatusCode >= 400
        ) {
          sendJson(
            res,
            entry.plan.pollStatusCode,
            entry.plan.pollErrorBody ?? {
              code: entry.plan.pollStatusCode,
              message: `Stub poll error ${entry.plan.pollStatusCode}`,
            },
          );
          return;
        }

        const states = entry.plan.pollStatuses ?? [
          'pending',
          'running',
          'done',
        ];
        const state =
          states[Math.min(entry.pollCount - 1, states.length - 1)] ?? 'done';

        if (state === 'failed' || state === 'error') {
          sendJson(res, 200, {
            code: 0,
            data: {
              jobId,
              state,
              errorMsg: entry.plan.errorMessage ?? 'OCR task failed upstream',
            },
          });
          return;
        }

        if (state === 'done' || state === 'succeeded') {
          const dataPayload: Record<string, unknown> = {
            jobId,
            state,
          };
          if (entry.plan.resultJsonUrl !== undefined) {
            dataPayload.resultUrl = { jsonUrl: entry.plan.resultJsonUrl };
          } else {
            dataPayload.result = entry.plan.resultPayload ?? {
              ocrResults: [
                {
                  prunedResult: {
                    rec_texts: ['Hello world'],
                    rec_scores: [0.99],
                    text_word: [['Hello', 'world']],
                    text_word_region: [
                      [
                        [
                          [10, 20],
                          [60, 20],
                          [60, 40],
                          [10, 40],
                        ],
                        [
                          [70, 20],
                          [120, 20],
                          [120, 40],
                          [70, 40],
                        ],
                      ],
                    ],
                  },
                },
              ],
            };
          }
          sendJson(res, 200, { code: 0, data: dataPayload });
          return;
        }

        sendJson(res, 200, {
          code: 0,
          data: {
            jobId,
            state,
          },
        });
        return;
      }

      sendJson(res, 404, { code: 404, message: `Not found: ${pathname}` });
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    submissions,
    polls,
    jsonDownloads,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}
