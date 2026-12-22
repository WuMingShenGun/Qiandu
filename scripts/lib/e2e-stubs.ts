import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

export interface LlmUpstreamStub {
  readonly baseUrl: string;
  getChatRequestCount(): number;
  getChatRequests(): readonly Readonly<Record<string, unknown>>[];
  close(): Promise<void>;
}

export interface E2ePaddleOcrStub {
  readonly baseUrl: string;
  getSubmissionCount(): number;
  getVerifiedWordBoxJobCount(): number;
  getAssertionErrors(): readonly string[];
  close(): Promise<void>;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  const raw = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(raw),
  });
  res.end(raw);
}

async function drainBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

export async function startLlmUpstreamStub(
  expectedApiKey: string,
  reply?: (prompt: string) => unknown,
): Promise<LlmUpstreamStub> {
  let chatRequestCount = 0;
  const chatRequests: Array<Readonly<Record<string, unknown>>> = [];

  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? 'GET').toUpperCase();
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        const body = await drainBody(req);

        if (req.headers.authorization !== `Bearer ${expectedApiKey}`) {
          sendJson(res, 401, {
            error: { message: 'Invalid upstream API key.' },
          });
          return;
        }

        if (method === 'GET' && pathname === '/v1/models') {
          sendJson(res, 200, {
            object: 'list',
            data: [
              { id: 'e2e-chat-model', object: 'model' },
              { id: 'auto/minimax-m4', name: 'Routed Example' },
            ],
          });
          return;
        }

        if (method === 'POST' && pathname === '/v1/chat/completions') {
          chatRequestCount += 1;
          const payload = JSON.parse(body.toString()) as Readonly<
            Record<string, unknown>
          > & {
            readonly messages: readonly { readonly content?: string }[];
          };
          chatRequests.push(payload);
          const prompt = payload.messages[0]?.content ?? '';
          const answer = reply ? await reply(prompt) : 'pong';
          const content =
            typeof answer === 'string' ? answer : JSON.stringify(answer);
          sendJson(res, 200, {
            id: `chatcmpl-e2e-${chatRequestCount}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'e2e-chat-model',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 6,
              completion_tokens: 2,
              total_tokens: 8,
            },
          });
          return;
        }

        sendJson(res, 404, {
          error: { message: `Unsupported protocol path: ${pathname}` },
        });
      } catch {
        if (!res.destroyed) {
          res.destroy();
        }
      }
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    getChatRequestCount: () => chatRequestCount,
    getChatRequests: () => chatRequests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      );
    },
  };
}

export async function startE2ePaddleOcrStub(
  expectedApiKey: string,
): Promise<E2ePaddleOcrStub> {
  let submissionSeq = 0;
  let verifiedWordBoxJobCount = 0;
  const assertionErrors: string[] = [];
  const jobs = new Map<string, { polls: number }>();

  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? 'GET').toUpperCase();
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        const auth = req.headers.authorization;
        const bodyBuf = await drainBody(req);

        if (auth !== `Bearer ${expectedApiKey}`) {
          sendJson(res, 401, { code: 401, message: 'Invalid PaddleOCR key' });
          return;
        }

        if (method === 'POST' && pathname === '/api/v2/ocr/jobs') {
          const contentType = req.headers['content-type'] ?? '';
          let parsedModel: unknown = null;
          let parsedReturnWordBox: unknown = null;
          try {
            const formData = await new Response(Uint8Array.from(bodyBuf), {
              headers: { 'content-type': contentType },
            }).formData();
            parsedModel = formData.get('model');
            const optRaw = formData.get('optionalPayload');
            if (typeof optRaw === 'string') {
              const opt = JSON.parse(optRaw) as Record<string, unknown>;
              parsedReturnWordBox = opt.returnWordBox;
            }
          } catch (err) {
            const msg = `Failed to parse PaddleOCR multipart job payload: ${String(err)}`;
            assertionErrors.push(msg);
            sendJson(res, 400, { code: 400, message: msg });
            return;
          }

          if (parsedModel !== 'PP-OCRv6' || parsedReturnWordBox !== true) {
            const msg = `Expected model='PP-OCRv6' and optionalPayload.returnWordBox=true, got model=${JSON.stringify(parsedModel)}, returnWordBox=${JSON.stringify(parsedReturnWordBox)}`;
            assertionErrors.push(msg);
            sendJson(res, 400, { code: 400, message: msg });
            return;
          }

          submissionSeq += 1;
          verifiedWordBoxJobCount += 1;
          const jobId = `e2e_ocr_${submissionSeq}`;
          jobs.set(jobId, { polls: 0 });
          sendJson(res, 200, {
            code: 0,
            data: { jobId, state: 'pending' },
          });
          return;
        }

        if (method === 'GET' && pathname.startsWith('/api/v2/ocr/jobs/')) {
          const jobId = decodeURIComponent(
            pathname.slice('/api/v2/ocr/jobs/'.length),
          );
          const entry = jobs.get(jobId);
          if (!entry) {
            sendJson(res, 404, { code: 404, message: 'Job not found' });
            return;
          }
          entry.polls += 1;
          sendJson(res, 200, {
            code: 0,
            data: {
              jobId,
              state: 'done',
              result: {
                ocrResults: [
                  {
                    prunedResult: {
                      rec_texts: ['Scanned manuscript archive evidence'],
                      rec_scores: [0.99],
                      text_word: [
                        ['Scanned', 'manuscript', 'archive', 'evidence'],
                      ],
                      text_word_region: [
                        [
                          [
                            [80, 140],
                            [240, 140],
                            [240, 190],
                            [80, 190],
                          ],
                          [
                            [260, 140],
                            [490, 140],
                            [490, 190],
                            [260, 190],
                          ],
                          [
                            [510, 140],
                            [670, 140],
                            [670, 190],
                            [510, 190],
                          ],
                          [
                            [690, 140],
                            [880, 140],
                            [880, 190],
                            [690, 190],
                          ],
                        ],
                      ],
                    },
                  },
                ],
              },
            },
          });
          return;
        }

        sendJson(res, 404, { code: 404, message: `Not found: ${pathname}` });
      } catch {
        if (!res.destroyed) {
          res.destroy();
        }
      }
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getSubmissionCount: () => submissionSeq,
    getVerifiedWordBoxJobCount: () => verifiedWordBoxJobCount,
    getAssertionErrors: () => [...assertionErrors],
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      );
    },
  };
}

interface PdfPageSpec {
  readonly lines: ReadonlyArray<{
    readonly text: string;
    readonly y: number;
    readonly fontSize?: number;
  }>;
  readonly scannedImage?: boolean;
}

function escapePdfText(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)');
}

function buildMinimalPdf(options: {
  readonly title: string;
  readonly pages: readonly PdfPageSpec[];
  readonly pageLabels?: ReadonlyArray<{
    readonly startPageIndex: number;
    readonly style: 'D' | 'r';
    readonly startNumber?: number;
  }>;
  readonly outlines?: ReadonlyArray<{
    readonly title: string;
    readonly pageNumber: number;
  }>;
}): Uint8Array {
  const objects = new Map<number, Buffer>();
  let nextObj = 4;
  const pageObjNums: number[] = [];

  const setAscii = (num: number, body: string) => {
    objects.set(num, Buffer.from(body, 'latin1'));
  };

  for (const page of options.pages) {
    const width = 612;
    const height = 792;
    let imgObj: number | null = null;
    if (page.scannedImage) {
      imgObj = nextObj;
      nextObj += 1;
      const w = 32;
      const h = 32;
      const rgb = Buffer.alloc(w * h * 3);
      for (let y = 0; y < h; y += 1) {
        const ink = y >= 10 && y <= 18;
        for (let x = 0; x < w; x += 1) {
          const idx = (y * w + x) * 3;
          rgb[idx] = ink && x >= 4 && x < w - 4 ? 36 : 246;
          rgb[idx + 1] = ink && x >= 4 && x < w - 4 ? 32 : 241;
          rgb[idx + 2] = ink && x >= 4 && x < w - 4 ? 28 : 233;
        }
      }
      objects.set(
        imgObj,
        Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgb.byteLength} >>\nstream\n`,
            'latin1',
          ),
          rgb,
          Buffer.from('\nendstream', 'latin1'),
        ]),
      );
    }

    const streamObj = nextObj;
    const pageObj = nextObj + 1;
    nextObj += 2;

    const ops: string[] = [];
    if (imgObj !== null) {
      ops.push(`q ${width} 0 0 ${height} 0 0 cm /Im1 Do Q`);
    }
    for (const line of page.lines) {
      ops.push(
        `BT /F1 ${line.fontSize ?? 12} Tf 1 0 0 1 72 ${line.y} Tm (${escapePdfText(line.text)}) Tj ET`,
      );
    }
    const streamBody = ops.length > 0 ? `${ops.join('\n')}\n` : '';
    setAscii(
      streamObj,
      `<< /Length ${Buffer.byteLength(streamBody, 'latin1')} >>\nstream\n${streamBody}endstream`,
    );

    const resources = ['/Font << /F1 3 0 R >>'];
    if (imgObj !== null) {
      resources.push(`/XObject << /Im1 ${imgObj} 0 R >>`);
    }
    setAscii(
      pageObj,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << ${resources.join(' ')} >> /Contents ${streamObj} 0 R >>`,
    );
    pageObjNums.push(pageObj);
  }

  setAscii(
    2,
    `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>`,
  );
  setAscii(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  let outlinesObj: number | null = null;
  if (options.outlines && options.outlines.length > 0) {
    outlinesObj = nextObj;
    nextObj += 1;
    const outlineObjs: number[] = [];
    for (let i = 0; i < options.outlines.length; i += 1) {
      outlineObjs.push(nextObj);
      nextObj += 1;
    }
    setAscii(
      outlinesObj,
      `<< /Type /Outlines /First ${outlineObjs[0]} 0 R /Last ${outlineObjs[outlineObjs.length - 1]} 0 R /Count ${outlineObjs.length} >>`,
    );
    for (let i = 0; i < options.outlines.length; i += 1) {
      const item = options.outlines[i]!;
      const parts = [
        `/Title (${escapePdfText(item.title)})`,
        `/Parent ${outlinesObj} 0 R`,
        `/Dest [${pageObjNums[item.pageNumber - 1]} 0 R /Fit]`,
      ];
      if (i > 0) parts.push(`/Prev ${outlineObjs[i - 1]} 0 R`);
      if (i + 1 < outlineObjs.length)
        parts.push(`/Next ${outlineObjs[i + 1]} 0 R`);
      setAscii(outlineObjs[i]!, `<< ${parts.join(' ')} >>`);
    }
  }

  const infoObj = nextObj;
  nextObj += 1;
  setAscii(infoObj, `<< /Title (${escapePdfText(options.title)}) >>`);

  const catalogParts = ['/Type /Catalog', '/Pages 2 0 R'];
  if (options.pageLabels && options.pageLabels.length > 0) {
    const nums = options.pageLabels
      .map((r) => {
        const dict = [`/S /${r.style}`];
        if (r.startNumber !== undefined) dict.push(`/St ${r.startNumber}`);
        return `${r.startPageIndex} << ${dict.join(' ')} >>`;
      })
      .join(' ');
    catalogParts.push(`/PageLabels << /Nums [${nums}] >>`);
  }
  if (outlinesObj !== null) {
    catalogParts.push(`/Outlines ${outlinesObj} 0 R`);
  }
  setAscii(1, `<< ${catalogParts.join(' ')} >>`);

  const chunks: Buffer[] = [];
  let offset = 0;
  const pushBuf = (b: Buffer) => {
    chunks.push(b);
    offset += b.byteLength;
  };
  const pushStr = (s: string) => pushBuf(Buffer.from(s, 'latin1'));

  pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const offsets = new Map<number, number>();
  for (let i = 1; i < nextObj; i += 1) {
    offsets.set(i, offset);
    pushStr(`${i} 0 obj\n`);
    pushBuf(objects.get(i)!);
    pushStr('\nendobj\n');
  }
  const xrefOffset = offset;
  pushStr(`xref\n0 ${nextObj}\n0000000000 65535 f \n`);
  for (let i = 1; i < nextObj; i += 1) {
    pushStr(`${String(offsets.get(i)!).padStart(10, '0')} 00000 n \n`);
  }
  pushStr(
    `trailer\n<< /Size ${nextObj} /Root 1 0 R /Info ${infoObj} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );
  return new Uint8Array(Buffer.concat(chunks));
}

export function buildE2eNativePdf(): Uint8Array {
  return buildMinimalPdf({
    title: 'Deep Reading Field Guide',
    pageLabels: [
      { startPageIndex: 0, style: 'r', startNumber: 1 },
      { startPageIndex: 1, style: 'D', startNumber: 1 },
    ],
    outlines: [
      { title: 'Preface', pageNumber: 1 },
      { title: 'Chapter One Deep Reading', pageNumber: 2 },
    ],
    pages: [
      {
        lines: [
          { text: 'Preface to Deep Reading', y: 720, fontSize: 16 },
          {
            text: 'Front matter introduction with Roman numeral printed page label.',
            y: 680,
            fontSize: 12,
          },
        ],
      },
      {
        lines: [
          { text: 'Chapter One Deep Reading', y: 720, fontSize: 16 },
          {
            text: 'Careful readers build durable mental models by tracing every argument.',
            y: 680,
            fontSize: 12,
          },
          {
            text: 'Second paragraph on printed page one reinforces structural comprehension.',
            y: 640,
            fontSize: 12,
          },
        ],
      },
      {
        lines: [
          {
            text: 'Third physical page continues the argument with clear supporting evidence.',
            y: 720,
            fontSize: 12,
          },
          {
            text: 'Readers return to cached passages offline without losing context.',
            y: 680,
            fontSize: 12,
          },
        ],
      },
    ],
  });
}

export function buildE2eScannedPdf(): Uint8Array {
  return buildMinimalPdf({
    title: 'Scanned Archive Folio',
    pages: [{ lines: [], scannedImage: true }],
  });
}
