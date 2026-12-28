import {
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import webPackage from './package.json' with { type: 'json' };

const require = createRequire(import.meta.url);
const PDFJS_ASSET_SUBDIRS = [
  'wasm',
  'cmaps',
  'standard_fonts',
  'iccs',
] as const;

const PDFJS_DEV_MIME: Readonly<Record<string, string>> = {
  '.wasm': 'application/wasm',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.icc': 'application/vnd.iccprofile',
};

function resolvePdfjsDistRoot(): string {
  return dirname(require.resolve('pdfjs-dist/package.json'));
}

/**
 * Bundles PDF.js runtime decoder assets (JBIG2/OpenJPEG/QCMS WASM, Adobe CMaps,
 * standard fonts, and ICC profiles) into `<outDir>/pdfjs/` for production builds
 * and serves them directly in Vite dev mode so scanned JBIG2/JPX and CJK PDFs
 * always render cleanly without missing-decoder blank canvases.
 */
function pdfjsRuntimeAssetsPlugin(): Plugin {
  let resolvedOutDir = resolve(process.cwd(), 'dist');

  return {
    name: 'qiandu-pdfjs-runtime-assets',
    configResolved(config) {
      resolvedOutDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      const pdfjsRoot = resolvePdfjsDistRoot();
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const rawUrl = (req.url ?? '/').split('?')[0] ?? '/';
        let decoded: string;
        try {
          decoded = decodeURIComponent(rawUrl);
        } catch {
          res.statusCode = 400;
          res.end('Bad Request');
          return;
        }
        const stripped = decoded.replace(/^\/+/, '');
        const [subdir, ...rest] = stripped.split('/');
        if (
          !subdir ||
          !(PDFJS_ASSET_SUBDIRS as readonly string[]).includes(subdir) ||
          rest.length === 0 ||
          rest.some((segment) => segment === '..' || segment.includes('\\'))
        ) {
          next();
          return;
        }
        const baseDir = resolve(pdfjsRoot, subdir);
        const candidate = resolve(baseDir, ...rest);
        const rel = relative(baseDir, candidate);
        if (
          rel === '..' ||
          rel.startsWith(`..${sep}`) ||
          isAbsolute(rel) ||
          !existsSync(candidate) ||
          !statSync(candidate).isFile()
        ) {
          next();
          return;
        }
        const ext = extname(candidate).toLowerCase();
        res.setHeader(
          'content-type',
          PDFJS_DEV_MIME[ext] ?? 'application/octet-stream',
        );
        res.setHeader('x-content-type-options', 'nosniff');
        createReadStream(candidate).pipe(res);
      });
    },
    writeBundle() {
      const pdfjsRoot = resolvePdfjsDistRoot();
      const targetRoot = join(resolvedOutDir, 'pdfjs');
      mkdirSync(targetRoot, { recursive: true });
      for (const subdir of PDFJS_ASSET_SUBDIRS) {
        const sourceDir = join(pdfjsRoot, subdir);
        if (existsSync(sourceDir)) {
          cpSync(sourceDir, join(targetRoot, subdir), { recursive: true });
        }
      }
    },
  };
}

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(webPackage.version),
  },
  plugins: [react(), tailwindcss(), pdfjsRuntimeAssetsPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/v1': {
        target: 'http://127.0.0.1:3721',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
