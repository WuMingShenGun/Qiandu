import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyBuildArtifacts } from './lib/build-artifacts-gate.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const compiledServerPath = resolve(
  repoRoot,
  'apps',
  'server',
  'dist',
  'http',
  'server.js',
);
const webDistDir = resolve(repoRoot, 'apps', 'web', 'dist');

async function main(): Promise<void> {
  const serverMod = (await import(pathToFileURL(compiledServerPath).href)) as {
    readonly STATIC_MIME_TYPES?: Readonly<Record<string, string>>;
  };

  if (!serverMod.STATIC_MIME_TYPES) {
    console.error(
      '[qiandu] build artifacts gate FAILED: STATIC_MIME_TYPES export not found in compiled server.',
    );
    process.exit(1);
  }

  const result = verifyBuildArtifacts({
    webDistDir,
    staticMimeTypes: serverMod.STATIC_MIME_TYPES,
  });

  if (!result.ok) {
    console.error(
      `[qiandu] build artifacts gate FAILED (${result.violations.length} violation(s)):`,
    );
    for (const violation of result.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }

  console.info(
    `[qiandu] build artifacts gate passed (${result.checkedFiles} dist files, ${result.discoveredExtensions.length} MIME-covered extensions).`,
  );
}

main().catch((error: unknown) => {
  console.error('[qiandu] build artifacts gate crashed:', error);
  process.exit(1);
});
