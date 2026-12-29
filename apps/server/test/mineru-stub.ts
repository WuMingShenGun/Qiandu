import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateRawSync } from 'node:zlib';

const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const EOCD_SIGNATURE = 0x06054b50;

export interface TestZipEntry {
  readonly path: string;
  readonly content?: string | Uint8Array;
  readonly symlinkTarget?: string;
}

let crcTable: Uint32Array | null = null;
function crc32(data: Uint8Array): number {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let b = 0; b < 8; b += 1) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = (crcTable[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function writeTestZip(entries: readonly TestZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const isSymlink = entry.symlinkTarget !== undefined;
    const isDir = !isSymlink && entry.path.endsWith('/');
    const raw = isSymlink
      ? Buffer.from(entry.symlinkTarget ?? '', 'utf8')
      : isDir
        ? Buffer.alloc(0)
        : typeof entry.content === 'string'
          ? Buffer.from(entry.content, 'utf8')
          : Buffer.from(entry.content ?? new Uint8Array());
    const externalAttr = isSymlink
      ? (0o120777 << 16) >>> 0
      : isDir
        ? (0o040755 << 16) >>> 0
        : (0o100644 << 16) >>> 0;
    const compress = !isDir && raw.length > 0;
    const method = compress ? 8 : 0;
    const payload = compress ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_HEADER_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_DIRECTORY_SIGNATURE, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(externalAttr, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name);

    localOffset += local.length + name.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

export interface MinerUStubBatchSubmission {
  readonly batchId: string;
  readonly modelVersion: string;
  readonly enableFormula: unknown;
  readonly enableTable: unknown;
  readonly language: unknown;
  readonly files: ReadonlyArray<{
    readonly name: string;
    readonly data_id?: string;
    readonly is_ocr?: boolean;
  }>;
  readonly authorization: string | undefined;
}

export interface MinerUStubUploadRecord {
  readonly batchId: string;
  readonly fileIndex: number;
  readonly byteLength: number;
  readonly hasAuthorization: boolean;
  readonly contentType: string | undefined;
  readonly headers: IncomingMessage['headers'];
}

export interface MinerUStubZipDownloadRecord {
  readonly batchId: string;
  readonly fileIndex: number;
  readonly hasAuthorization: boolean;
  readonly headers: IncomingMessage['headers'];
}

export interface MinerUStubItemPlan {
  readonly state?: 'done' | 'failed';
  readonly errMsg?: string;
  readonly zipBytes?: Buffer;
  readonly zipUrl?: string;
}

export interface MinerUStubBatchPlan {
  readonly httpStatus?: number;
  readonly code?: number | string;
  readonly msg?: string;
  readonly retryAfter?: string;
  readonly pollSequence?: readonly (
    'waiting-file' | 'pending' | 'running' | 'converting' | 'done' | 'failed'
  )[];
  readonly pollHttpStatus?: number;
  readonly itemPlan?: (fileIndex: number, name: string) => MinerUStubItemPlan;
  readonly useCrossOriginStorage?: boolean;
}

export interface MinerUStubServer {
  readonly baseUrl: string;
  readonly storageBaseUrl: string;
  readonly submissions: readonly MinerUStubBatchSubmission[];
  readonly uploads: readonly MinerUStubUploadRecord[];
  readonly zipDownloads: readonly MinerUStubZipDownloadRecord[];
  readonly pollCountByBatch: ReadonlyMap<string, number>;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function makeDefaultResultZip(name: string): Buffer {
  return writeTestZip([
    {
      path: 'content_list.json',
      content: JSON.stringify([
        {
          type: 'text',
          text: `MinerU 识别 ${name}`,
          bbox: [100, 100, 900, 180],
          page_idx: 0,
        },
      ]),
    },
  ]);
}

function closeHttpServer(srv: Server): Promise<void> {
  srv.closeAllConnections();
  return new Promise((resolve) => srv.close(() => resolve()));
}

export async function startMinerUStubServer(options?: {
  readonly expectedApiKey?: string;
  readonly onBatch?: (
    submission: MinerUStubBatchSubmission,
    batchNumber: number,
  ) => MinerUStubBatchPlan | void;
}): Promise<MinerUStubServer> {
  const submissions: MinerUStubBatchSubmission[] = [];
  const uploads: MinerUStubUploadRecord[] = [];
  const zipDownloads: MinerUStubZipDownloadRecord[] = [];
  const pollCountByBatch = new Map<string, number>();
  const batchPlans = new Map<string, MinerUStubBatchPlan>();
  const batchFiles = new Map<string, MinerUStubBatchSubmission['files']>();
  const uploadedBytes = new Map<string, Buffer>();
  let batchSeq = 0;

  let apiBaseUrl = '';
  let storageBaseUrl = '';

  const storageServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', storageBaseUrl || 'http://127.0.0.1');
    const uploadMatch = /^\/upload\/([^/]+)\/(\d+)$/.exec(url.pathname);
    if (req.method === 'PUT' && uploadMatch) {
      const batchId = decodeURIComponent(uploadMatch[1]!);
      const fileIndex = Number(uploadMatch[2]);
      const body = await readBody(req);
      uploads.push({
        batchId,
        fileIndex,
        byteLength: body.length,
        hasAuthorization: req.headers.authorization !== undefined,
        contentType: req.headers['content-type'],
        headers: req.headers,
      });
      if (req.headers.authorization !== undefined) {
        res.statusCode = 403;
        res.end('SignatureDoesNotMatch: unexpected Authorization header');
        return;
      }
      if (req.headers['content-type'] !== undefined) {
        res.statusCode = 403;
        res.end('SignatureDoesNotMatch: unexpected Content-Type header');
        return;
      }
      uploadedBytes.set(`${batchId}:${fileIndex}`, body);
      res.statusCode = 200;
      res.end();
      return;
    }

    const zipMatch = /^\/result\/([^/]+)\/(\d+)\.zip$/.exec(url.pathname);
    if (req.method === 'GET' && zipMatch) {
      const batchId = decodeURIComponent(zipMatch[1]!);
      const fileIndex = Number(zipMatch[2]);
      zipDownloads.push({
        batchId,
        fileIndex,
        hasAuthorization: req.headers.authorization !== undefined,
        headers: req.headers,
      });
      if (req.headers.authorization !== undefined) {
        res.statusCode = 403;
        res.end('SignatureDoesNotMatch: unexpected Authorization header');
        return;
      }
      const plan = batchPlans.get(batchId);
      const files = batchFiles.get(batchId) ?? [];
      const name = files[fileIndex]?.name ?? `page-${fileIndex + 1}.png`;
      const itemPlan = plan?.itemPlan?.(fileIndex, name);
      const zip = itemPlan?.zipBytes ?? makeDefaultResultZip(name);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/zip');
      res.end(zip);
      return;
    }

    res.statusCode = 404;
    res.end('Not found');
  });

  const apiServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', apiBaseUrl || 'http://127.0.0.1');

    if (req.method === 'POST' && url.pathname === '/api/v4/file-urls/batch') {
      const auth = req.headers.authorization;
      const bodyBuf = await readBody(req);
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(bodyBuf.toString('utf8')) as Record<
          string,
          unknown
        >;
      } catch {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ code: -60003, msg: 'invalid json' }));
        return;
      }

      if (
        options?.expectedApiKey &&
        auth !== `Bearer ${options.expectedApiKey}`
      ) {
        res.statusCode = 401;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({ code: 'A0202', msg: 'User authenticate failed' }),
        );
        return;
      }

      batchSeq += 1;
      const batchId = `batch-${batchSeq}`;
      const files = Array.isArray(parsed.files)
        ? (parsed.files as MinerUStubBatchSubmission['files'])
        : [];
      const submission: MinerUStubBatchSubmission = {
        batchId,
        modelVersion: String(parsed.model_version ?? ''),
        enableFormula: parsed.enable_formula,
        enableTable: parsed.enable_table,
        language: parsed.language,
        files,
        authorization: auth,
      };
      submissions.push(submission);

      const plan = options?.onBatch?.(submission, batchSeq) ?? {};
      if (plan.retryAfter) {
        res.setHeader('retry-after', plan.retryAfter);
      }
      if (plan.httpStatus && plan.httpStatus !== 200) {
        res.statusCode = plan.httpStatus;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            code: plan.code ?? plan.httpStatus,
            msg: plan.msg ?? `HTTP ${plan.httpStatus}`,
          }),
        );
        return;
      }
      if (plan.code !== undefined && plan.code !== 0) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            code: plan.code,
            msg: plan.msg ?? 'API error',
          }),
        );
        return;
      }

      batchPlans.set(batchId, plan);
      batchFiles.set(batchId, files);
      const targetHost =
        plan.useCrossOriginStorage === false ? apiBaseUrl : storageBaseUrl;
      const fileUrls = files.map(
        (_f, idx) =>
          `${targetHost}/upload/${encodeURIComponent(batchId)}/${idx}`,
      );

      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { batch_id: batchId, file_urls: fileUrls },
        }),
      );
      return;
    }

    const pollMatch = /^\/api\/v4\/extract-results\/batch\/([^/]+)$/.exec(
      url.pathname,
    );
    if (req.method === 'GET' && pollMatch) {
      const batchId = decodeURIComponent(pollMatch[1]!);
      if (
        options?.expectedApiKey &&
        req.headers.authorization !== `Bearer ${options.expectedApiKey}`
      ) {
        res.statusCode = 401;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({ code: 'A0202', msg: 'User authenticate failed' }),
        );
        return;
      }
      const plan = batchPlans.get(batchId);
      const files = batchFiles.get(batchId);
      if (!plan || !files) {
        res.statusCode = 404;
        res.end('batch not found');
        return;
      }
      if (plan.pollHttpStatus && plan.pollHttpStatus !== 200) {
        res.statusCode = plan.pollHttpStatus;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            code: plan.pollHttpStatus,
            msg: `poll HTTP ${plan.pollHttpStatus}`,
          }),
        );
        return;
      }

      const count = (pollCountByBatch.get(batchId) ?? 0) + 1;
      pollCountByBatch.set(batchId, count);
      const seq = plan.pollSequence ?? ['pending', 'done'];
      const phase = seq[Math.min(count - 1, seq.length - 1)]!;
      const targetHost =
        plan.useCrossOriginStorage === false ? apiBaseUrl : storageBaseUrl;

      const extractResult = files.map((f, idx) => {
        const itemPlan = plan.itemPlan?.(idx, f.name);
        if (phase === 'done' || phase === 'failed') {
          const finalState = itemPlan?.state ?? phase;
          return {
            file_name: f.name,
            data_id: f.data_id,
            state: finalState,
            err_msg:
              finalState === 'failed'
                ? (itemPlan?.errMsg ?? 'mineru parse failed')
                : '',
            full_zip_url:
              finalState === 'done'
                ? (itemPlan?.zipUrl ??
                  `${targetHost}/result/${encodeURIComponent(batchId)}/${idx}.zip`)
                : '',
          };
        }
        return {
          file_name: f.name,
          data_id: f.data_id,
          state: phase,
          err_msg: '',
        };
      });

      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { batch_id: batchId, extract_result: extractResult },
        }),
      );
      return;
    }

    // Mirror upload/result routes on apiServer when useCrossOriginStorage === false
    const uploadMatch = /^\/upload\/([^/]+)\/(\d+)$/.exec(url.pathname);
    if (req.method === 'PUT' && uploadMatch) {
      const batchId = decodeURIComponent(uploadMatch[1]!);
      const fileIndex = Number(uploadMatch[2]);
      const body = await readBody(req);
      uploads.push({
        batchId,
        fileIndex,
        byteLength: body.length,
        hasAuthorization: req.headers.authorization !== undefined,
        contentType: req.headers['content-type'],
        headers: req.headers,
      });
      res.statusCode = 200;
      res.end();
      return;
    }
    const zipMatch = /^\/result\/([^/]+)\/(\d+)\.zip$/.exec(url.pathname);
    if (req.method === 'GET' && zipMatch) {
      const batchId = decodeURIComponent(zipMatch[1]!);
      const fileIndex = Number(zipMatch[2]);
      zipDownloads.push({
        batchId,
        fileIndex,
        hasAuthorization: req.headers.authorization !== undefined,
        headers: req.headers,
      });
      const plan = batchPlans.get(batchId);
      const files = batchFiles.get(batchId) ?? [];
      const name = files[fileIndex]?.name ?? `page-${fileIndex + 1}.png`;
      const itemPlan = plan?.itemPlan?.(fileIndex, name);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/zip');
      res.end(itemPlan?.zipBytes ?? makeDefaultResultZip(name));
      return;
    }

    res.statusCode = 404;
    res.end('Not found');
  });

  await Promise.all([
    new Promise<void>((resolve) =>
      storageServer.listen(0, '127.0.0.1', resolve),
    ),
    new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve)),
  ]);
  const storageAddr = storageServer.address() as AddressInfo;
  const apiAddr = apiServer.address() as AddressInfo;
  storageBaseUrl = `http://127.0.0.1:${storageAddr.port}`;
  apiBaseUrl = `http://127.0.0.1:${apiAddr.port}`;

  return {
    baseUrl: apiBaseUrl,
    storageBaseUrl,
    submissions,
    uploads,
    zipDownloads,
    pollCountByBatch,
    async close() {
      await Promise.all([
        closeHttpServer(apiServer),
        closeHttpServer(storageServer),
      ]);
    },
  };
}
