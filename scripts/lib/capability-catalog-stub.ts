import { gzipSync } from 'node:zlib';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

export interface CapabilityCatalogRegistryStub {
  readonly url: string;
  getManifestHits(): number;
  getTarballHits(): number;
  close(): Promise<void>;
}

function writeTarString(
  buffer: Buffer,
  offset: number,
  length: number,
  value: string,
): void {
  buffer.write(
    value,
    offset,
    Math.min(length - 1, Buffer.byteLength(value)),
    'utf8',
  );
}

function buildSingleFileTarGz(path: string, content: string): Buffer {
  const header = Buffer.alloc(512);
  writeTarString(header, 0, 100, path);
  writeTarString(header, 100, 8, '0000644');
  writeTarString(header, 108, 8, '0000000');
  writeTarString(header, 116, 8, '0000000');
  const body = Buffer.from(content, 'utf8');
  header.write(
    `${body.length.toString(8).padStart(11, '0')}\0`,
    124,
    12,
    'ascii',
  );
  writeTarString(header, 136, 12, '00000000000');
  header.fill(0x20, 148, 156);
  header[156] = '0'.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  body.copy(padded);
  return gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024)]));
}

const PI_1_9_DATA = JSON.stringify({
  'google-generative-ai': {
    'chat:gemini-4-neon': {
      id: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: 2_097_152,
      maxTokens: 131_072,
      cost: { input: 1, output: 2 },
      type: 'chat',
    },
  },
});

export async function startCapabilityCatalogRegistryStub(): Promise<CapabilityCatalogRegistryStub> {
  let manifestHits = 0;
  let tarballHits = 0;
  let baseUrl = '';
  const tarball = buildSingleFileTarGz(
    'package/dist/providers/data/google.json',
    PI_1_9_DATA,
  );
  const server: Server = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (
        pathname === '/@earendil-works%2Fpi-ai/latest' ||
        pathname === '/@earendil-works/pi-ai/latest'
      ) {
        manifestHits += 1;
        const raw = JSON.stringify({
          name: '@earendil-works/pi-ai',
          version: '1.9.0',
          dist: { tarball: `${baseUrl}/pi-ai-1.9.0.tgz` },
        });
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw),
        });
        res.end(raw);
        return;
      }
      if (pathname === '/pi-ai-1.9.0.tgz') {
        tarballHits += 1;
        res.writeHead(200, {
          'content-type': 'application/gzip',
          'content-length': tarball.length,
        });
        res.end(tarball);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    },
  );
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    url: baseUrl,
    getManifestHits: () => manifestHits,
    getTarballHits: () => tarballHits,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}
