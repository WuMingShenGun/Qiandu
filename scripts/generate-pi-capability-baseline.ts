import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildPiCatalogFromProviderFiles } from '../apps/server/src/models/model-capability-index.ts';

interface CliOptions {
  readonly dataDir: string;
  readonly outPath: string;
  readonly version?: string;
  readonly updatedAt?: string;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let dataDir: string | undefined;
  let outPath = resolve(
    import.meta.dirname,
    '..',
    'apps',
    'server',
    'src',
    'models',
    'pi-capability-baseline.ts',
  );
  let version: string | undefined;
  let updatedAt: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === '--data-dir' && next) {
      dataDir = resolve(next);
      index += 1;
    } else if (arg === '--out' && next) {
      outPath = resolve(next);
      index += 1;
    } else if (arg === '--version' && next) {
      version = next;
      index += 1;
    } else if (arg === '--updated-at' && next) {
      updatedAt = next;
      index += 1;
    }
  }
  if (!dataDir) {
    throw new Error(
      'Usage: node scripts/generate-pi-capability-baseline.ts --data-dir <pi-ai/dist/providers/data> [--out path] [--version x.y.z] [--updated-at ISO]',
    );
  }
  return {
    dataDir,
    outPath,
    ...(version !== undefined ? { version } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function readPackageVersion(dataDir: string): string {
  const packageJsonPath = resolve(dataDir, '..', '..', '..', 'package.json');
  if (!existsSync(packageJsonPath)) {
    throw new Error(
      `Could not find @earendil-works/pi-ai package.json near ${dataDir}.`,
    );
  }
  const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
    version?: unknown;
  };
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error('Package metadata is missing a version string.');
  }
  return parsed.version;
}

function readManifestGeneratedAt(dataDir: string): string {
  const manifestPath = join(dataDir, '.manifest.json');
  if (!existsSync(manifestPath)) {
    return new Date(0).toISOString();
  }
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    generatedAt?: unknown;
  };
  return typeof parsed.generatedAt === 'string'
    ? parsed.generatedAt
    : new Date(0).toISOString();
}

function quote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function formatNumber(value: number): string {
  return String(value);
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const files = readdirSync(options.dataDir)
    .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    .sort();
  if (files.length === 0) {
    throw new Error(`No provider data JSON files found in ${options.dataDir}.`);
  }
  const parsedFiles = files.map((filename) => ({
    filename,
    parsed: JSON.parse(
      readFileSync(join(options.dataDir, filename), 'utf8'),
    ) as unknown,
  }));
  const { models } = buildPiCatalogFromProviderFiles(parsedFiles);
  const rows = [...models.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, metadata]) => {
      const costInput = metadata.costHint?.inputPerMillion ?? null;
      const costOutput = metadata.costHint?.outputPerMillion ?? null;
      return `  [${quote(id)}, ${formatNumber(metadata.contextWindow)}, ${formatNumber(metadata.maxOutput)}, ${metadata.inputModalities.includes('image') ? 'true' : 'false'}, ${quote(metadata.reasoningLevels.join(','))}, ${quote(metadata.family ?? 'unknown')}, ${costInput === null ? 'null' : formatNumber(costInput)}, ${costOutput === null ? 'null' : formatNumber(costOutput)}],`;
    });
  const version = options.version ?? readPackageVersion(options.dataDir);
  const updatedAt =
    options.updatedAt ?? readManifestGeneratedAt(options.dataDir);
  const content = `// Generated from @earendil-works/pi-ai ${version} dist/providers/data/*.json.
// Regenerate with: node scripts/generate-pi-capability-baseline.ts --data-dir <pi-ai/dist/providers/data>

export const PI_CAPABILITY_BASELINE_VERSION = ${quote(version)};
export const PI_CAPABILITY_BASELINE_UPDATED_AT = ${quote(updatedAt)};

export type PiCapabilityBaselineRow = readonly [
  id: string,
  contextWindow: number,
  maxOutput: number,
  supportsImage: boolean,
  reasoningLevels: string,
  family: string,
  costInputPerMillion: number | null,
  costOutputPerMillion: number | null,
];

export const PI_CAPABILITY_BASELINE_ROWS: readonly PiCapabilityBaselineRow[] = [
${rows.join('\n')}
];
`;
  writeFileSync(options.outPath, content, 'utf8');
  console.info(
    `[baseline] wrote ${models.size} normalized models (pi-ai ${version}) to ${options.outPath}`,
  );
}

main();
