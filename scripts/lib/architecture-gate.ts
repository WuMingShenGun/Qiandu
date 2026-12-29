import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import {
  dirname,
  extname,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import ts from 'typescript';
import {
  FORBIDDEN_WEB_PACKAGES,
  FORBIDDEN_WEB_PREFIXES,
  NODE_BUILTIN_NAMES,
} from './forbidden-imports.ts';
import { readWorkspaceVersions } from './version-sync.ts';

type GateRule =
  | 'no-legacy-codename'
  | 'no-private-paths-or-hosts'
  | 'pure-web-boundary'
  | 'no-electron-fork'
  | 'oss-baseline'
  | 'gitignore-hygiene'
  | 'tsx-component-size'
  | 'no-native-dialogs'
  | 'no-ratio-anchors'
  | 'no-unused-exports'
  | 'no-unfiltered-child-env'
  | 'no-new-fetch-double-tests'
  | 'no-scattered-qiandu-env'
  | 'version-sync'
  | 'no-ps51-utf8-bom'
  | 'no-forbidden-reader-terms'
  | 'no-uncommented-e2e-sleep'
  | 'no-new-inline-jsx-test-fixtures'
  | 'no-hardcoded-app-version-in-tests';

interface GateViolation {
  readonly rule: GateRule;
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

interface GateOptions {
  readonly extraForbiddenTokenHashes?: readonly string[];
}

interface GateResult {
  readonly ok: boolean;
  readonly scannedFiles: number;
  readonly violations: readonly GateViolation[];
}

// Skipped only at repository root (never obscures nested source dirs like apps/server/src/secrets/).
const ROOT_SKIPPED_DIRS = new Set([
  '.git',
  '.scratch',
  'data',
  'secrets',
  'logs',
]);

// Vendor and build output directories skipped at any depth.
const ANYWHERE_SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.vite',
]);

const ROOT_SKIPPED_FILES = new Set([
  '.git',
  'AGENTS.md',
  'CLAUDE.md',
  'pnpm-lock.yaml',
  '.env',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.pdf',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.zip',
  '.tar',
  '.gz',
  '.sqlite',
  '.db',
  '.key',
  '.pem',
]);

const CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const NODE_BUILTINS = new Set(NODE_BUILTIN_NAMES);
const FORBIDDEN_PACKAGES = new Set(FORBIDDEN_WEB_PACKAGES);
const MAX_TSX_COMPONENT_LINES = 500;
const BANNED_NATIVE_DIALOG_NAMES = new Set(['confirm', 'alert', 'prompt']);
const GLOBAL_DIALOG_RECEIVERS = new Set(['window', 'globalThis', 'self']);
const BANNED_RATIO_ANCHOR_IDENTIFIERS = new Set([
  'anchorRatio',
  'horizontalRatio',
  'anchor_ratio',
  'horizontal_ratio',
]);

const SUBPROCESS_SPAWN_NAMES = new Set([
  'spawn',
  'spawnSync',
  'execFile',
  'execFileSync',
]);

// Minimal allowlist of internal/OS/harness callers that legitimately omit env filtering.
const UNFILTERED_CHILD_ENV_ALLOWLIST = new Set([
  'apps/server/src/acp/acp-process-kill.ts', // Windows taskkill teardown helper
  'scripts/agent-edit.ts', // local git diff/rev-parse/apply CLI helper
  'scripts/lib/cdp-browser.ts', // `which` binary lookup; browser launch strips QIANDU_*
  'scripts/lib/flow.ts', // local git / pnpm check:full harness; orca uses stripQianduEnv()
]);

// Frozen legacy allowlist of web test/fixture files that predate the real-server rule.
// New test files must drive a loopback createQianduServer instead of overriding fetch.
const LEGACY_FETCH_DOUBLE_TEST_ALLOWLIST = new Set([
  'apps/web/test/checkpoint-multi-thread-fixture.tsx',
  'apps/web/test/checkpoint-streaming-fixture.tsx',
  'apps/web/test/cognitive-settings.test.ts',
  'apps/web/test/notes-page-e2e.test.ts',
  'apps/web/test/reader-layout-avoidance-fixture.tsx',
  'apps/web/test/review-page.test.ts',
]);

// Frozen legacy allowlist of web browser test files with inline JSX/module fixture strings.
// New tests must place fixtures in typed .tsx modules checked by apps/web/tsconfig.test.json.
// Entries may be removed cleanly as legacy files are migrated.
const LEGACY_INLINE_JSX_FIXTURE_ALLOWLIST = new Set([
  'apps/web/test/acp-account-pool.test.ts',
  'apps/web/test/cognitive-settings.test.ts',
  'apps/web/test/dialogue-sidebar.test.ts',
  'apps/web/test/model-defaults-loading.test.ts',
  'apps/web/test/model-selector-focus.test.ts',
  'apps/web/test/reader-notes-recovery.test.ts',
  'apps/web/test/retrieval-panels.test.ts',
  'apps/web/test/sidebar-font-size.test.ts',
]);

const APP_TEST_FILE_PATTERN =
  /^apps\/[^/]+\/(?:test\/.*\.(?:ts|tsx)|src\/.*\.test\.(?:ts|tsx))$/;
const VIRTUAL_FIXTURE_ID_PATTERN =
  /^(?:\/?fixture\.(?:tsx|jsx|ts|js)|\/__[A-Za-z0-9_-]*harness\.(?:tsx|jsx|ts|js))$/;
const INLINE_MODULE_SCRIPT_PATTERN =
  /<script\b(?![^>]*\bsrc\s*=)[^>]*\btype=["']module["'][^>]*>[\s\S]*\S[\s\S]*<\/script>/i;
const INLINE_MODULE_SCRIPT_OPEN_PATTERN =
  /<script\b(?![^>]*\bsrc\s*=)[^>]*\btype=["']module["'][^>]*>/i;
const INLINE_REACT_FIXTURE_IMPORT_PATTERN =
  /\bfrom\s+['"](?:\/src\/|react(?:-dom\/client)?['"])/;
const INLINE_JSX_COMPONENT_RETURN_PATTERN =
  /\bexport\s+(?:default\s+)?function\b[\s\S]*?\breturn\s*\(?\s*<[A-Za-z]/;
const INLINE_JSX_TAG_PATTERN = /<[A-Za-z][A-Za-z0-9]*[\s/>]/;

// Minimal config/entry boundary allowed to read process.env.QIANDU_* directly in apps/server/src.
const QIANDU_ENV_BOUNDARY_ALLOWLIST = new Set([
  'apps/server/src/config.ts',
  'apps/server/src/main.ts',
  'apps/server/src/cli/reset-password.ts',
  'apps/server/src/cognitive/prompt-registry.ts',
  'apps/server/src/http/server.ts',
]);

// One-way SHA-256 digest of the retired legacy codename (never stored in plaintext).
const DEFAULT_FORBIDDEN_TOKEN_HASHES: readonly string[] = [
  'be4abe3edbe4d9927c874597e75167b816c6d746aa568111d1ca7eb30ff3129a',
];

interface PrivacyPattern {
  readonly label: string;
  readonly regex: RegExp;
}

const PRIVACY_PATTERNS: readonly PrivacyPattern[] = [
  {
    label: 'Unix/macOS personal home path',
    regex: /(?:^|[\s"'`(=])\/(?:home|Users)\/[A-Za-z0-9._-]+/,
  },
  {
    label: 'Windows drive absolute path',
    regex: /(?:^|[\s"'`(=])[A-Za-z]:(?:\\|\\\\|\/)[A-Za-z0-9._\u4e00-\u9fff-]+/,
  },
  {
    label: 'Tailscale MagicDNS domain',
    regex: /\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b/i,
  },
  {
    label: 'private intranet domain (.local/.lan/.internal/.home.arpa)',
    regex:
      /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|lan|internal|home\.arpa)\b/i,
  },
  {
    label: 'Tailscale CGNAT IPv4 address',
    regex:
      /(?:^|[^\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:[^\d.]|$)/,
  },
  {
    label: 'private LAN IPv4 address (192.168.x.x)',
    regex:
      /(?:^|[^\d.])192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:[^\d.]|$)/,
  },
  {
    label: 'private LAN IPv4 address (10.x.x.x)',
    regex:
      /(?:^|[^\d.])10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:[^\d.]|$)/,
  },
  {
    label: 'private LAN IPv4 address (172.16-31.x.x)',
    regex:
      /(?:^|[^\d.])172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:[^\d.]|$)/,
  },
];

const REQUIRED_GITIGNORE_TOKENS = [
  '/.scratch/',
  '/AGENTS.md',
  '.env',
  '*.sqlite',
  '*.sqlite-journal',
  '/data/',
  '/secrets/',
] as const;

function toPosixPath(relPath: string): string {
  return relPath.split(sep).join(posix.sep);
}

function sha256Lower(token: string): string {
  return createHash('sha256').update(token.toLowerCase()).digest('hex');
}

function lineContainsForbiddenToken(
  line: string,
  forbiddenHashes: ReadonlySet<string>,
): boolean {
  const chunks = line.match(/[A-Z]?[a-z]+|[A-Z]+(?=[A-Z][a-z]|[^A-Za-z]|$)/g);
  if (!chunks || chunks.length === 0) {
    return false;
  }

  const maxWindow = Math.min(3, chunks.length);
  for (let i = 0; i < chunks.length; i += 1) {
    let combined = '';
    for (
      let width = 0;
      width < maxWindow && i + width < chunks.length;
      width += 1
    ) {
      combined += chunks[i + width]!;
      if (combined.length >= 4 && forbiddenHashes.has(sha256Lower(combined))) {
        return true;
      }
    }
  }
  return false;
}

function walkRepoFiles(rootDir: string): string[] {
  const results: string[] = [];

  function visit(currentDir: string, isRoot: boolean): void {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (
          ANYWHERE_SKIPPED_DIRS.has(entry.name) ||
          (isRoot && ROOT_SKIPPED_DIRS.has(entry.name))
        ) {
          continue;
        }
        visit(join(currentDir, entry.name), false);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (
        (isRoot && ROOT_SKIPPED_FILES.has(entry.name)) ||
        entry.name.endsWith('.local.md') ||
        (entry.name.startsWith('.env.') && entry.name !== '.env.example')
      ) {
        continue;
      }

      const ext = extname(entry.name).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) {
        continue;
      }

      results.push(join(currentDir, entry.name));
    }
  }

  visit(rootDir, true);
  return results;
}

function isForbiddenWebImport(specifier: string): string | null {
  for (const prefix of FORBIDDEN_WEB_PREFIXES) {
    if (specifier.startsWith(prefix)) {
      return `disallowed module "${specifier}"`;
    }
  }

  const rootPkg = specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : (specifier.split('/')[0] ?? specifier);

  if (NODE_BUILTINS.has(specifier) || NODE_BUILTINS.has(rootPkg)) {
    return `Node built-in module "${specifier}"`;
  }

  if (FORBIDDEN_PACKAGES.has(specifier) || FORBIDDEN_PACKAGES.has(rootPkg)) {
    return `forbidden server/desktop/database module "${specifier}"`;
  }

  if (specifier.includes('/apps/server') || specifier.includes('../server')) {
    return `cross-boundary server import "${specifier}"`;
  }

  return null;
}

function checkOssBaseline(rootDir: string, violations: GateViolation[]): void {
  const licensePath = join(rootDir, 'LICENSE');
  if (!existsSync(licensePath)) {
    violations.push({
      rule: 'oss-baseline',
      file: 'LICENSE',
      message: 'Missing root LICENSE file (must be AGPL-3.0).',
    });
  } else {
    const licenseText = readFileSync(licensePath, 'utf8');
    if (
      !licenseText.includes('GNU AFFERO GENERAL PUBLIC LICENSE') ||
      !licenseText.includes('Version 3')
    ) {
      violations.push({
        rule: 'oss-baseline',
        file: 'LICENSE',
        message: 'Root LICENSE must contain the GNU AGPL-3.0 license text.',
      });
    }
  }

  if (!existsSync(join(rootDir, '.env.example'))) {
    violations.push({
      rule: 'oss-baseline',
      file: '.env.example',
      message: 'Missing sanitized root .env.example template.',
    });
  }

  if (!existsSync(join(rootDir, 'GLOSSARY.md'))) {
    violations.push({
      rule: 'oss-baseline',
      file: 'GLOSSARY.md',
      message: 'Missing root GLOSSARY.md domain glossary.',
    });
  }

  const adrDir = join(rootDir, 'docs', 'adr');
  if (!existsSync(adrDir) || !statSync(adrDir).isDirectory()) {
    violations.push({
      rule: 'oss-baseline',
      file: 'docs/adr',
      message: 'Missing docs/adr directory for architecture decision records.',
    });
  } else {
    const adrFiles = readdirSync(adrDir).filter((name) => name.endsWith('.md'));
    if (adrFiles.length === 0) {
      violations.push({
        rule: 'oss-baseline',
        file: 'docs/adr',
        message: 'docs/adr must contain at least one ADR markdown document.',
      });
    }
  }

  const pkgPath = join(rootDir, 'package.json');
  if (!existsSync(pkgPath)) {
    violations.push({
      rule: 'oss-baseline',
      file: 'package.json',
      message: 'Missing root package.json.',
    });
  } else {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      packageManager?: unknown;
    };
    if (
      typeof pkg.packageManager !== 'string' ||
      !/^pnpm@\d+\.\d+\.\d+/.test(pkg.packageManager)
    ) {
      violations.push({
        rule: 'oss-baseline',
        file: 'package.json',
        message: 'Root package.json must pin "packageManager" to "pnpm@x.y.z".',
      });
    }
  }

  const gitignorePath = join(rootDir, '.gitignore');
  if (!existsSync(gitignorePath)) {
    violations.push({
      rule: 'gitignore-hygiene',
      file: '.gitignore',
      message: 'Missing root .gitignore.',
    });
  } else {
    const lines = new Set(
      readFileSync(gitignorePath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim()),
    );
    for (const token of REQUIRED_GITIGNORE_TOKENS) {
      if (!lines.has(token)) {
        violations.push({
          rule: 'gitignore-hygiene',
          file: '.gitignore',
          message: `Root .gitignore must exclude "${token}".`,
        });
      }
    }
  }
}

function scriptKindForExt(ext: string): ts.ScriptKind {
  switch (ext) {
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.jsx':
      return ts.ScriptKind.JSX;
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

function getLineNumber(sourceFile: ts.SourceFile, node: ts.Node): number {
  return (
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
  );
}

interface SourceAstChecks {
  readonly checkImports: boolean;
  readonly checkElectron: boolean;
  readonly checkNativeDialogs: boolean;
  readonly checkRatioAnchors: boolean;
  readonly checkUnfilteredChildEnv: boolean;
  readonly checkNewFetchDoubles: boolean;
  readonly checkScatteredQianduEnv: boolean;
  readonly checkNewInlineJsxFixtures: boolean;
  readonly hardcodedAppVersion: string | null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readRootPackageVersion(rootDir: string): string | null {
  const pkgPath = join(rootDir, 'package.json');
  if (!existsSync(pkgPath)) {
    return null;
  }
  const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    readonly version?: unknown;
  };
  return typeof parsed.version === 'string' && parsed.version.trim().length > 0
    ? parsed.version.trim()
    : null;
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) {
    return name.text;
  }
  return null;
}

function hasInlineReactFixtureCode(text: string): boolean {
  if (INLINE_JSX_COMPONENT_RETURN_PATTERN.test(text)) {
    return true;
  }
  return (
    /\bcreateRoot\s*\(/.test(text) &&
    (INLINE_REACT_FIXTURE_IMPORT_PATTERN.test(text) ||
      INLINE_JSX_TAG_PATTERN.test(text))
  );
}

function templateStaticText(node: ts.TemplateExpression): string {
  return (
    node.head.text +
    node.templateSpans.map((span) => span.literal.text).join('')
  );
}

function countPhysicalLines(content: string): number {
  if (content.length === 0) {
    return 0;
  }
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isProcessEnvExpression(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr);
  return (
    ts.isPropertyAccessExpression(inner) &&
    inner.name.text === 'env' &&
    ts.isIdentifier(unwrapExpression(inner.expression)) &&
    (unwrapExpression(inner.expression) as ts.Identifier).text === 'process'
  );
}

function isUnfilteredEnvSpread(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr);
  return (
    ts.isObjectLiteralExpression(inner) &&
    inner.properties.some(
      (prop) =>
        ts.isSpreadAssignment(prop) && isProcessEnvExpression(prop.expression),
    )
  );
}

function isGlobalFetchTarget(expr: ts.Expression): boolean {
  const target = unwrapExpression(expr);
  if (ts.isPropertyAccessExpression(target) && target.name.text === 'fetch') {
    const receiver = unwrapExpression(target.expression);
    return (
      ts.isIdentifier(receiver) && GLOBAL_DIALOG_RECEIVERS.has(receiver.text)
    );
  }
  if (
    ts.isElementAccessExpression(target) &&
    target.argumentExpression &&
    ts.isStringLiteralLike(target.argumentExpression) &&
    target.argumentExpression.text === 'fetch'
  ) {
    const receiver = unwrapExpression(target.expression);
    return (
      ts.isIdentifier(receiver) && GLOBAL_DIALOG_RECEIVERS.has(receiver.text)
    );
  }
  return false;
}

function collectChildProcessSpawnLocals(
  sourceFile: ts.SourceFile,
): Set<string> {
  const locals = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteralLike(statement.moduleSpecifier)
    ) {
      continue;
    }
    const spec = statement.moduleSpecifier.text;
    if (spec !== 'node:child_process' && spec !== 'child_process') {
      continue;
    }
    const namedBindings = statement.importClause?.namedBindings;
    if (!namedBindings || !ts.isNamedImports(namedBindings)) {
      continue;
    }
    for (const element of namedBindings.elements) {
      const imported = element.propertyName
        ? element.propertyName.text
        : element.name.text;
      if (SUBPROCESS_SPAWN_NAMES.has(imported)) {
        locals.add(element.name.text);
      }
    }
  }
  return locals;
}

function getSubprocessOptionsArg(
  call: ts.CallExpression,
): ts.Expression | undefined {
  const second = call.arguments[1];
  if (second !== undefined) {
    const unwrappedSecond = unwrapExpression(second);
    if (ts.isObjectLiteralExpression(unwrappedSecond)) {
      return unwrappedSecond;
    }
  }
  const third = call.arguments[2];
  if (third !== undefined) {
    const unwrappedThird = unwrapExpression(third);
    if (
      !ts.isArrowFunction(unwrappedThird) &&
      !ts.isFunctionExpression(unwrappedThird)
    ) {
      return unwrappedThird;
    }
  }
  return undefined;
}

function inspectSourceAst(
  relPath: string,
  content: string,
  checks: SourceAstChecks,
  violations: GateViolation[],
): void {
  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.ESNext,
    true,
    scriptKindForExt(extname(relPath).toLowerCase()),
  );
  const childProcessLocals = checks.checkUnfilteredChildEnv
    ? collectChildProcessSpawnLocals(sourceFile)
    : new Set<string>();
  const vAppVersionPattern =
    checks.hardcodedAppVersion !== null
      ? new RegExp(
          `(?:^|[^0-9A-Za-z.])v${escapeRegExp(checks.hardcodedAppVersion)}(?:$|[^0-9A-Za-z.-])`,
        )
      : null;

  function reportIfForbiddenImport(specifier: string, node: ts.Node): void {
    const reason = isForbiddenWebImport(specifier);
    if (reason !== null) {
      violations.push({
        rule: 'pure-web-boundary',
        file: relPath,
        line: getLineNumber(sourceFile, node),
        message: `Disallowed import in pure Web/shared module: ${reason}.`,
      });
    }
  }

  function reportElectronFork(node: ts.Node): void {
    violations.push({
      rule: 'no-electron-fork',
      file: relPath,
      line: getLineNumber(sourceFile, node),
      message:
        'Business code must not branch on Electron runtime checks (isElectron / window.electron / process.versions.electron).',
    });
  }

  function visit(node: ts.Node): void {
    if (checks.checkImports) {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        reportIfForbiddenImport(
          node.moduleSpecifier.text,
          node.moduleSpecifier,
        );
      } else if (
        ts.isExternalModuleReference(node) &&
        ts.isStringLiteralLike(node.expression)
      ) {
        reportIfForbiddenImport(node.expression.text, node.expression);
      } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const firstArg = node.arguments[0]!;
        const isDynamicImport =
          node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequireCall =
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'require';

        if (
          (isDynamicImport || isRequireCall) &&
          ts.isStringLiteralLike(firstArg)
        ) {
          reportIfForbiddenImport(firstArg.text, firstArg);
        }
      }
    }

    if (checks.checkElectron) {
      if (ts.isIdentifier(node) && node.text === 'isElectron') {
        reportElectronFork(node);
      } else if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'electron'
      ) {
        const receiver = node.expression;
        const isWindowOrGlobal =
          ts.isIdentifier(receiver) &&
          (receiver.text === 'window' || receiver.text === 'globalThis');
        const isProcessVersions =
          ts.isPropertyAccessExpression(receiver) &&
          receiver.name.text === 'versions' &&
          ts.isIdentifier(receiver.expression) &&
          receiver.expression.text === 'process';

        if (isWindowOrGlobal || isProcessVersions) {
          reportElectronFork(node);
        }
      }
    }

    if (checks.checkNativeDialogs && ts.isCallExpression(node)) {
      const expr = unwrapExpression(node.expression);
      if (ts.isIdentifier(expr) && BANNED_NATIVE_DIALOG_NAMES.has(expr.text)) {
        violations.push({
          rule: 'no-native-dialogs',
          file: relPath,
          line: getLineNumber(sourceFile, node),
          message: `Native browser dialog "${expr.text}()" is forbidden; use shared Radix/accessible dialogs.`,
        });
      } else if (
        ts.isPropertyAccessExpression(expr) &&
        BANNED_NATIVE_DIALOG_NAMES.has(expr.name.text)
      ) {
        const receiver = unwrapExpression(expr.expression);
        if (
          ts.isIdentifier(receiver) &&
          GLOBAL_DIALOG_RECEIVERS.has(receiver.text)
        ) {
          violations.push({
            rule: 'no-native-dialogs',
            file: relPath,
            line: getLineNumber(sourceFile, node),
            message: `Native browser dialog "${receiver.text}.${expr.name.text}()" is forbidden; use shared Radix/accessible dialogs.`,
          });
        }
      } else if (
        ts.isElementAccessExpression(expr) &&
        expr.argumentExpression &&
        ts.isStringLiteralLike(expr.argumentExpression) &&
        BANNED_NATIVE_DIALOG_NAMES.has(expr.argumentExpression.text)
      ) {
        const receiver = unwrapExpression(expr.expression);
        if (
          ts.isIdentifier(receiver) &&
          GLOBAL_DIALOG_RECEIVERS.has(receiver.text)
        ) {
          violations.push({
            rule: 'no-native-dialogs',
            file: relPath,
            line: getLineNumber(sourceFile, node),
            message: `Native browser dialog "${receiver.text}['${expr.argumentExpression.text}']()" is forbidden; use shared Radix/accessible dialogs.`,
          });
        }
      }
    }

    if (checks.checkRatioAnchors) {
      if (
        ts.isIdentifier(node) &&
        BANNED_RATIO_ANCHOR_IDENTIFIERS.has(node.text)
      ) {
        violations.push({
          rule: 'no-ratio-anchors',
          file: relPath,
          line: getLineNumber(sourceFile, node),
          message: `Forbidden ratio-based anchor identifier "${node.text}"; use canonical text-offset QuoteAnchor instead.`,
        });
      } else if (
        (ts.isPropertyAssignment(node) ||
          ts.isPropertySignature(node) ||
          ts.isPropertyDeclaration(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isMethodSignature(node)) &&
        ts.isStringLiteralLike(node.name) &&
        BANNED_RATIO_ANCHOR_IDENTIFIERS.has(node.name.text)
      ) {
        violations.push({
          rule: 'no-ratio-anchors',
          file: relPath,
          line: getLineNumber(sourceFile, node),
          message: `Forbidden ratio-based anchor property key "${node.name.text}"; use canonical text-offset QuoteAnchor instead.`,
        });
      } else if (
        ts.isElementAccessExpression(node) &&
        node.argumentExpression &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        BANNED_RATIO_ANCHOR_IDENTIFIERS.has(node.argumentExpression.text)
      ) {
        violations.push({
          rule: 'no-ratio-anchors',
          file: relPath,
          line: getLineNumber(sourceFile, node),
          message: `Forbidden ratio-based anchor property access "['${node.argumentExpression.text}']"; use canonical text-offset QuoteAnchor instead.`,
        });
      }
    }

    if (
      checks.checkUnfilteredChildEnv &&
      childProcessLocals.size > 0 &&
      ts.isCallExpression(node)
    ) {
      const callee = unwrapExpression(node.expression);
      if (ts.isIdentifier(callee) && childProcessLocals.has(callee.text)) {
        const optionsArg = getSubprocessOptionsArg(node);
        if (optionsArg === undefined) {
          violations.push({
            rule: 'no-unfiltered-child-env',
            file: relPath,
            line: getLineNumber(sourceFile, node),
            message: `Subprocess call "${callee.text}()" must pass an explicit filtered env (strip QIANDU_* via stripQianduEnv() or buildChildProcessEnv()).`,
          });
        } else if (ts.isObjectLiteralExpression(optionsArg)) {
          const envProp = optionsArg.properties.find(
            (prop) =>
              (ts.isPropertyAssignment(prop) ||
                ts.isShorthandPropertyAssignment(prop)) &&
              ((ts.isIdentifier(prop.name) && prop.name.text === 'env') ||
                (ts.isStringLiteralLike(prop.name) &&
                  prop.name.text === 'env')),
          );
          if (envProp === undefined) {
            violations.push({
              rule: 'no-unfiltered-child-env',
              file: relPath,
              line: getLineNumber(sourceFile, node),
              message: `Subprocess call "${callee.text}()" omits "env"; pass an explicit filtered env (strip QIANDU_* via stripQianduEnv() or buildChildProcessEnv()).`,
            });
          } else if (
            ts.isPropertyAssignment(envProp) &&
            (isProcessEnvExpression(envProp.initializer) ||
              isUnfilteredEnvSpread(envProp.initializer))
          ) {
            violations.push({
              rule: 'no-unfiltered-child-env',
              file: relPath,
              line: getLineNumber(sourceFile, node),
              message: `Subprocess call "${callee.text}()" passes unfiltered process.env; strip QIANDU_* secrets first.`,
            });
          }
        }
      }
    }

    if (
      checks.checkNewFetchDoubles &&
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      isGlobalFetchTarget(node.left)
    ) {
      violations.push({
        rule: 'no-new-fetch-double-tests',
        file: relPath,
        line: getLineNumber(sourceFile, node),
        message:
          'New web tests must not override window/globalThis/self.fetch; drive a loopback createQianduServer instead.',
      });
    }

    if (checks.checkScatteredQianduEnv) {
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text.startsWith('QIANDU_') &&
        isProcessEnvExpression(node.expression)
      ) {
        violations.push({
          rule: 'no-scattered-qiandu-env',
          file: relPath,
          line: getLineNumber(sourceFile, node),
          message: `Direct read "process.env.${node.name.text}" is forbidden outside the config/entry boundary; normalize via apps/server/src/config.ts.`,
        });
      } else if (
        ts.isElementAccessExpression(node) &&
        node.argumentExpression &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text.startsWith('QIANDU_') &&
        isProcessEnvExpression(node.expression)
      ) {
        violations.push({
          rule: 'no-scattered-qiandu-env',
          file: relPath,
          line: getLineNumber(sourceFile, node),
          message: `Direct read "process.env['${node.argumentExpression.text}']" is forbidden outside the config/entry boundary; normalize via apps/server/src/config.ts.`,
        });
      }
    }

    if (checks.checkNewInlineJsxFixtures) {
      if (
        (ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node)) &&
        getPropertyNameText(node.name) === 'resolveId'
      ) {
        const inspectResolveId = (inner: ts.Node): boolean => {
          if (
            ts.isStringLiteralLike(inner) &&
            VIRTUAL_FIXTURE_ID_PATTERN.test(inner.text)
          ) {
            violations.push({
              rule: 'no-new-inline-jsx-test-fixtures',
              file: relPath,
              line: getLineNumber(sourceFile, inner),
              message: `Inline virtual fixture loader "${inner.text}" is forbidden in new web tests; put fixtures in typed .tsx modules under apps/web/test/ checked by apps/web/tsconfig.test.json.`,
            });
            return true;
          }
          return ts.forEachChild(inner, inspectResolveId) ?? false;
        };
        inspectResolveId(node);
      } else if (ts.isNoSubstitutionTemplateLiteral(node)) {
        if (
          INLINE_MODULE_SCRIPT_PATTERN.test(node.text) ||
          hasInlineReactFixtureCode(node.text)
        ) {
          violations.push({
            rule: 'no-new-inline-jsx-test-fixtures',
            file: relPath,
            line: getLineNumber(sourceFile, node),
            message:
              'Inline JSX or <script type="module"> fixture string is forbidden in new web tests; put fixtures in typed .tsx modules under apps/web/test/ checked by apps/web/tsconfig.test.json.',
          });
        }
      } else if (ts.isTemplateExpression(node)) {
        const staticText = templateStaticText(node);
        const openMatch = INLINE_MODULE_SCRIPT_OPEN_PATTERN.exec(staticText);
        const hasInlineModuleScript =
          openMatch !== null &&
          /<\/script>/i.test(
            staticText.slice(openMatch.index + openMatch[0].length),
          );
        if (hasInlineModuleScript || hasInlineReactFixtureCode(staticText)) {
          violations.push({
            rule: 'no-new-inline-jsx-test-fixtures',
            file: relPath,
            line: getLineNumber(sourceFile, node),
            message:
              'Inline JSX or <script type="module"> fixture string is forbidden in new web tests; put fixtures in typed .tsx modules under apps/web/test/ checked by apps/web/tsconfig.test.json.',
          });
        }
      }
    }

    if (checks.hardcodedAppVersion !== null && vAppVersionPattern !== null) {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node)
      ) {
        if (
          node.text === checks.hardcodedAppVersion ||
          vAppVersionPattern.test(node.text)
        ) {
          violations.push({
            rule: 'no-hardcoded-app-version-in-tests',
            file: relPath,
            line: getLineNumber(sourceFile, node),
            message: `Hardcoded app version "${checks.hardcodedAppVersion}" in test literal; read version dynamically from package.json instead.`,
          });
        }
      } else if (
        (ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)) &&
        vAppVersionPattern.test(node.text)
      ) {
        violations.push({
          rule: 'no-hardcoded-app-version-in-tests',
          file: relPath,
          line: getLineNumber(sourceFile, node),
          message: `Hardcoded app version "v${checks.hardcodedAppVersion}" in test template literal; read version dynamically from package.json instead.`,
        });
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
}

const UNUSED_EXPORT_ROOT_DIRS = ['apps', 'packages', 'scripts'] as const;
const UNUSED_EXPORT_ENTRYPOINTS = new Set([
  'apps/server/src/main.ts',
  'apps/web/src/main.tsx',
  'apps/desktop/src/main.ts',
]);
const UNUSED_EXPORT_CONTRACT_DOCS = [
  'docs/p0-api-contract.md',
  'docs/api-endpoints.md',
] as const;
const UNUSED_EXPORT_SKIPPED_DIRS = new Set([
  ...ANYWHERE_SKIPPED_DIRS,
  '.git',
  '.scratch',
]);
const UNUSED_EXPORT_WIRE_NAME_PATTERN =
  /\b[A-Z][A-Za-z]+(?:Request|Response|Record|Verdict|Payload|Settings|Event|Summary)\b/g;
const UNUSED_EXPORT_IDENTIFIER_PATTERN = /[A-Za-z_$][A-Za-z0-9_$]*/g;

interface UnusedExportOrigin {
  readonly key: string;
  readonly file: string;
  readonly exportedName: string;
  readonly line: number;
}

interface UnusedExportModule {
  readonly relPath: string;
  readonly sourceFile: ts.SourceFile;
  readonly localDecls: Set<string>;
  readonly localImports: Map<
    string,
    { readonly specifier: string; readonly imported: string }
  >;
  readonly imports: readonly {
    readonly specifier: string;
    readonly names: readonly {
      readonly imported: string;
      readonly local: string;
    }[];
  }[];
  readonly namespaceImports: readonly {
    readonly specifier: string;
    readonly localName: string;
  }[];
  readonly ownExports: Map<string, UnusedExportOrigin>;
  readonly localReexports: readonly {
    readonly exported: string;
    readonly specifier: string;
    readonly imported: string;
  }[];
  readonly namedReexports: readonly {
    readonly exported: string;
    readonly specifier: string;
    readonly imported: string;
  }[];
  readonly starReexports: readonly {
    readonly specifier: string;
    readonly namespaceName?: string;
  }[];
  readonly explicitExportNames: Set<string>;
}

type UnusedExportOriginMap = Map<string, UnusedExportOrigin>;

function isUnusedExportScannedFile(relPath: string): boolean {
  if (
    relPath.endsWith('.test.ts') ||
    relPath.endsWith('.test.tsx') ||
    relPath.endsWith('.d.ts')
  ) {
    return false;
  }
  return (
    /^apps\/server\/src\/.*\.ts$/.test(relPath) ||
    /^apps\/web\/src\/.*\.(?:ts|tsx)$/.test(relPath) ||
    /^apps\/desktop\/src\/.*\.ts$/.test(relPath) ||
    /^packages\/shared\/src\/.*\.ts$/.test(relPath) ||
    /^scripts\/lib\/.*\.ts$/.test(relPath)
  );
}

function walkUnusedExportCodeFiles(absDir: string, out: string[]): void {
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (UNUSED_EXPORT_SKIPPED_DIRS.has(entry.name)) continue;
      walkUnusedExportCodeFiles(join(absDir, entry.name), out);
      continue;
    }
    if (!entry.isFile() || entry.name.endsWith('.d.ts')) continue;
    const ext = extname(entry.name).toLowerCase();
    if (CODE_EXTENSIONS.has(ext)) out.push(join(absDir, entry.name));
  }
}

function listUnusedExportCodeFiles(
  rootDir: string,
): { readonly relPath: string; readonly absPath: string }[] {
  const absFiles: string[] = [];
  for (const dir of UNUSED_EXPORT_ROOT_DIRS) {
    const absDir = join(rootDir, dir);
    if (existsSync(absDir) && statSync(absDir).isDirectory()) {
      walkUnusedExportCodeFiles(absDir, absFiles);
    }
  }
  if (existsSync(rootDir) && statSync(rootDir).isDirectory()) {
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.endsWith('.d.ts')) continue;
      const ext = extname(entry.name).toLowerCase();
      if (CODE_EXTENSIONS.has(ext)) absFiles.push(join(rootDir, entry.name));
    }
  }
  const byRelPath = new Map<string, string>();
  for (const absPath of absFiles) {
    byRelPath.set(toPosixPath(relative(rootDir, absPath)), absPath);
  }
  return [...byRelPath.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([relPath, absPath]) => ({ relPath, absPath }));
}

function hasExportModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    )
  );
}

function hasDefaultModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword,
    )
  );
}

function forEachBindingIdentifier(
  name: ts.BindingName,
  callback: (identifier: ts.Identifier) => void,
): void {
  if (ts.isIdentifier(name)) {
    callback(name);
    return;
  }
  for (const element of name.elements) {
    if (ts.isOmittedExpression(element)) continue;
    forEachBindingIdentifier(element.name, callback);
  }
}

function createUnusedExportModule(
  relPath: string,
  content: string,
): UnusedExportModule {
  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.ESNext,
    true,
    scriptKindForExt(extname(relPath).toLowerCase()),
  );
  const localDecls = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        forEachBindingIdentifier(declaration.name, (identifier) => {
          localDecls.add(identifier.text);
        });
      }
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isModuleDeclaration(statement)) &&
      statement.name &&
      ts.isIdentifier(statement.name)
    ) {
      localDecls.add(statement.name.text);
    }
  }

  const localImports = new Map<
    string,
    { readonly specifier: string; readonly imported: string }
  >();
  const imports: {
    readonly specifier: string;
    readonly names: readonly {
      readonly imported: string;
      readonly local: string;
    }[];
  }[] = [];
  const namespaceImports: {
    readonly specifier: string;
    readonly localName: string;
  }[] = [];
  const ownExports = new Map<string, UnusedExportOrigin>();
  const localReexports: {
    readonly exported: string;
    readonly specifier: string;
    readonly imported: string;
  }[] = [];
  const namedReexports: {
    readonly exported: string;
    readonly specifier: string;
    readonly imported: string;
  }[] = [];
  const starReexports: {
    readonly specifier: string;
    readonly namespaceName?: string;
  }[] = [];
  const explicitExportNames = new Set<string>();

  for (const statement of sourceFile.statements) {
    if (
      ts.isVariableStatement(statement) &&
      hasExportModifier(statement) &&
      !hasDefaultModifier(statement)
    ) {
      for (const declaration of statement.declarationList.declarations) {
        forEachBindingIdentifier(declaration.name, (identifier) => {
          const name = identifier.text;
          if (!ownExports.has(name)) {
            ownExports.set(name, {
              key: `${relPath}::${name}`,
              file: relPath,
              exportedName: name,
              line: getLineNumber(sourceFile, identifier),
            });
          }
          explicitExportNames.add(name);
        });
      }
      continue;
    }
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isModuleDeclaration(statement)) &&
      hasExportModifier(statement) &&
      !hasDefaultModifier(statement) &&
      statement.name &&
      ts.isIdentifier(statement.name)
    ) {
      const name = statement.name.text;
      if (!ownExports.has(name)) {
        ownExports.set(name, {
          key: `${relPath}::${name}`,
          file: relPath,
          exportedName: name,
          line: getLineNumber(sourceFile, statement),
        });
      }
      explicitExportNames.add(name);
      continue;
    }
    if (ts.isImportDeclaration(statement)) {
      if (!ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
      const specifier = statement.moduleSpecifier.text;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings) continue;
      if (ts.isNamespaceImport(bindings)) {
        namespaceImports.push({ specifier, localName: bindings.name.text });
      } else if (ts.isNamedImports(bindings)) {
        const names: { readonly imported: string; readonly local: string }[] =
          [];
        for (const element of bindings.elements) {
          const imported = element.propertyName
            ? element.propertyName.text
            : element.name.text;
          const local = element.name.text;
          names.push({ imported, local });
          localImports.set(local, { specifier, imported });
        }
        if (names.length > 0) imports.push({ specifier, names });
      }
      continue;
    }
    if (!ts.isExportDeclaration(statement)) continue;
    if (
      statement.moduleSpecifier &&
      ts.isStringLiteralLike(statement.moduleSpecifier)
    ) {
      const specifier = statement.moduleSpecifier.text;
      if (!statement.exportClause) {
        starReexports.push({ specifier });
      } else if (ts.isNamespaceExport(statement.exportClause)) {
        const namespaceName = statement.exportClause.name.text;
        starReexports.push({ specifier, namespaceName });
        explicitExportNames.add(namespaceName);
      } else if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          const exported = element.name.text;
          const imported = element.propertyName
            ? element.propertyName.text
            : element.name.text;
          namedReexports.push({ exported, specifier, imported });
          explicitExportNames.add(exported);
        }
      }
      continue;
    }
    if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        const exported = element.name.text;
        const local = element.propertyName
          ? element.propertyName.text
          : element.name.text;
        if (localDecls.has(local)) {
          if (!ownExports.has(exported)) {
            ownExports.set(exported, {
              key: `${relPath}::${exported}`,
              file: relPath,
              exportedName: exported,
              line: getLineNumber(sourceFile, element),
            });
          }
          explicitExportNames.add(exported);
          continue;
        }
        const imported = localImports.get(local);
        if (imported) {
          localReexports.push({
            exported,
            specifier: imported.specifier,
            imported: imported.imported,
          });
          explicitExportNames.add(exported);
        }
      }
    }
  }

  return {
    relPath,
    sourceFile,
    localDecls,
    localImports,
    imports,
    namespaceImports,
    ownExports,
    localReexports,
    namedReexports,
    starReexports,
    explicitExportNames,
  };
}

function resolveUnusedExportSpecifier(
  rootDir: string,
  knownPaths: ReadonlySet<string>,
  fromRelPath: string,
  specifier: string,
): string | null {
  if (specifier === '@qiandu/shared') {
    return knownPaths.has('packages/shared/src/index.ts')
      ? 'packages/shared/src/index.ts'
      : null;
  }
  if (specifier === '@qiandu/server') {
    return knownPaths.has('apps/server/src/index.ts')
      ? 'apps/server/src/index.ts'
      : null;
  }
  if (!specifier.startsWith('.')) return null;
  const fromAbsPath = join(rootDir, fromRelPath);
  const baseAbsPath = resolve(dirname(fromAbsPath), specifier);
  const baseRelPath = toPosixPath(relative(rootDir, baseAbsPath));
  if (knownPaths.has(baseRelPath)) return baseRelPath;
  for (const suffix of [
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '/index.ts',
    '/index.tsx',
    '/index.js',
    '/index.jsx',
  ]) {
    const candidate = baseRelPath + suffix;
    if (knownPaths.has(candidate)) return candidate;
  }
  return null;
}

function collectUnusedExportContractTokens(
  rootDir: string,
  codeFiles: readonly { readonly relPath: string; readonly absPath: string }[],
): Set<string> {
  const tokens = new Set<string>();
  for (const docRelPath of UNUSED_EXPORT_CONTRACT_DOCS) {
    const docPath = join(rootDir, docRelPath);
    if (!existsSync(docPath)) continue;
    const content = readFileSync(docPath, 'utf8');
    for (const match of content.matchAll(/`([^`\n]+)`/g)) {
      const snippet = match[1] ?? '';
      for (const identifier of snippet.match(
        UNUSED_EXPORT_IDENTIFIER_PATTERN,
      ) ?? []) {
        tokens.add(identifier);
      }
    }
    for (const match of content.matchAll(UNUSED_EXPORT_WIRE_NAME_PATTERN)) {
      tokens.add(match[0]);
    }
  }
  for (const { relPath, absPath } of codeFiles) {
    if (!relPath.startsWith('apps/server/test/')) continue;
    const sourceFile = ts.createSourceFile(
      relPath,
      readFileSync(absPath, 'utf8'),
      ts.ScriptTarget.ESNext,
      true,
      scriptKindForExt(extname(relPath).toLowerCase()),
    );
    const visit = (node: ts.Node): void => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        for (const identifier of node.text.match(
          UNUSED_EXPORT_IDENTIFIER_PATTERN,
        ) ?? []) {
          if (/^[A-Z]/.test(identifier)) tokens.add(identifier);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return tokens;
}

function checkUnusedExports(
  rootDir: string,
  violations: GateViolation[],
): void {
  const codeFiles = listUnusedExportCodeFiles(rootDir);
  const knownPaths = new Set(codeFiles.map((file) => file.relPath));
  const modules = new Map<string, UnusedExportModule>();
  for (const { relPath, absPath } of codeFiles) {
    modules.set(
      relPath,
      createUnusedExportModule(relPath, readFileSync(absPath, 'utf8')),
    );
  }

  const resolved = new Map<string, Map<string, UnusedExportOriginMap>>();
  for (const [relPath, moduleInfo] of modules) {
    const exportMap = new Map<string, UnusedExportOriginMap>();
    for (const [name, origin] of moduleInfo.ownExports) {
      exportMap.set(name, new Map([[origin.key, origin]]));
    }
    resolved.set(relPath, exportMap);
  }

  const mergeOrigins = (
    destination: UnusedExportOriginMap,
    source: UnusedExportOriginMap,
  ): boolean => {
    let changed = false;
    for (const [key, origin] of source) {
      if (!destination.has(key)) {
        destination.set(key, origin);
        changed = true;
      }
    }
    return changed;
  };

  let changed = true;
  let iteration = 0;
  const maxIterations = modules.size * 4 + 16;
  while (changed && iteration < maxIterations) {
    changed = false;
    iteration += 1;
    for (const [relPath, moduleInfo] of modules) {
      const exportMap = resolved.get(relPath);
      if (!exportMap) continue;
      const getExport = (name: string): UnusedExportOriginMap => {
        let origins = exportMap.get(name);
        if (!origins) {
          origins = new Map();
          exportMap.set(name, origins);
        }
        return origins;
      };
      for (const reexport of moduleInfo.localReexports) {
        const targetRelPath = resolveUnusedExportSpecifier(
          rootDir,
          knownPaths,
          relPath,
          reexport.specifier,
        );
        const origins = targetRelPath
          ? resolved.get(targetRelPath)?.get(reexport.imported)
          : undefined;
        if (
          origins &&
          origins.size > 0 &&
          mergeOrigins(getExport(reexport.exported), origins)
        ) {
          changed = true;
        }
      }
      for (const reexport of moduleInfo.namedReexports) {
        const targetRelPath = resolveUnusedExportSpecifier(
          rootDir,
          knownPaths,
          relPath,
          reexport.specifier,
        );
        const origins = targetRelPath
          ? resolved.get(targetRelPath)?.get(reexport.imported)
          : undefined;
        if (
          origins &&
          origins.size > 0 &&
          mergeOrigins(getExport(reexport.exported), origins)
        ) {
          changed = true;
        }
      }
      for (const star of moduleInfo.starReexports) {
        const targetRelPath = resolveUnusedExportSpecifier(
          rootDir,
          knownPaths,
          relPath,
          star.specifier,
        );
        if (!targetRelPath) continue;
        const targetExports = resolved.get(targetRelPath);
        if (!targetExports) continue;
        if (star.namespaceName) {
          const allOrigins = new Map<string, UnusedExportOrigin>();
          for (const origins of targetExports.values()) {
            for (const [key, origin] of origins) allOrigins.set(key, origin);
          }
          if (
            allOrigins.size > 0 &&
            mergeOrigins(getExport(star.namespaceName), allOrigins)
          ) {
            changed = true;
          }
          continue;
        }
        for (const [name, origins] of targetExports) {
          if (name === 'default') continue;
          if (moduleInfo.explicitExportNames.has(name)) continue;
          if (origins.size > 0 && mergeOrigins(getExport(name), origins)) {
            changed = true;
          }
        }
      }
    }
  }

  const referencedOriginKeys = new Set<string>();
  const markOrigins = (
    origins: UnusedExportOriginMap | undefined,
    consumerRelPath: string,
  ): void => {
    if (!origins) return;
    for (const origin of origins.values()) {
      if (origin.file === consumerRelPath) continue;
      referencedOriginKeys.add(origin.key);
    }
  };

  for (const [relPath, moduleInfo] of modules) {
    const markNamed = (targetRelPath: string, name: string): void => {
      markOrigins(resolved.get(targetRelPath)?.get(name), relPath);
    };
    const markAll = (targetRelPath: string): void => {
      for (const origins of resolved.get(targetRelPath)?.values() ?? []) {
        markOrigins(origins, relPath);
      }
    };

    for (const namedImport of moduleInfo.imports) {
      const targetRelPath = resolveUnusedExportSpecifier(
        rootDir,
        knownPaths,
        relPath,
        namedImport.specifier,
      );
      if (!targetRelPath) continue;
      for (const imported of namedImport.names) {
        if (imported.imported === 'default') continue;
        markNamed(targetRelPath, imported.imported);
      }
    }
    for (const namespaceImport of moduleInfo.namespaceImports) {
      const targetRelPath = resolveUnusedExportSpecifier(
        rootDir,
        knownPaths,
        relPath,
        namespaceImport.specifier,
      );
      if (!targetRelPath) continue;
      const visitNamespace = (node: ts.Node): void => {
        if (
          ts.isPropertyAccessExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === namespaceImport.localName
        ) {
          markNamed(targetRelPath, node.name.text);
        } else if (
          ts.isElementAccessExpression(node) &&
          node.argumentExpression &&
          ts.isStringLiteralLike(node.argumentExpression) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === namespaceImport.localName
        ) {
          markNamed(targetRelPath, node.argumentExpression.text);
        }
        ts.forEachChild(node, visitNamespace);
      };
      visitNamespace(moduleInfo.sourceFile);
    }

    const visitReferences = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.arguments.length > 0) {
        const firstArgument = node.arguments[0]!;
        const isDynamicImport =
          node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequireCall =
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'require';
        if (
          (isDynamicImport || isRequireCall) &&
          ts.isStringLiteralLike(firstArgument)
        ) {
          const targetRelPath = resolveUnusedExportSpecifier(
            rootDir,
            knownPaths,
            relPath,
            firstArgument.text,
          );
          if (targetRelPath) markAll(targetRelPath);
        }
      }
      if (ts.isImportTypeNode(node)) {
        const argument = node.argument;
        if (
          ts.isLiteralTypeNode(argument) &&
          ts.isStringLiteralLike(argument.literal)
        ) {
          const targetRelPath = resolveUnusedExportSpecifier(
            rootDir,
            knownPaths,
            relPath,
            argument.literal.text,
          );
          if (targetRelPath) {
            if (node.qualifier && ts.isIdentifier(node.qualifier)) {
              markNamed(targetRelPath, node.qualifier.text);
            } else {
              markAll(targetRelPath);
            }
          }
        }
      }
      ts.forEachChild(node, visitReferences);
    };
    visitReferences(moduleInfo.sourceFile);
  }

  const contractTokens = collectUnusedExportContractTokens(rootDir, codeFiles);
  const dead: UnusedExportOrigin[] = [];
  for (const [relPath, moduleInfo] of modules) {
    if (!isUnusedExportScannedFile(relPath)) continue;
    if (UNUSED_EXPORT_ENTRYPOINTS.has(relPath)) continue;
    for (const origin of moduleInfo.ownExports.values()) {
      if (referencedOriginKeys.has(origin.key)) continue;
      if (contractTokens.has(origin.exportedName)) continue;
      dead.push(origin);
    }
  }
  dead.sort(
    (left, right) =>
      (left.file < right.file ? -1 : left.file > right.file ? 1 : 0) ||
      left.line - right.line ||
      (left.exportedName < right.exportedName
        ? -1
        : left.exportedName > right.exportedName
          ? 1
          : 0),
  );
  for (const origin of dead) {
    violations.push({
      rule: 'no-unused-exports',
      file: origin.file,
      line: origin.line,
      message: `Unused export "${origin.exportedName}" has zero references from other files; remove it or wire it to a caller.`,
    });
  }
}

const PS51_UTF8_BOM_PATTERN =
  /\b(?:Set-Content|Out-File)\b[^\r\n]*-Encoding\s+UTF8\b/i;

const FORBIDDEN_READER_TERMS = [
  '论证簇',
  '簇',
  '知识对象',
  'FSRS',
  '检查点',
  '能力表',
] as const;

const FORBIDDEN_BOOK_NOT_AUTHORIZED_PATTERN = /(?<!\.)book_not_authorized/;

const E2E_SCRIPT_PATTERN =
  /^scripts\/(?:e2e-[^/]+\.ts|lib\/[^/]*smoke[^/]*\.ts)$/;
const BARE_E2E_SLEEP_PATTERN = /\bsetTimeout\s*\([\s\S]{0,160}?,\s*\d+\b/g;
const E2E_SLEEP_OK_MARKER = '// e2e-sleep-ok:';
const E2E_SLEEP_OK_PATTERN = /\/\/\s*e2e-sleep-ok:\s*\S+/;

// Frozen legacy budgets for existing E2E scripts predating no-uncommented-e2e-sleep.
// New E2E files have a budget of 0; lower counts here as legacy sleeps are removed.
const LEGACY_E2E_SLEEP_BUDGET: ReadonlyMap<string, number> = new Map([
  ['scripts/e2e-dialogue-regressions.ts', 12],
  ['scripts/e2e-p0-smoke.ts', 6],
  ['scripts/e2e-p1-smoke.ts', 9],
]);

function hasE2eSleepMarker(lines: readonly string[], index: number): boolean {
  if (E2E_SLEEP_OK_PATTERN.test(lines[index] ?? '')) {
    return true;
  }
  for (let prev = index - 1; prev >= 0; prev -= 1) {
    const text = lines[prev] ?? '';
    if (text.trim().length === 0) {
      continue;
    }
    return E2E_SLEEP_OK_PATTERN.test(text);
  }
  return false;
}

function lineIndexAtOffset(content: string, offset: number): number {
  let lineIndex = 0;
  for (let i = 0; i < offset; i += 1) {
    if (content.charCodeAt(i) === 10) {
      lineIndex += 1;
    }
  }
  return lineIndex;
}

function startsInsideLineComment(content: string, offset: number): boolean {
  const lineStart = content.lastIndexOf('\n', offset - 1) + 1;
  const prefix = content.slice(lineStart, offset);
  return /(?:^|[^:])\/\//.test(prefix);
}

function checkVersionSync(rootDir: string, violations: GateViolation[]): void {
  const entries = readWorkspaceVersions(rootDir);
  if (entries.length < 2) {
    return;
  }
  const baseline = entries[0]!;
  for (const entry of entries.slice(1)) {
    if (entry.version !== baseline.version) {
      violations.push({
        rule: 'version-sync',
        file: entry.file,
        message: `Version "${entry.version}" does not match ${baseline.file} ("${baseline.version}"). Run "pnpm version:bump ${baseline.version}" to keep workspace versions synchronized.`,
      });
    }
  }
}

export function runArchitectureGate(
  rootDir: string,
  options?: GateOptions,
): GateResult {
  const violations: GateViolation[] = [];
  const forbiddenTokenHashes = new Set([
    ...DEFAULT_FORBIDDEN_TOKEN_HASHES,
    ...(options?.extraForbiddenTokenHashes ?? []),
  ]);

  checkOssBaseline(rootDir, violations);
  checkVersionSync(rootDir, violations);
  checkUnusedExports(rootDir, violations);

  const rootAppVersion = readRootPackageVersion(rootDir);
  const files = walkRepoFiles(rootDir);

  for (const absPath of files) {
    const relPath = toPosixPath(relative(rootDir, absPath));
    const content = readFileSync(absPath, 'utf8');
    const lines = content.split(/\r?\n/);

    lines.forEach((line, index) => {
      const lineNo = index + 1;

      if (lineContainsForbiddenToken(line, forbiddenTokenHashes)) {
        violations.push({
          rule: 'no-legacy-codename',
          file: relPath,
          line: lineNo,
          message: 'Legacy codename found; use unified "qiandu" naming.',
        });
      }

      for (const pattern of PRIVACY_PATTERNS) {
        if (pattern.regex.test(line)) {
          violations.push({
            rule: 'no-private-paths-or-hosts',
            file: relPath,
            line: lineNo,
            message: `Potential private path or intranet address detected (${pattern.label}).`,
          });
        }
      }
    });

    const ext = extname(relPath).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext)) {
      continue;
    }

    if (ext === '.tsx' && relPath.startsWith('apps/web/src/')) {
      const lineCount = countPhysicalLines(content);
      if (lineCount >= MAX_TSX_COMPONENT_LINES) {
        violations.push({
          rule: 'tsx-component-size',
          file: relPath,
          line: lineCount,
          message: `TSX component has ${lineCount} lines (must stay < ${MAX_TSX_COMPONENT_LINES} lines).`,
        });
      }
    }

    const isTestFile =
      relPath.endsWith('.test.ts') ||
      relPath.endsWith('.test.tsx') ||
      /\/test\//.test(relPath);
    const isDeclFile = relPath.endsWith('.d.ts');

    if (
      !isTestFile &&
      !isDeclFile &&
      (ext === '.ts' || ext === '.tsx') &&
      relPath.startsWith('apps/web/src/')
    ) {
      lines.forEach((line, index) => {
        let lineForTerms = line;
        for (const term of FORBIDDEN_READER_TERMS) {
          if (lineForTerms.includes(term)) {
            violations.push({
              rule: 'no-forbidden-reader-terms',
              file: relPath,
              line: index + 1,
              message: `Forbidden internal term "${term}" in reader-facing web source; check GLOSSARY.md for reader terminology.`,
            });
            if (term === '论证簇') {
              lineForTerms = lineForTerms.replaceAll('论证簇', '');
            }
          }
        }
        if (
          ext === '.tsx' &&
          FORBIDDEN_BOOK_NOT_AUTHORIZED_PATTERN.test(line)
        ) {
          violations.push({
            rule: 'no-forbidden-reader-terms',
            file: relPath,
            line: index + 1,
            message:
              'Raw error code "book_not_authorized" must not appear in reader-facing TSX; map it to localized copy.',
          });
        }
      });
    }

    if (!isTestFile && !isDeclFile && E2E_SCRIPT_PATTERN.test(relPath)) {
      const uncommentedLines: number[] = [];
      for (const match of content.matchAll(BARE_E2E_SLEEP_PATTERN)) {
        const offset = match.index ?? 0;
        if (startsInsideLineComment(content, offset)) {
          continue;
        }
        const lineIndex = lineIndexAtOffset(content, offset);
        if (!hasE2eSleepMarker(lines, lineIndex)) {
          uncommentedLines.push(lineIndex + 1);
        }
      }
      const budget = LEGACY_E2E_SLEEP_BUDGET.get(relPath) ?? 0;
      if (uncommentedLines.length > budget) {
        violations.push({
          rule: 'no-uncommented-e2e-sleep',
          file: relPath,
          line: uncommentedLines[budget] ?? uncommentedLines[0],
          message: `Found ${uncommentedLines.length} uncommented bare setTimeout(..., N) call(s) (budget: ${budget}). Use waitFor / clickEnabledButtonByText, or annotate unavoidable intervals with "${E2E_SLEEP_OK_MARKER} <reason>".`,
        });
      }
    }

    if (
      !isTestFile &&
      !isDeclFile &&
      relPath !== 'scripts/lib/architecture-gate.ts' &&
      (relPath.startsWith('apps/desktop/src/') ||
        relPath.startsWith('scripts/'))
    ) {
      lines.forEach((line, index) => {
        if (PS51_UTF8_BOM_PATTERN.test(line)) {
          violations.push({
            rule: 'no-ps51-utf8-bom',
            file: relPath,
            line: index + 1,
            message:
              'Avoid PowerShell 5.1 Set-Content/Out-File -Encoding UTF8 (emits a UTF-8 BOM that breaks Node JSON.parse); use [System.IO.File]::WriteAllText(..., [System.Text.UTF8Encoding]::new($false)) instead.',
          });
        }
      });
    }
    const checkImports =
      relPath.startsWith('apps/web/src/') ||
      relPath.startsWith('packages/shared/src/');
    const checkElectron =
      checkImports || relPath.startsWith('apps/server/src/');
    const checkNativeDialogs = relPath.startsWith('apps/web/src/');
    const checkRatioAnchors =
      relPath.startsWith('apps/') || relPath.startsWith('packages/');
    const checkUnfilteredChildEnv =
      !isTestFile &&
      !isDeclFile &&
      (relPath.startsWith('apps/') || relPath.startsWith('scripts/')) &&
      !UNFILTERED_CHILD_ENV_ALLOWLIST.has(relPath);
    const checkNewFetchDoubles =
      !isDeclFile &&
      relPath.startsWith('apps/web/test/') &&
      !LEGACY_FETCH_DOUBLE_TEST_ALLOWLIST.has(relPath);
    const checkScatteredQianduEnv =
      !isTestFile &&
      !isDeclFile &&
      relPath.startsWith('apps/server/src/') &&
      !QIANDU_ENV_BOUNDARY_ALLOWLIST.has(relPath);
    const checkNewInlineJsxFixtures =
      !isDeclFile &&
      relPath.startsWith('apps/web/test/') &&
      relPath.endsWith('.test.ts') &&
      !LEGACY_INLINE_JSX_FIXTURE_ALLOWLIST.has(relPath);
    const hardcodedAppVersion =
      !isDeclFile && APP_TEST_FILE_PATTERN.test(relPath)
        ? rootAppVersion
        : null;

    if (
      checkImports ||
      checkElectron ||
      checkNativeDialogs ||
      checkRatioAnchors ||
      checkUnfilteredChildEnv ||
      checkNewFetchDoubles ||
      checkScatteredQianduEnv ||
      checkNewInlineJsxFixtures ||
      hardcodedAppVersion !== null
    ) {
      inspectSourceAst(
        relPath,
        content,
        {
          checkImports,
          checkElectron,
          checkNativeDialogs,
          checkRatioAnchors,
          checkUnfilteredChildEnv,
          checkNewFetchDoubles,
          checkScatteredQianduEnv,
          checkNewInlineJsxFixtures,
          hardcodedAppVersion,
        },
        violations,
      );
    }
  }

  return {
    ok: violations.length === 0,
    scannedFiles: files.length,
    violations,
  };
}
