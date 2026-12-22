import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runArchitectureGate } from './lib/architecture-gate.ts';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');

const result = runArchitectureGate(repoRoot);

if (!result.ok) {
  console.error(
    `Architecture gate failed with ${result.violations.length} violation(s) across ${result.scannedFiles} file(s):`,
  );
  for (const violation of result.violations) {
    const location =
      violation.line !== undefined
        ? `${violation.file}:${violation.line}`
        : violation.file;
    console.error(`  [${violation.rule}] ${location} — ${violation.message}`);
  }
  process.exit(1);
}

console.info(
  `[qiandu] architecture gate passed (${result.scannedFiles} files scanned, 0 violations).`,
);
