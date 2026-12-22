import { existsSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

interface BuildArtifactsCheckResult {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly discoveredExtensions: readonly string[];
  readonly violations: readonly string[];
}

export const REQUIRED_WEB_DIST_FILES = [
  'index.html',
  'pdfjs/wasm/jbig2.wasm',
  'pdfjs/wasm/openjpeg.wasm',
  'pdfjs/wasm/qcms_bg.wasm',
  'pdfjs/cmaps/Adobe-GB1-UCS2.bcmap',
  'pdfjs/iccs/CGATS001Compat-v2-micro.icc',
] as const;

const REQUIRED_NON_EMPTY_WEB_DIST_DIRS = ['pdfjs/standard_fonts'] as const;

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) {
    return results;
  }
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Verifies the compiled web bundle includes required PDF.js WASM/CMap/font/ICC
 * runtime assets and that every emitted static file extension is explicitly
 * registered in the server's static MIME table (preventing silent blank-page
 * failures from missing decoders or wrong WASM MIME types).
 */
export function verifyBuildArtifacts(options: {
  readonly webDistDir: string;
  readonly staticMimeTypes: Readonly<Record<string, string>>;
}): BuildArtifactsCheckResult {
  const { webDistDir, staticMimeTypes } = options;
  const violations: string[] = [];

  if (!existsSync(webDistDir) || !statSync(webDistDir).isDirectory()) {
    return {
      ok: false,
      checkedFiles: 0,
      discoveredExtensions: [],
      violations: [`Web build output directory missing: ${webDistDir}`],
    };
  }

  for (const relPath of REQUIRED_WEB_DIST_FILES) {
    const absPath = join(webDistDir, relPath);
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      violations.push(`Missing required web build artifact: ${relPath}`);
    }
  }

  for (const relDir of REQUIRED_NON_EMPTY_WEB_DIST_DIRS) {
    const absDir = join(webDistDir, relDir);
    if (
      !existsSync(absDir) ||
      !statSync(absDir).isDirectory() ||
      readdirSync(absDir).length === 0
    ) {
      violations.push(
        `Required web build asset directory is missing or empty: ${relDir}`,
      );
    }
  }

  if (staticMimeTypes['.wasm'] !== 'application/wasm') {
    violations.push(
      `Server STATIC_MIME_TYPES['.wasm'] must be "application/wasm" (got ${String(staticMimeTypes['.wasm'])}).`,
    );
  }

  const allFiles = walkFiles(webDistDir);
  const extSet = new Set<string>();
  for (const absPath of allFiles) {
    const ext = extname(absPath).toLowerCase();
    if (ext.length > 0) {
      extSet.add(ext);
    }
  }

  const discoveredExtensions = [...extSet].sort();
  for (const ext of discoveredExtensions) {
    if (!(ext in staticMimeTypes)) {
      violations.push(
        `Emitted web dist extension "${ext}" is missing from server STATIC_MIME_TYPES.`,
      );
    }
  }

  return {
    ok: violations.length === 0,
    checkedFiles: allFiles.length,
    discoveredExtensions,
    violations,
  };
}
