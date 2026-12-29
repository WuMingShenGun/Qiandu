import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACP_API_ROUTES,
  ACP_DRIVERS,
  API_ERROR_CODES,
  API_ROUTES,
  AUTH_PAIRING_API_ROUTES,
  SYSTEM_TLS_API_ROUTES,
  CAPABILITY_REASON_CODES,
  COGNITIVE_API_ROUTES,
  COGNITIVE_CHECKPOINT_API_ROUTES,
  COGNITIVE_POST_API_ROUTES,
  COGNITIVE_PREP_API_ROUTES,
  COGNITIVE_SESSION_API_ROUTES,
  GRAPH_API_ROUTES,
  SYNTHESIS_API_ROUTES,
  CHAT_API_ROUTES,
  COMPANION_API_ROUTES,
  buildSelectionQueryRoute,
  buildForkFreeChatRoute,
  DEFAULT_CAPABILITY_LIMITS,
  ERROR_CATEGORIES,
  LIBRARY_API_ROUTES,
  MODEL_API_ROUTES,
  MAX_VISIBLE_PAGE_RANGES,
  type VisiblePageRange,
  NOTE_API_ROUTES,
  OFFLINE_API_ROUTES,
  BACKUP_API_ROUTES,
  EXPORT_API_ROUTES,
  PRIVACY_SETTINGS_API_ROUTES,
  RETRIEVAL_API_ROUTES,
  buildWebSearchProviderRoute,
  buildWebSearchTestRoute,
  REFLECTIVE_PREP_API_ROUTES,
  REVIEW_API_ROUTES,
  QUIZ_API_ROUTES,
  STRUCTURE_ANCHOR_INVALID,
  buildBookStructureRoute,
  buildInferSubGenreRoute,
  buildEntryCardRoute,
  buildDismissEntryCardRoute,
  OCR_API_ROUTES,
  buildAcpAccountActivateRoute,
  buildAcpAccountLoginCompleteRoute,
  buildAcpAccountLoginStartRoute,
  buildAcpAccountLoginVerifyExistingRoute,
  buildAcpAccountLogoutRoute,
  buildAcpAccountRoute,
  buildAcpAccountsRoute,
  buildAcpAccountTestRoute,
  buildAcpAccountUsageRoute,
  buildAcpLoginCompleteRoute,
  buildAcpLoginStartRoute,
  buildAcpLoginVerifyExistingRoute,
  buildAcpLogoutRoute,
  buildAcpProviderRoute,
  buildAcpRefreshModelsRoute,
  buildAcpTestRoute,
  buildAcpUsageRoute,
  buildBookChaptersReclassifyRoute,
  buildBookChaptersMergeRoute,
  buildBookChaptersRedetectRoute,
  buildBookChaptersRoute,
  buildBookCropMarginsRecomputeRoute,
  buildBookPrepRoute,
  buildBookPrepRerunRoute,
  buildChapterPrepRerunRoute,
  buildBookQaLanguageRoute,
  buildBookLearningRecordsRoute,
  buildReadingProgressRoute,
  buildLearningSessionsRoute,
  buildActiveSessionRoute,
  buildLearningSessionRoute,
  buildPreReadingRoute,
  buildChapterCheckpointsRoute,
  buildCheckpointDraftRoute,
  buildCheckpointHintRoute,
  buildCheckpointRescueRoute,
  buildCheckpointSubmitRoute,
  buildCheckpointPreviewAdjustRoute,
  buildCheckpointConfirmRoute,
  buildPostReadingRoute,
  buildPostReadingModeRoute,
  buildFreeRecallSubmitRoute,
  buildFreeRecallPreviewAdjustRoute,
  buildFreeRecallConfirmRoute,
  buildPostReadingStepRoute,
  type CapabilitiesResponse,
  type CapabilityReasonCode,
  type UploadBookResponse,
  type BookChaptersResponse,
  type TriggerBookPrepResponse,
  type JobResponse,
  type UpdatePrivacyReadingSettingsRequest,
  type UpdateEmbeddingSettingsRequest,
  type CreateWebSearchRequest,
  type WebSearchProviderRecord,
  type ReflectiveDialogueRequest,
  type ReflectiveDialogueResponse,
  type SaveInsightRequest,
  type SaveInsightResponse,
  type CreateChatThreadRequest,
  type ChatThreadRecord,
  type ChatMessageRecord,
  type ChatStreamEvent,
  type SelectionQueryRequest,
  type SendChatMessageRequest,
  buildChatThreadRoute,
  buildBookNotesRoute,
  buildBookOcrRoute,
  buildLocalModelTierRoute,
  type LocalPpocrTier,
  buildBookPagesRoute,
  buildBookPdfRoute,
  buildBookRestoreRoute,
  buildBookTrashRoute,
  buildBookRoute,
  buildJobCancelRoute,
  buildJobEventsRoute,
  buildJobRetryRoute,
  buildJobRoute,
  buildNoteReanchorRoute,
  buildNoteRoute,
  buildNoteUndoDeleteRoute,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from '../src/http/server.ts';
import { buildValidPdfFixture } from './pdf-fixture.ts';
import { sourceText } from './prep-model.ts';
import {
  contractMutations,
  plannedContractMutations,
} from './contract-mutations.ts';
import { renderEndpointIndex } from '../../../scripts/lib/endpoint-index.ts';
import {
  ENDPOINT_CONTRACTS,
  PLANNED_ENDPOINT_CONTRACTS,
  GLOBAL_ERRORS,
  STATUS_CODES,
} from './endpoint-contracts.ts';
import { p2Fixture } from '../../../scripts/lib/p2-fixture.ts';
import { randomUUID } from 'node:crypto';

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);
const CONTRACT_DOC_PATH = join(REPO_ROOT, 'docs', 'p0-api-contract.md');
const HTTP_ROUTERS_DIR = join(REPO_ROOT, 'apps', 'server', 'src', 'http');

const SHARED_ROUTE_OBJECTS: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  API_ROUTES,
  AUTH_PAIRING_API_ROUTES,
  SYSTEM_TLS_API_ROUTES,
  MODEL_API_ROUTES,
  ACP_API_ROUTES,
  COGNITIVE_API_ROUTES,
  COGNITIVE_CHECKPOINT_API_ROUTES,
  COGNITIVE_POST_API_ROUTES,
  COGNITIVE_PREP_API_ROUTES,
  COGNITIVE_SESSION_API_ROUTES,
  GRAPH_API_ROUTES,
  SYNTHESIS_API_ROUTES,
  LIBRARY_API_ROUTES,
  OCR_API_ROUTES,
  NOTE_API_ROUTES,
  OFFLINE_API_ROUTES,
  BACKUP_API_ROUTES,
  EXPORT_API_ROUTES,
  PRIVACY_SETTINGS_API_ROUTES,
  RETRIEVAL_API_ROUTES,
  REFLECTIVE_PREP_API_ROUTES,
  CHAT_API_ROUTES,
  COMPANION_API_ROUTES,
  REVIEW_API_ROUTES,
  QUIZ_API_ROUTES,
};

const STANDARD_HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
] as const;

function stripQuery(route: string): string {
  return route.split('?')[0] ?? route;
}

function normalizeRouteShape(route: string): string {
  return decodeURIComponent(stripQuery(route))
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/:[A-Za-z0-9_]+/g, '/:param');
}

function extractMarkdownSection(
  markdown: string,
  headingPrefix: string,
  level: 2 | 3,
): string {
  const lines = markdown.split(/\r?\n/);
  const hashes = '#'.repeat(level);
  const startIdx = lines.findIndex((line) =>
    line.startsWith(`${hashes} ${headingPrefix}`),
  );
  if (startIdx === -1) {
    throw new Error(
      `Section "${hashes} ${headingPrefix}" not found in docs/p0-api-contract.md`,
    );
  }

  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (level === 2 && /^##\s+/.test(line)) {
      endIdx = i;
      break;
    }
    if (level === 3 && /^#{2,3}\s+/.test(line)) {
      endIdx = i;
      break;
    }
  }

  return lines.slice(startIdx + 1, endIdx).join('\n');
}

function extractFirstColumnBacktickTokens(
  sectionMarkdown: string,
): readonly string[] {
  const tokens: string[] = [];
  for (const line of sectionMarkdown.split(/\r?\n/)) {
    const match = /^\|\s*`([^`]+)`\s*\|/.exec(line.trim());
    if (match && match[1]) {
      tokens.push(match[1]);
    }
  }
  return tokens;
}

function extractDocumentedEndpoints(markdown: string): {
  readonly methodRoutes: readonly {
    readonly method: string;
    readonly path: string;
    readonly normalizedPath: string;
    readonly request: string;
    readonly success: string;
    readonly errors: string;
  }[];
  readonly methodPathKeys: ReadonlySet<string>;
  readonly normalizedPaths: ReadonlySet<string>;
} {
  const section3 = extractMarkdownSection(
    markdown,
    '3. Complete Endpoint Catalogue',
    2,
  );
  const rowRegex =
    /^\|\s*`(GET|POST|PUT|PATCH|DELETE|HEAD)\s+(\/v1(?:\/[^\s`?#]*)?)`\s*\|/;

  const methodRoutes: Array<{
    readonly method: string;
    readonly path: string;
    readonly normalizedPath: string;
    readonly request: string;
    readonly success: string;
    readonly errors: string;
  }> = [];
  const methodPathKeys = new Set<string>();
  const normalizedPaths = new Set<string>();
  const statusByCode = new Map<string, string>();
  for (const line of extractMarkdownSection(
    markdown,
    '2.3 Closed Error Codes',
    3,
  ).split('\n')) {
    const match = /^\|\s*`([A-Z_]+)`\s*\|([^|]+)/.exec(line);
    if (match) statusByCode.set(match[1]!, match[2]!);
  }

  for (const line of section3.split(/\r?\n/)) {
    const match = rowRegex.exec(line.trim());
    if (!match) {
      continue;
    }
    const method = match[1]!;
    const path = stripQuery(match[2]!);
    const normalizedPath = normalizeRouteShape(path);
    const key = `${method} ${normalizedPath}`;
    if (methodPathKeys.has(key)) {
      throw new Error(`Duplicate documented endpoint in Section 3: ${key}`);
    }
    const columns = line.split(/(?<!\\)\|/).map((value) => value.trim());
    expect(columns, key).toHaveLength(7);
    const [, , auth, request, success, errors] = columns;
    if (path.startsWith('/v1/review/') || path.endsWith('/graph'))
      expect(auth, key + ' access contract').toBe('Owner');
    else expect(auth, key).toMatch(/^(Owner|Public)$/);
    expect(request, key).toBeTruthy();
    expect(request, key).not.toMatch(/\w+Response\b/);
    expect(success, key).toMatch(/`2\d\d`/);
    expect(success, key).not.toMatch(/\w+Request\b/);
    expect(errors, key).toMatch(/[45]\d\d/);
    for (const [, status, code] of errors!.matchAll(
      /\b([45]\d\d)\s+([A-Z_]+)\b/g,
    ))
      expect(statusByCode.get(code!), `${key} ${code}`).toContain(
        `\`${status}\``,
      );
    methodRoutes.push({
      method,
      path,
      normalizedPath,
      request: request!,
      success: success!,
      errors: errors!,
    });
    methodPathKeys.add(key);
    normalizedPaths.add(normalizedPath);
  }

  return { methodRoutes, methodPathKeys, normalizedPaths };
}

function isSimpleReturnFalse(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt)) {
    return stmt.expression?.kind === ts.SyntaxKind.FalseKeyword;
  }
  if (ts.isBlock(stmt) && stmt.statements.length === 1) {
    const only = stmt.statements[0]!;
    return (
      ts.isReturnStatement(only) &&
      only.expression?.kind === ts.SyntaxKind.FalseKeyword
    );
  }
  return false;
}

function isSimpleReturnNullOrFalse(stmt: ts.Statement): boolean {
  const check = (s: ts.Statement): boolean =>
    ts.isReturnStatement(s) &&
    (s.expression?.kind === ts.SyntaxKind.NullKeyword ||
      s.expression?.kind === ts.SyntaxKind.FalseKeyword);
  if (check(stmt)) {
    return true;
  }
  if (ts.isBlock(stmt) && stmt.statements.length === 1) {
    return check(stmt.statements[0]!);
  }
  return false;
}

function evalStringExpr(
  node: ts.Expression,
  env: ReadonlyMap<string, string>,
): string | null {
  if (ts.isParenthesizedExpression(node)) {
    return evalStringExpr(node.expression, env);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isIdentifier(node)) {
    return env.get(node.text) ?? null;
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const routeObj = SHARED_ROUTE_OBJECTS[node.expression.text];
    if (routeObj && typeof routeObj[node.name.text] === 'string') {
      return routeObj[node.name.text]!;
    }
  }
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const part = evalStringExpr(span.expression, env);
      if (part === null) {
        return null;
      }
      out += part + span.literal.text;
    }
    return out;
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = evalStringExpr(node.left, env);
    const right = evalStringExpr(node.right, env);
    if (left !== null && right !== null) {
      return left + right;
    }
  }
  return null;
}

function findPathnameStartsWithPrefix(
  expr: ts.Expression,
  env: ReadonlyMap<string, string>,
): string | null {
  let found: string | null = null;
  const walk = (n: ts.Node): void => {
    if (found !== null) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === 'pathname' &&
      n.expression.name.text === 'startsWith' &&
      n.arguments.length === 1
    ) {
      const resolved = evalStringExpr(n.arguments[0]!, env);
      if (resolved && resolved.startsWith('/v1/') && resolved.endsWith('/')) {
        found = resolved;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(expr);
  return found;
}

function findPathnameSlicePrefix(
  expr: ts.Expression,
  env: ReadonlyMap<string, string>,
): string | null {
  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    ts.isIdentifier(expr.expression.expression) &&
    expr.expression.expression.text === 'pathname' &&
    expr.expression.name.text === 'slice' &&
    expr.arguments.length === 1 &&
    ts.isPropertyAccessExpression(expr.arguments[0]!) &&
    expr.arguments[0]!.name.text === 'length'
  ) {
    const resolved = evalStringExpr(expr.arguments[0]!.expression, env);
    if (resolved && resolved.startsWith('/v1/') && resolved.endsWith('/')) {
      return resolved;
    }
  }
  return null;
}

function extractExactPathnameEqualities(
  expr: ts.Expression,
  env: ReadonlyMap<string, string>,
): string[] {
  const results: string[] = [];
  const walk = (n: ts.Node): void => {
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
    ) {
      if (ts.isIdentifier(n.left) && n.left.text === 'pathname') {
        const val = evalStringExpr(n.right, env);
        if (val && val.startsWith('/v1/') && !val.endsWith('/')) {
          results.push(val);
        }
      } else if (ts.isIdentifier(n.right) && n.right.text === 'pathname') {
        const val = evalStringExpr(n.left, env);
        if (val && val.startsWith('/v1/') && !val.endsWith('/')) {
          results.push(val);
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(expr);
  return results;
}

function matchSegmentLengthComparison(
  expr: ts.Expression,
): { readonly op: '===' | '!=='; readonly length: number } | null {
  let matched: { readonly op: '===' | '!=='; readonly length: number } | null =
    null;
  const walk = (n: ts.Node): void => {
    if (matched !== null) return;
    if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
    ) {
      const op =
        n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
          ? '==='
          : '!==';
      if (
        ts.isPropertyAccessExpression(n.left) &&
        n.left.name.text === 'length' &&
        ts.isNumericLiteral(n.right)
      ) {
        matched = { op, length: Number(n.right.text) };
        return;
      }
      if (
        ts.isPropertyAccessExpression(n.right) &&
        n.right.name.text === 'length' &&
        ts.isNumericLiteral(n.left)
      ) {
        matched = { op, length: Number(n.left.text) };
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(expr);
  return matched;
}

function findIndexSegmentLiterals(
  expr: ts.Expression,
  targetIndex: number,
  env: ReadonlyMap<string, string>,
): string[] {
  const literals: string[] = [];
  const walk = (n: ts.Node): void => {
    if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
    ) {
      const checkPair = (lhs: ts.Expression, rhs: ts.Expression): void => {
        if (
          ts.isElementAccessExpression(lhs) &&
          lhs.argumentExpression &&
          ts.isNumericLiteral(lhs.argumentExpression) &&
          Number(lhs.argumentExpression.text) === targetIndex
        ) {
          const val = evalStringExpr(rhs, env);
          if (val !== null && val.length > 0 && !val.includes('/')) {
            literals.push(val);
          }
        }
      };
      checkPair(n.left, n.right);
      checkPair(n.right, n.left);
    }
    ts.forEachChild(n, walk);
  };
  walk(expr);
  return literals;
}

function findIdentifierSegmentLiterals(
  node: ts.Node,
  identName: string,
  env: ReadonlyMap<string, string>,
): string[] {
  const literals: string[] = [];
  const walk = (n: ts.Node): void => {
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
    ) {
      if (ts.isIdentifier(n.left) && n.left.text === identName) {
        const val = evalStringExpr(n.right, env);
        if (val !== null && val.length > 0 && !val.includes('/')) {
          literals.push(val);
        }
      } else if (ts.isIdentifier(n.right) && n.right.text === identName) {
        const val = evalStringExpr(n.left, env);
        if (val !== null && val.length > 0 && !val.includes('/')) {
          literals.push(val);
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return literals;
}

function findSlashIncludesCheck(expr: ts.Expression): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'includes' &&
      n.arguments.length === 1 &&
      ts.isStringLiteral(n.arguments[0]!) &&
      n.arguments[0]!.text === '/'
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(expr);
  return found;
}

function findEndsWithSuffix(
  expr: ts.Expression,
  env: ReadonlyMap<string, string>,
): string | null {
  let found: string | null = null;
  const walk = (n: ts.Node): void => {
    if (found !== null) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'endsWith' &&
      n.arguments.length === 1
    ) {
      const val = evalStringExpr(n.arguments[0]!, env);
      if (val !== null && val.startsWith('/')) {
        found = val;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(expr);
  return found;
}

/**
 * Pure TypeScript AST scanner over all `apps/server/src/http/*-router.ts` files
 * (zero hardcoded filename branching). Resolves shared route constants, local
 * string/template constants, exact pathname branches, and prefix/segment sub-routes.
 */
function extractRouterPathsFromSource(
  methodRoutes: ReturnType<typeof extractDocumentedEndpoints>['methodRoutes'],
): {
  readonly allPaths: ReadonlySet<string>;
  readonly perFilePaths: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const allPaths = new Set<string>();
  const perFilePaths = new Map<string, Set<string>>();

  const routerFiles = readdirSync(HTTP_ROUTERS_DIR)
    .filter((name) => name.endsWith('-router.ts'))
    .sort();

  for (const filename of routerFiles) {
    const fileRoutes = new Set<string>();
    perFilePaths.set(filename, fileRoutes);

    const content = readFileSync(join(HTTP_ROUTERS_DIR, filename), 'utf8');
    const sourceFile = ts.createSourceFile(
      filename,
      content,
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.TS,
    );

    const record = (route: string): void => {
      const normalized = normalizeRouteShape(route);
      fileRoutes.add(normalized);
      allPaths.add(normalized);
    };

    // Pass 1: collect top-level & local string constants and boolean prefix guards.
    const stringEnv = new Map<string, string>();
    const boolPrefixMap = new Map<string, string>();
    const methods = new Set<string>();

    const collectConsts = (node: ts.Node): void => {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText() === 'code' &&
        ts.isStringLiteral(node.initializer)
      )
        expect(API_ERROR_CODES, filename).toContain(node.initializer.text);
      if (
        ts.isStringLiteral(node) &&
        /^(GET|POST|PUT|PATCH|DELETE)$/.test(node.text) &&
        (ts.isBinaryExpression(node.parent) ||
          ts.isArrayLiteralExpression(node.parent))
      )
        methods.add(node.text);
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        ts.isIdentifier(node.left) &&
        node.left.text === 'routeShape'
      ) {
        const route = evalStringExpr(node.right, stringEnv);
        if (route?.startsWith('/v1/')) record(route);
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'matchRoute' &&
        node.arguments[1]
      ) {
        const template = evalStringExpr(node.arguments[1], stringEnv);
        if (template) record(template);
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer
      ) {
        const strVal = evalStringExpr(node.initializer, stringEnv);
        if (strVal !== null) {
          stringEnv.set(node.name.text, strVal);
        } else {
          const startsPrefix = findPathnameStartsWithPrefix(
            node.initializer,
            stringEnv,
          );
          if (startsPrefix !== null) {
            boolPrefixMap.set(node.name.text, startsPrefix);
          }
        }
      }
      ts.forEachChild(node, collectConsts);
    };
    collectConsts(sourceFile);

    // Helper: inspect statements inside a block/function given an optional active prefix scope.
    const inspectPrefixBlock = (
      statements: ts.NodeArray<ts.Statement>,
      initialPrefix: string | null,
    ): void => {
      let activePrefix = initialPrefix;
      let sawSuffixInScope = false;

      for (const stmt of statements) {
        // Detect `const rest = pathname.slice(PREFIX.length)` establishing a prefix scope.
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (decl.initializer) {
              const slicedPrefix = findPathnameSlicePrefix(
                decl.initializer,
                stringEnv,
              );
              if (slicedPrefix !== null) {
                activePrefix = slicedPrefix;
                sawSuffixInScope = false;
              }
            }
          }
          continue;
        }

        if (!ts.isIfStatement(stmt)) {
          // Recurse into try/catch/finally blocks preserving current activePrefix.
          if (ts.isTryStatement(stmt)) {
            inspectPrefixBlock(stmt.tryBlock.statements, activePrefix);
            if (stmt.catchClause) {
              inspectPrefixBlock(
                stmt.catchClause.block.statements,
                activePrefix,
              );
            }
            if (stmt.finallyBlock) {
              inspectPrefixBlock(stmt.finallyBlock.statements, activePrefix);
            }
          }
          continue;
        }

        const cond = stmt.expression;

        // 1. Early-return guard: `if (!pathname.startsWith(PREFIX)) return null/false;`
        if (
          ts.isPrefixUnaryExpression(cond) &&
          cond.operator === ts.SyntaxKind.ExclamationToken &&
          isSimpleReturnNullOrFalse(stmt.thenStatement)
        ) {
          const guardedPrefix = findPathnameStartsWithPrefix(
            cond.operand,
            stringEnv,
          );
          if (guardedPrefix !== null) {
            activePrefix = guardedPrefix;
            sawSuffixInScope = false;
            continue;
          }
        }

        // 2. Exact `if (pathname === ...)` match (skip explicit `return false;` exclusions).
        const exactMatches = extractExactPathnameEqualities(cond, stringEnv);
        if (exactMatches.length > 0) {
          if (!isSimpleReturnFalse(stmt.thenStatement)) {
            for (const exact of exactMatches) {
              record(exact);
            }
          }
          continue;
        }

        // 3. Prefix entry: `if (pathname.startsWith(PREFIX))` or `if (isXxxRoute)`.
        let enteredPrefix: string | null = findPathnameStartsWithPrefix(
          cond,
          stringEnv,
        );
        if (
          enteredPrefix === null &&
          ts.isIdentifier(cond) &&
          boolPrefixMap.has(cond.text)
        ) {
          enteredPrefix = boolPrefixMap.get(cond.text)!;
        }
        if (enteredPrefix !== null) {
          const thenStmts = ts.isBlock(stmt.thenStatement)
            ? stmt.thenStatement.statements
            : ts.factory.createNodeArray([stmt.thenStatement]);
          inspectPrefixBlock(thenStmts, enteredPrefix);
          if (stmt.elseStatement) {
            const elseStmts = ts.isBlock(stmt.elseStatement)
              ? stmt.elseStatement.statements
              : ts.factory.createNodeArray([stmt.elseStatement]);
            inspectPrefixBlock(elseStmts, activePrefix);
          }
          continue;
        }

        // 4. Inside an active prefix scope (e.g., `/v1/books/`, `/v1/providers/`, `/v1/notes/`).
        if (activePrefix !== null) {
          // 4a. Suffix check: `endsWith('/confirm-capabilities')`, `endsWith('/notes')`, etc.
          const suffix = findEndsWithSuffix(cond, stringEnv);
          if (suffix !== null) {
            sawSuffixInScope = true;
            record(`${activePrefix}:param${suffix}`);
            continue;
          }

          // 4b. Segment length checks (`parts.length === 1`, `=== 2`, `=== 3`, `!== 2`).
          const segCmp = matchSegmentLengthComparison(cond);
          if (segCmp !== null) {
            if (segCmp.op === '===' && segCmp.length === 1) {
              record(`${activePrefix}:param`);
              continue;
            }
            if (segCmp.op === '!==' && segCmp.length === 2) {
              // e.g. `if (segments.length !== 2 || segments[1] !== 'ocr') return null;`
              const seg1Lits = findIndexSegmentLiterals(cond, 1, stringEnv);
              for (const lit of seg1Lits) {
                record(`${activePrefix}:param/${lit}`);
              }
              continue;
            }
            if (segCmp.op === '===' && segCmp.length === 2) {
              const directSeg1 = findIndexSegmentLiterals(cond, 1, stringEnv);
              if (directSeg1.length > 0) {
                for (const lit of directSeg1) {
                  record(`${activePrefix}:param/${lit}`);
                }
              } else {
                // Find local action variable bound to `<arr>[1]` inside the then-block.
                const actionNames = new Set<string>();
                const findActionVar = (n: ts.Node): void => {
                  if (
                    ts.isVariableDeclaration(n) &&
                    ts.isIdentifier(n.name) &&
                    n.initializer
                  ) {
                    let init: ts.Expression = n.initializer;
                    if (ts.isNonNullExpression(init)) {
                      init = init.expression;
                    }
                    if (
                      ts.isElementAccessExpression(init) &&
                      init.argumentExpression &&
                      ts.isNumericLiteral(init.argumentExpression) &&
                      Number(init.argumentExpression.text) === 1
                    ) {
                      actionNames.add(n.name.text);
                    }
                  }
                  ts.forEachChild(n, findActionVar);
                };
                findActionVar(stmt.thenStatement);
                for (const actionVar of actionNames) {
                  for (const lit of findIdentifierSegmentLiterals(
                    stmt.thenStatement,
                    actionVar,
                    stringEnv,
                  )) {
                    record(`${activePrefix}:param/${lit}`);
                  }
                }
              }
              continue;
            }
            if (segCmp.op === '===' && segCmp.length === 3) {
              const midLits = findIndexSegmentLiterals(cond, 1, stringEnv);
              const actionNames = new Set<string>();
              const findSeg2Var = (n: ts.Node): void => {
                if (
                  ts.isVariableDeclaration(n) &&
                  ts.isIdentifier(n.name) &&
                  n.initializer
                ) {
                  let init: ts.Expression = n.initializer;
                  if (ts.isNonNullExpression(init)) {
                    init = init.expression;
                  }
                  if (
                    ts.isElementAccessExpression(init) &&
                    init.argumentExpression &&
                    ts.isNumericLiteral(init.argumentExpression) &&
                    Number(init.argumentExpression.text) === 2
                  ) {
                    actionNames.add(n.name.text);
                  }
                }
                ts.forEachChild(n, findSeg2Var);
              };
              findSeg2Var(stmt.thenStatement);
              for (const mid of midLits) {
                for (const actionVar of actionNames) {
                  for (const lit of findIdentifierSegmentLiterals(
                    stmt.thenStatement,
                    actionVar,
                    stringEnv,
                  )) {
                    record(`${activePrefix}:param/${mid}/${lit}`);
                  }
                }
              }
              continue;
            }
          }

          // 4c. Single-segment guard via `rawId.includes('/')` or `!rest.includes('/')`
          // when not merely a guard inside a suffix-only helper (like `isBookNotesRoute`).
          if (findSlashIncludesCheck(cond)) {
            const isNegatedPositive =
              ts.isPrefixUnaryExpression(cond) &&
              cond.operator === ts.SyntaxKind.ExclamationToken;
            if (
              isNegatedPositive ||
              !sawSuffixInScope ||
              isSimpleReturnFalse(stmt.thenStatement)
            ) {
              record(`${activePrefix}:param`);
            }
            continue;
          }
        }
      }
    };

    const visitFunctions = (node: ts.Node): void => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node)) &&
        node.body &&
        ts.isBlock(node.body)
      ) {
        inspectPrefixBlock(node.body.statements, null);
      }
      ts.forEachChild(node, visitFunctions);
    };
    visitFunctions(sourceFile);
    const documented = methodRoutes.filter((entry) =>
      fileRoutes.has(entry.normalizedPath),
    );
    expect(methods, filename).toEqual(
      new Set(documented.map((entry) => entry.method)),
    );
  }

  return { allPaths, perFilePaths };
}

const tempDirs: string[] = [];
const activeServers: QianduServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await srv.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function publicWireTypes() {
  const entry = join(REPO_ROOT, 'packages/shared/src/index.ts');
  const program = ts.createProgram([entry], {
    module: ts.ModuleKind.NodeNext,
    allowImportingTsExtensions: true,
    noLib: true,
    types: [],
  });
  const checker = program.getTypeChecker();
  const moduleSymbol = checker.getSymbolAtLocation(
    program.getSourceFile(entry)!,
  )!;
  const exported = new Map(
    checker
      .getExportsOfModule(moduleSymbol)
      .map((symbol) => [symbol.name, symbol]),
  );
  return {
    exported,
    requiredFields(name: string) {
      const symbol = exported.get(name);
      if (!symbol) throw new Error(`Missing shared export ${name}`);
      const target =
        symbol.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(symbol)
          : symbol;
      return checker
        .getDeclaredTypeOfSymbol(target)
        .getProperties()
        .filter((field) => !(field.flags & ts.SymbolFlags.Optional))
        .map((field) => field.name);
    },
  };
}

function wireNames(text: string) {
  return (
    text.match(
      /\b[A-Z][A-Za-z]+(?:Request|Response|Record|Verdict|Payload|Settings|Event|Summary)\b/g,
    ) ?? []
  );
}

function requestShape(text: string) {
  const names = [...new Set(wireNames(text))];
  if (names.length) return names.sort().join(' + ');
  if (/^Optional `Range` header/.test(text)) return 'none; header:Range';
  if (/^(Query:|Optional `)/.test(text)) {
    const query = text.replace(/\([^)]*\)/g, '');
    const fields = [...query.matchAll(/`([a-zA-Z]+)[^`]*`/g)]
      .map((match) => match[1]!)
      .sort();
    return `none; query:${fields.join(',')}`;
  }
  const inline = /`(\{[^}]*\})`/.exec(text)?.[1];
  if (/^Empty or `\{\s*\}`$/.test(text)) return 'optional-empty';
  if (inline) return inline.replace(/\s/g, '');
  if (/application\/pdf|Canonical alias/.test(text)) return 'pdf-upload';
  if (/application\/zip/.test(text)) return 'application/zip';
  if (/`qaLanguage`/.test(text)) return '{qaLanguage}';
  if (
    /^(?:—|Empty|Path\b|Strictly read-only|Explicit write action|`GET` only)/.test(
      text,
    )
  )
    return 'none';
  throw new Error(`Unsupported request contract ${text}`);
}

function successShape(text: string) {
  const statuses = [
    ...new Set([...text.matchAll(/`(2\d\d)`/g)].map((match) => match[1]!)),
  ].sort();
  const names = wireNames(text);
  let shape = names[0];
  const inline = /^`2\d\d`\s+`(\{[^}]*\})`/.exec(text)?.[1];
  if (inline) shape = inline.replace(/\s/g, '');
  else if (/application\/pdf/.test(text)) shape = 'pdf';
  else if (/image\/png/.test(text)) shape = 'image/png';
  else if (/text\/csv/.test(text)) shape = 'text/csv';
  else if (/application\/x-x509-ca-cert/.test(text))
    shape = 'application/x-x509-ca-cert';
  else if (/application\/x-apple-aspen-config/.test(text))
    shape = 'application/x-apple-aspen-config';
  else if (/application\/zip/.test(text)) shape = 'application/zip';
  else if (/text\/markdown/.test(text)) shape = 'text/markdown';
  else if (/\bbinary\b/.test(text)) shape = 'binary';
  else if (/text\/event-stream/.test(text)) {
    const stream = names.find((name) => /(?:Event|Payload)$/.test(name));
    shape =
      names[0] && names[0] !== stream
        ? `${names[0]} + sse:${stream}`
        : `sse:${stream}`;
  }
  return `${statuses.join('/')} ${shape}`;
}

function errorTokens(text: string) {
  return [...text.matchAll(/`([45]\d\d)(?:\s+([A-Z_]+))?`/g)].map((match) => ({
    status: match[1]!,
    code: match[2],
  }));
}

function expectedErrors(text: string) {
  return text.split(' ').map((token) => {
    const [status, code] = token.split(':');
    return { status: status!, code: code ?? STATUS_CODES[status!]! };
  });
}

function assertDomainError(
  method: string,
  path: string,
  status: number,
  code: string,
  documentedErrors: string,
) {
  const key = `${method} ${normalizeRouteShape(path)}`;
  const contract = ENDPOINT_CONTRACTS.find(
    (entry) => `${entry.method} ${normalizeRouteShape(entry.path)}` === key,
  );
  expect(contract, `${key} error contract`).toBeDefined();
  expect(
    expectedErrors(contract!.errors),
    `${key} HTTP ${status} ${code}`,
  ).toContainEqual({ status: String(status), code });
  expect(
    errorTokens(documentedErrors).some(
      (error) =>
        error.status === String(status) &&
        (error.code === undefined || error.code === code),
    ),
    `${key} documented HTTP ${status} ${code}`,
  ).toBe(true);
}

function assertEndpointContracts(markdown: string) {
  const { methodRoutes } = extractDocumentedEndpoints(markdown);
  const expected = new Map(
    ENDPOINT_CONTRACTS.map((entry) => [
      `${entry.method} ${normalizeRouteShape(entry.path)}`,
      entry,
    ]),
  );
  expect(new Set(expected.keys()).size).toBe(ENDPOINT_CONTRACTS.length);
  expect(
    new Set(
      methodRoutes.map((entry) => `${entry.method} ${entry.normalizedPath}`),
    ),
    'method/path catalogue',
  ).toEqual(new Set(expected.keys()));
  const presetsEndpoint = methodRoutes.find(
    (entry) =>
      entry.method === 'GET' &&
      entry.normalizedPath === normalizeRouteShape(ACP_API_ROUTES.presets),
  );
  if (!presetsEndpoint) {
    throw new Error(
      'GET /v1/acp/presets driver contract: endpoint row missing',
    );
  }
  const presetsDriversMatch = /`presets\[\]` for ([^)]*)/.exec(
    presetsEndpoint.success,
  );
  expect(
    presetsDriversMatch,
    'GET /v1/acp/presets driver contract',
  ).not.toBeNull();
  const documentedAcpDrivers = [
    ...(presetsDriversMatch?.[1] ?? '').matchAll(/`([^`]+)`/g),
  ].map((match) => match[1]);
  expect(documentedAcpDrivers, 'GET /v1/acp/presets driver contract').toEqual([
    ...ACP_DRIVERS,
  ]);
  const chatIntro = extractMarkdownSection(
    markdown,
    '3.7 Reflective Dialogue',
    3,
  )
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('|'))
    .join('\n');
  expect(
    errorTokens(chatIntro).filter((error) => error.status === '422'),
    'duplicate anchor declaration in §3.7',
  ).toHaveLength(2);
  expect(
    [...chatIntro.matchAll(/`\w+StreamEvent`/g)],
    'duplicate stream declaration in §3.7',
  ).toHaveLength(1);
  const chatStream = /Both return `(\w+)` over SSE/.exec(chatIntro)?.[1];
  const { exported } = publicWireTypes();
  for (const entry of methodRoutes) {
    const key = `${entry.method} ${entry.normalizedPath}`;
    const contract = expected.get(key)!;
    expect(
      requestShape(entry.request),
      `${key} request contract (${contract.source})`,
    ).toBe(contract.request);
    expect(
      successShape(entry.success),
      `${key} success contract (${contract.source})`,
    ).toBe(contract.success);
    if (
      contract.source === 'chat-router.ts' &&
      contract.success.includes('sse:')
    ) {
      expect(chatStream, `${key} section 3.7 shared SSE declaration`).toBe(
        contract.success.split('sse:')[1],
      );
      expect(
        entry.success,
        `${key} thought_delta streaming contract`,
      ).toContain('`thought_delta`');
      if (key === 'POST /v1/chat/threads/:param/messages') {
        expect(entry.success, `${key} web_search streaming contract`).toContain(
          '`web_search`',
        );
      }
    }
    const errors = expectedErrors(contract.errors);
    const documented = errorTokens(entry.errors);
    expect(
      new Set(documented.map(({ status, code }) => `${status} ${code}`)).size,
      `${key} duplicate domain error`,
    ).toBe(documented.length);
    expect(
      new Set(documented.map((error) => error.status)),
      `${key} error statuses`,
    ).toEqual(new Set(errors.map((error) => error.status)));
    for (const error of documented) {
      if (error.code)
        expect(
          errors,
          `${key} error contract ${error.status} ${error.code}`,
        ).toContainEqual(error);
    }
    if (contract.request === 'SaveInsightRequest') {
      const anchors = errors.filter((error) => error.status === '422');
      expect(
        new Set(documented.filter((error) => error.status === '422')),
        `${key} named anchor errors`,
      ).toEqual(new Set(anchors));
      const relocation =
        /(?:Missing or )?unrelocatable source text can return `([^`]+)`/i.exec(
          chatIntro,
        )?.[1];
      const missingLayer = /missing page or text layer returns `([^`]+)`/.exec(
        chatIntro,
      )?.[1];
      expect(relocation, `${key} section 3.7 relocation failure`).toBe(
        '422 ANCHOR_RELOCATE_FAILED',
      );
      expect(missingLayer, `${key} section 3.7 missing text layer`).toBe(
        '422 VALIDATION_ERROR',
      );
    }
    const semantics = documented.flatMap((error) =>
      error.code
        ? [`${error.status} ${error.code}`]
        : errors
            .filter((expectedError) => expectedError.status === error.status)
            .map(
              (expectedError) =>
                `${expectedError.status} ${expectedError.code}`,
            ),
    );
    expect(new Set(semantics), `${key} domain error semantics`).toEqual(
      new Set(errors.map((error) => `${error.status} ${error.code}`)),
    );
    for (const name of wireNames(`${contract.request} ${contract.success}`))
      expect(exported.has(name), `${key} shared export ${name}`).toBe(true);
  }
  const checkpointConfirmKey =
    'POST /v1/books/:param/checkpoints/:param/confirm';
  const checkpointConfirm = methodRoutes.find(
    (entry) =>
      `${entry.method} ${entry.normalizedPath}` === checkpointConfirmKey,
  );
  expect(
    checkpointConfirm?.request,
    `${checkpointConfirmKey} thread ownership contract`,
  ).toContain('optional `threadId`');
  expect(
    checkpointConfirm?.success,
    `${checkpointConfirmKey} confirmed ownership contract`,
  ).toContain('`confirmedThreadId`');
  const checkpointSubmitKey = 'POST /v1/books/:param/checkpoints/:param/submit';
  const checkpointSubmit = methodRoutes.find(
    (entry) =>
      `${entry.method} ${entry.normalizedPath}` === checkpointSubmitKey,
  );
  expect(
    checkpointSubmit?.success,
    `${checkpointSubmitKey} CheckpointStreamEvent contract`,
  ).toContain('`CheckpointStreamEvent`');
  for (const event of [
    'thought_delta',
    'text_delta',
    'status',
    'done',
    'canceled',
    'error',
  ])
    expect(
      checkpointSubmit?.success,
      `${checkpointSubmitKey} streaming event contract`,
    ).toContain(`\`${event}\``);
}

function assertPlannedContracts(doc: string) {
  const planned = extractMarkdownSection(doc, '4. Planned P3 endpoints', 2);
  const rows = planned
    .split('\n')
    .filter((line) => /^\| `(?:GET|POST|PATCH) \/v1\//.test(line));
  expect(rows).toHaveLength(PLANNED_ENDPOINT_CONTRACTS.length);
  const { exported } = publicWireTypes();
  for (const entry of PLANNED_ENDPOINT_CONTRACTS) {
    const row = rows.find((line) =>
      line.startsWith(`| \`${entry.method} ${entry.path}\``),
    );
    expect(row, entry.path).toBeDefined();
    const columns = row!.split('|').map((value) => value.trim());
    expect(columns[2]).toBe(`\`${entry.request}\``);
    expect(columns[3]).toBe(`\`${entry.success}\``);
    expect(columns[4]).toBe(entry.errors.split(' ').join(', '));
    for (const name of [entry.request, entry.success])
      if (name !== 'none') expect(exported.has(name), name).toBe(true);
    expect(
      ENDPOINT_CONTRACTS.some(
        (live) => live.method === entry.method && live.path === entry.path,
      ),
    ).toBe(false);
  }
}

describe('P0 + P1 + P2 + P3 API & Error Contract 1-to-1 parity', () => {
  it('tracks planned P3 routes separately from mounted routes', () => {
    assertPlannedContracts(readFileSync(CONTRACT_DOC_PATH, 'utf8'));
  });
  it.each(plannedContractMutations)(
    'rejects a planned route discrepancy for %s',
    (scope, before, after) => {
      const doc = readFileSync(CONTRACT_DOC_PATH, 'utf8');
      const changed = doc
        .split('\n')
        .map((line) =>
          line.includes(scope) ? line.replace(before, after) : line,
        )
        .join('\n');
      expect(changed).not.toBe(doc);
      expect(() => assertPlannedContracts(changed)).toThrow();
    },
  );
  it('keeps the generated endpoint index current', () => {
    expect(
      readFileSync(join(REPO_ROOT, 'docs/api-endpoints.md'), 'utf8'),
      'Run pnpm contracts:generate',
    ).toBe(renderEndpointIndex());
  });
  it('binds every endpoint request, success representation and domain error to independently verified handler contracts', () => {
    const markdown = readFileSync(CONTRACT_DOC_PATH, 'utf8');
    assertEndpointContracts(markdown);
    const { perFilePaths } = extractRouterPathsFromSource(
      extractDocumentedEndpoints(markdown).methodRoutes,
    );
    for (const contract of ENDPOINT_CONTRACTS)
      expect(
        perFilePaths.get(contract.source),
        `${contract.method} ${contract.path} handler ownership`,
      ).toContain(normalizeRouteShape(contract.path));
  });
  it.each(contractMutations)('rejects $name', ({ mutate, failure }) => {
    const markdown = readFileSync(CONTRACT_DOC_PATH, 'utf8');
    const changed = mutate(markdown);
    expect(changed).not.toBe(markdown);
    expect(() => assertEndpointContracts(changed)).toThrow(failure);
  });
  it('checks valid JSON and distinct success and failure semantics with real entities, SQLite and loopback services', async () => {
    await using resources = new AsyncDisposableStack();
    const root = mkdtempSync(join(tmpdir(), 'qiandu-wire-'));
    resources.defer(() => rmSync(root, { recursive: true, force: true }));
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      authMode: 'none',
      dataDir: root,
      webDistDir: root,
    });
    const { url } = await server.start();
    resources.defer(() => server.stop());
    const { api, baseUrl, key, vectors, searches, prompts } = await p2Fixture(
      url,
      resources,
    );
    const { methodRoutes } = extractDocumentedEndpoints(
      readFileSync(CONTRACT_DOC_PATH, 'utf8'),
    );
    const { requiredFields } = publicWireTypes();
    async function check<Result = Record<string, unknown>>(
      method: string,
      path: string,
      template: string,
      body: unknown,
      status = 200,
      code?: string,
    ) {
      const result = await api<Record<string, unknown>>(
        path.replace(/^\/v1\//, ''),
        body,
        method,
        status,
      );
      const endpoint = methodRoutes.find(
        (entry) =>
          entry.method === method &&
          entry.normalizedPath === normalizeRouteShape(template),
      )!;
      if (code) {
        expect(result, `${method} ${template}`).toMatchObject({
          error: { code },
        });
        assertDomainError(method, template, status, code, endpoint.errors);
      } else {
        expect(endpoint.success).toContain(`\`${status}\``);
        const name = wireNames(endpoint.success)[0];
        if (name)
          expect(Object.keys(result), `${method} ${template} ${name}`).toEqual(
            expect.arrayContaining(requiredFields(name)),
          );
      }
      return result as Result;
    }
    expect(
      await check('PATCH', '/v1/settings/privacy', '/v1/settings/privacy', {
        allowAiReadNotes: true,
      } satisfies UpdatePrivacyReadingSettingsRequest),
    ).toMatchObject({ allowAiReadNotes: true });
    await check(
      'PATCH',
      '/v1/settings/privacy',
      '/v1/settings/privacy',
      { dimensions: 64 },
      400,
      'VALIDATION_ERROR',
    );
    const embedding = {
      preset: 'custom',
      baseUrl: baseUrl + '/v1',
      modelId: 'vector',
      dimensions: 64,
      apiKey: key,
      enabled: false,
    } satisfies UpdateEmbeddingSettingsRequest;
    const vector = await check(
      'POST',
      '/v1/settings/embedding/test',
      '/v1/settings/embedding/test',
      embedding,
    );
    expect(vector).toEqual({ ok: true, dimensions: 64 });
    expect(vectors).toHaveLength(1);
    await check(
      'PATCH',
      '/v1/settings/embedding',
      '/v1/settings/embedding',
      embedding,
    );
    const search = await check<WebSearchProviderRecord>(
      'POST',
      '/v1/settings/web-search',
      '/v1/settings/web-search',
      {
        preset: 'deepseek-search',
        baseUrl,
        apiKey: key,
        enabled: false,
        isDefault: true,
      } satisfies CreateWebSearchRequest,
      201,
    );
    const features = async () =>
      (await api<CapabilitiesResponse>('capabilities')).features.freeChat.sub;
    expect(await features()).toMatchObject({
      semanticSearch: { available: false, reason: 'feature_disabled' },
      webSearch: { available: false, reason: 'feature_disabled' },
    });
    await check('PATCH', '/v1/settings/embedding', '/v1/settings/embedding', {
      enabled: true,
    } satisfies UpdateEmbeddingSettingsRequest);
    await check(
      'PATCH',
      `/v1/settings/web-search/${search.id}`,
      '/v1/settings/web-search/:providerId',
      { enabled: true },
    );
    expect(await features()).toMatchObject({
      semanticSearch: { available: true, reason: null },
      webSearch: { available: true, reason: null },
    });
    const web = await check(
      'POST',
      `/v1/settings/web-search/${search.id}/test`,
      '/v1/settings/web-search/:providerId/test',
      {},
    );
    expect(web).toEqual({ ok: true, resultCount: 1 });
    expect(searches).toHaveLength(1);
    await check(
      'GET',
      '/v1/notes/missing',
      '/v1/notes/:noteId',
      undefined,
      404,
      'NOT_FOUND',
    );
    const { book, job } = await api<UploadBookResponse>(
      'books?readingMode=reflective&allowOutboundContent=true',
      buildValidPdfFixture({
        pages: [{ lines: [{ text: sourceText, y: 670 }] }],
        outlines: [{ title: 'Practice', pageNumber: 1 }],
      }),
      'POST',
      201,
    );
    await api(`jobs/${job!.id}/events`);
    await check(
      'POST',
      buildBookPrepRoute(book.id),
      COGNITIVE_API_ROUTES.bookPrep,
      { bad: true },
      400,
      'VALIDATION_ERROR',
    );
    const dialogue = await check<ReflectiveDialogueResponse>(
      'POST',
      `/v1/books/${book.id}/reflective/dialogue`,
      '/v1/books/:bookId/reflective/dialogue',
      {} satisfies ReflectiveDialogueRequest,
    );
    expect(dialogue.isEmptyState).toBe(true);
    const { thread } = await api<{ thread: ChatThreadRecord }>(
      'chat/threads',
      {
        kind: 'reflective_dialogue',
        bookId: book.id,
      } satisfies CreateChatThreadRequest,
      'POST',
      201,
    );
    async function chatTurn(path: string, body: SendChatMessageRequest) {
      const stream = await api<string>(path, body);
      const events = [...stream.matchAll(/^data: (.+)$/gm)].map(
        (match) => JSON.parse(match[1]!) as ChatStreamEvent,
      );
      expect(events, path).toContainEqual({
        type: 'text_delta',
        text: expect.any(String),
      });
      const done = events.at(-1);
      if (done?.type !== 'done')
        throw new Error(`${path} missing terminal done event`);
      expect(done.message, path).toMatchObject({
        threadId: expect.any(String),
        role: 'assistant',
      });
      expect(
        prompts.some((prompt) => prompt.includes(body.content)),
        path,
      ).toBe(true);
      return done.message;
    }
    await chatTurn(`books/${book.id}/selection-query`, {
      content: 'Active recall strengthens memory',
      physicalPage: 1,
      requestId: randomUUID(),
    } satisfies SelectionQueryRequest);
    const words = 'Reader contract insight';
    const reply = await chatTurn(`chat/threads/${thread.id}/messages`, {
      content: words,
      requestId: randomUUID(),
    });
    expect(reply.threadId).toBe(thread.id);
    const detail = await api<{
      thread: ChatThreadRecord;
      messages: ChatMessageRecord[];
    }>(`chat/threads/${thread.id}`);
    expect(detail.thread.id).toBe(thread.id);
    expect(Array.isArray(detail.messages)).toBe(true);
    expect(detail.messages).toMatchObject([
      { role: 'user', content: words },
      { id: reply.id },
    ]);
    const message = detail.messages[0]!.id;
    const saved = await check<SaveInsightResponse>(
      'POST',
      `/v1/chat/threads/${thread.id}/save-insight`,
      '/v1/chat/threads/:threadId/save-insight',
      { messageId: message } satisfies SaveInsightRequest,
      201,
    );
    expect(saved.note.body).toBe(words);
    const { chapters } = await api<BookChaptersResponse>(
      `books/${book.id}/chapters`,
    );
    expect(chapters[0]?.bookId).toBe(book.id);
    const chapterId = chapters[0]!.id;
    const notePath = buildNoteRoute(saved.note.id);
    const threadPath = buildChatThreadRoute(thread.id);
    const threadQuery = `?bookId=${book.id}`;
    for (const [method, template, path] of [
      [
        'GET',
        COGNITIVE_SESSION_API_ROUTES.progress,
        buildReadingProgressRoute(book.id) + '?unexpected=1',
      ],
      [
        'GET',
        COGNITIVE_SESSION_API_ROUTES.active,
        buildActiveSessionRoute(book.id) + '?q=abc',
      ],
      [
        'GET',
        COGNITIVE_SESSION_API_ROUTES.preReading,
        buildPreReadingRoute(book.id, chapterId) + '?q=abc',
      ],
      [
        'GET',
        NOTE_API_ROUTES.bookNotes,
        buildBookNotesRoute(book.id) + '?q=abc',
      ],
      ['GET', NOTE_API_ROUTES.note, notePath + '?q=abc'],
      ['DELETE', NOTE_API_ROUTES.note, notePath + '?q=abc'],
      ['GET', CHAT_API_ROUTES.thread, threadPath + threadQuery],
      ['DELETE', CHAT_API_ROUTES.thread, threadPath + threadQuery],
    ] as const) {
      await check(method, path, template, undefined, 400, 'VALIDATION_ERROR');
    }
    expect(await api(`notes/${saved.note.id}`)).toMatchObject({
      note: { id: saved.note.id, body: words },
    });
    expect(await api(`chat/threads/${thread.id}`)).toEqual(detail);
    await check(
      'POST',
      `/v1/chat/threads/${thread.id}/save-insight`,
      '/v1/chat/threads/:threadId/save-insight',
      {},
      400,
      'VALIDATION_ERROR',
    );
    await check(
      'POST',
      `/v1/chat/threads/${thread.id}/save-insight`,
      '/v1/chat/threads/:threadId/save-insight',
      { messageId: 'missing' } satisfies SaveInsightRequest,
      400,
      'VALIDATION_ERROR',
    );
    const db = server.getDatabase()!.db;
    for (const [physicalPage, code] of [
      [1, 'ANCHOR_RELOCATE_FAILED'],
      [2, 'VALIDATION_ERROR'],
    ] as const) {
      db.prepare('UPDATE chat_threads SET opening_trace_json=? WHERE id=?').run(
        JSON.stringify({
          anchorKind: 'quote',
          physicalPage,
          layerType: 'native',
          quote: 'Missing source',
          startOffset: 0,
          endOffset: 14,
        }),
        thread.id,
      );
      await check(
        'POST',
        `/v1/chat/threads/${thread.id}/save-insight`,
        '/v1/chat/threads/:threadId/save-insight',
        { messageId: message } satisfies SaveInsightRequest,
        422,
        code,
      );
    }

    const { job: prep } = await api<TriggerBookPrepResponse>(
      `books/${book.id}/prep/structure`,
      undefined,
      'POST',
      202,
    );
    const canceled = await api<JobResponse>(
      `jobs/${prep.id}/cancel`,
      undefined,
      'POST',
    );
    expect(canceled.job).toMatchObject({ id: prep.id, status: 'canceled' });
    const retry = (status: number, code: string) =>
      check(
        'POST',
        buildJobRetryRoute(prep.id),
        '/v1/jobs/:jobId/retry',
        undefined,
        status,
        code,
      );
    await api(`books/${book.id}`, { allowOutboundContent: false }, 'PATCH');
    expect(await retry(403, 'FORBIDDEN')).toMatchObject({
      error: { reason: 'book_not_authorized' },
    });
    await api('settings/ai-enabled', { aiEnabled: false }, 'PATCH');
    expect(await retry(503, 'MODEL_UNAVAILABLE')).toMatchObject({
      error: { reason: 'ai_off' },
    });
    expect((await api<JobResponse>(`jobs/${prep.id}`)).job).toEqual(
      canceled.job,
    );
  });
  it('resolves catalogue wire types against the public shared AST in both directions', () => {
    const { exported } = publicWireTypes();
    const catalogue = extractMarkdownSection(
      readFileSync(CONTRACT_DOC_PATH, 'utf8'),
      '3. Complete Endpoint Catalogue',
      2,
    );
    const types = new Set(
      (
        catalogue +
        extractMarkdownSection(
          readFileSync(CONTRACT_DOC_PATH, 'utf8'),
          '4. Planned P3 endpoints',
          2,
        )
      ).match(
        /\b[A-Z][a-zA-Z]+(?:Request|Response|Record|Verdict|Payload|Settings|Event)\b/g,
      ),
    );
    for (const name of types) expect(exported.has(name), name).toBe(true);
    expect(
      [...types].filter((name) => /(Request|Response)$/.test(name)).sort(),
    ).toEqual(
      [...exported.keys()]
        .filter((name) => /(Request|Response)$/.test(name))
        .sort(),
    );
  });
  it('maintains bidirectional parity for shared routes, error codes, error categories, capability reason codes, and C7 limits', () => {
    expect(existsSync(CONTRACT_DOC_PATH)).toBe(true);
    const markdown = readFileSync(CONTRACT_DOC_PATH, 'utf8');
    expect(markdown).toContain(`\`${STRUCTURE_ANCHOR_INVALID}\``);
    for (const field of ['documentFacts', 'physicalPages', 'textLayerPages'])
      expect(markdown).toContain(`\`${field}\``);
    const progress = extractMarkdownSection(markdown, '3.4.2', 3);
    expect(progress).toContain('`visiblePageRanges`');
    expect(progress).toContain(
      `1–${MAX_VISIBLE_PAGE_RANGES} consecutive ranges`,
    );
    for (const field of [
      'physicalPage',
      'topRatio',
      'bottomRatio',
    ] satisfies (keyof VisiblePageRange)[])
      expect(progress).toContain(`\`${field}\``);
    const { normalizedPaths } = extractDocumentedEndpoints(markdown);

    const expectedSharedRoutes: readonly string[] = [
      ...Object.values(AUTH_PAIRING_API_ROUTES),
      PRIVACY_SETTINGS_API_ROUTES.privacySettings,
      ...Object.values(RETRIEVAL_API_ROUTES),
      buildWebSearchProviderRoute(':providerId'),
      buildWebSearchTestRoute(':providerId'),
      ...Object.values(REFLECTIVE_PREP_API_ROUTES),
      ...Object.values(CHAT_API_ROUTES),
      ...Object.values(COMPANION_API_ROUTES),
      buildSelectionQueryRoute(':bookId'),
      buildForkFreeChatRoute(':threadId'),
      buildBookStructureRoute(':bookId'),
      buildInferSubGenreRoute(':bookId'),
      buildEntryCardRoute(':bookId'),
      buildDismissEntryCardRoute(':bookId'),
      ...Object.values(API_ROUTES),
      ...Object.values(SYSTEM_TLS_API_ROUTES),
      ...Object.values(MODEL_API_ROUTES),
      `${API_ROUTES.authSessions}/:sessionId`,
      ...['', '/test', '/upstream-models', '/sync-capabilities'].map(
        (suffix) => `${MODEL_API_ROUTES.providers}/:providerId${suffix}`,
      ),
      `${MODEL_API_ROUTES.models}/:id`,
      `${MODEL_API_ROUTES.models}/:id/confirm-capabilities`,
      ...Object.values(COGNITIVE_API_ROUTES),
      ...Object.values(COGNITIVE_PREP_API_ROUTES),
      ...Object.values(COGNITIVE_SESSION_API_ROUTES),
      ...Object.values(GRAPH_API_ROUTES),
      ...Object.values(SYNTHESIS_API_ROUTES),
      ...Object.values(COGNITIVE_CHECKPOINT_API_ROUTES),
      ...Object.values(COGNITIVE_POST_API_ROUTES),
      ...Object.values(REVIEW_API_ROUTES),
      ...Object.values(QUIZ_API_ROUTES),
      buildReadingProgressRoute(':bookId'),
      buildLearningSessionsRoute(':bookId'),
      buildActiveSessionRoute(':bookId'),
      buildLearningSessionRoute(':sessionId'),
      ...[
        buildPreReadingRoute,
        buildChapterCheckpointsRoute,
        buildPostReadingRoute,
        buildPostReadingModeRoute,
        buildFreeRecallSubmitRoute,
        buildFreeRecallPreviewAdjustRoute,
        buildFreeRecallConfirmRoute,
        buildPostReadingStepRoute,
      ].map((build) => build(':bookId', ':chapterId')),
      ...[
        buildCheckpointDraftRoute,
        buildCheckpointHintRoute,
        buildCheckpointRescueRoute,
        buildCheckpointSubmitRoute,
        buildCheckpointPreviewAdjustRoute,
        buildCheckpointConfirmRoute,
      ].map((build) => build(':bookId', ':questionId')),
      buildBookPrepRoute(':bookId'),
      buildBookPrepRerunRoute(':bookId'),
      buildChapterPrepRerunRoute(':bookId', ':chapterId'),
      buildBookQaLanguageRoute(':bookId'),
      buildBookLearningRecordsRoute(':bookId'),
      ...Object.values(ACP_API_ROUTES),
      ...Object.entries(LIBRARY_API_ROUTES)
        .filter(([key]) => key !== 'jobs')
        .map(([, route]) => route),
      ...Object.values(OCR_API_ROUTES),
      ...Object.values(NOTE_API_ROUTES),
      buildBookRoute(':bookId'),
      buildBookPdfRoute(':bookId'),
      buildBookPagesRoute(':bookId'),
      buildBookChaptersRoute(':bookId'),
      buildBookChaptersRedetectRoute(':bookId'),
      buildBookChaptersReclassifyRoute(':bookId'),
      buildBookChaptersMergeRoute(':bookId'),
      buildBookCropMarginsRecomputeRoute(':bookId'),
      buildBookRestoreRoute(':bookId'),
      buildBookTrashRoute(':bookId'),
      buildBookOcrRoute(':bookId'),
      buildLocalModelTierRoute(':tier' as LocalPpocrTier),
      buildBookNotesRoute(':bookId'),
      buildJobRoute(':jobId'),
      buildJobEventsRoute(':jobId'),
      buildJobRetryRoute(':jobId'),
      buildJobCancelRoute(':jobId'),
      buildAcpProviderRoute(':providerId'),
      buildAcpAccountsRoute(':providerId'),
      buildAcpAccountRoute(':providerId', ':accountId'),
      buildAcpAccountActivateRoute(':providerId', ':accountId'),
      buildAcpAccountLoginStartRoute(':providerId', ':accountId'),
      buildAcpAccountLoginCompleteRoute(':providerId', ':accountId'),
      buildAcpAccountLoginVerifyExistingRoute(':providerId', ':accountId'),
      buildAcpAccountLogoutRoute(':providerId', ':accountId'),
      buildAcpAccountTestRoute(':providerId', ':accountId'),
      buildAcpAccountUsageRoute(':providerId', ':accountId'),
      buildAcpLoginStartRoute(':providerId'),
      buildAcpLoginCompleteRoute(':providerId'),
      buildAcpLoginVerifyExistingRoute(':providerId'),
      buildAcpLogoutRoute(':providerId'),
      buildAcpTestRoute(':providerId'),
      buildAcpRefreshModelsRoute(':providerId'),
      buildAcpUsageRoute(':providerId'),
      buildNoteRoute(':noteId'),
      buildNoteReanchorRoute(':noteId'),
      buildNoteUndoDeleteRoute(':noteId'),
      ...Object.values(OFFLINE_API_ROUTES),
      ...Object.values(BACKUP_API_ROUTES),
      ...Object.values(EXPORT_API_ROUTES),
    ];

    expect(new Set(expectedSharedRoutes.map(normalizeRouteShape))).toEqual(
      normalizedPaths,
    );

    // Bidirectional set equality for §2.2 ERROR_CATEGORIES
    const sec22 = extractMarkdownSection(
      markdown,
      '2.2 Closed Error Categories',
      3,
    );
    const docCategories = extractFirstColumnBacktickTokens(sec22);
    expect(new Set(docCategories).size).toBe(docCategories.length);
    expect([...docCategories].sort()).toEqual([...ERROR_CATEGORIES].sort());

    // Bidirectional set equality for §2.3 API_ERROR_CODES
    const sec23 = extractMarkdownSection(markdown, '2.3 Closed Error Codes', 3);
    const docErrorCodes = extractFirstColumnBacktickTokens(sec23);
    expect(new Set(docErrorCodes).size).toBe(docErrorCodes.length);
    expect([...docErrorCodes].sort()).toEqual([...API_ERROR_CODES].sort());

    // Bidirectional set equality for §2.4 CAPABILITY_REASON_CODES
    const sec24 = extractMarkdownSection(
      markdown,
      '2.4 Capability Reason Codes',
      3,
    );
    const docReasonCodes = extractFirstColumnBacktickTokens(sec24);
    expect(new Set(docReasonCodes).size).toBe(docReasonCodes.length);
    expect([...docReasonCodes].sort()).toEqual(
      [...CAPABILITY_REASON_CODES].sort(),
    );

    // JSON.parse deep equality for DEFAULT_CAPABILITY_LIMITS in §2.4
    const jsonBlockMatch = /```json\s*([\s\S]*?)```/.exec(sec24);
    expect(
      jsonBlockMatch,
      'Expected ```json limits block in §2.4',
    ).not.toBeNull();
    const parsedLimits: unknown = JSON.parse(jsonBlockMatch![1]!);
    expect(parsedLimits).toEqual(DEFAULT_CAPABILITY_LIMITS);
  });

  it('extracts routes via TypeScript AST across every *-router.ts file with zero undocumented or ghost routes', () => {
    const markdown = readFileSync(CONTRACT_DOC_PATH, 'utf8');
    const { normalizedPaths: docPaths, methodRoutes } =
      extractDocumentedEndpoints(markdown);
    const { allPaths: routerPaths, perFilePaths } =
      extractRouterPathsFromSource(methodRoutes);

    expect(perFilePaths.size).toBeGreaterThanOrEqual(15);
    expect(routerPaths.has('/v1/books/:param/prep')).toBe(true);
    expect(routerPaths.has(NOTE_API_ROUTES.notes)).toBe(true);
    for (const [filename, routes] of perFilePaths) {
      expect(
        routes.size,
        `Router file ${filename} yielded 0 routes in AST scan`,
      ).toBeGreaterThan(0);
    }

    const undocumented = [...routerPaths]
      .filter((path) => !docPaths.has(path))
      .sort();
    const ghostDocumented = [...docPaths]
      .filter((path) => !routerPaths.has(path))
      .sort();

    expect(undocumented).toEqual([]);
    expect(ghostDocumented).toEqual([]);
  });

  it('reports the closed seven-value capability matrix across reflective and cognitive books', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qiandu-policy-'));
    tempDirs.push(root);
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: root,
      webDistDir: join(root, 'web'),
      authMode: 'password',
    });
    activeServers.push(server);
    const { url } = await server.start();
    const setup = await fetch(url + API_ROUTES.authSetup, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: crypto.randomUUID() }),
    });
    expect(setup.status).toBe(201);
    const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
    const upload = await fetch(
      `${url}/v1/books?readingMode=reflective&allowOutboundContent=false`,
      {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/pdf',
          'x-filename': 'Policy.pdf',
        },
        body: Uint8Array.from(
          buildValidPdfFixture({
            pages: [{ lines: [{ text: 'Policy test.', y: 700 }] }],
          }),
        ),
      },
    );
    expect(upload.status).toBe(201);
    const { book, job } = (await upload.json()) as UploadBookResponse;
    await (
      await fetch(url + buildJobEventsRoute(job!.id), { headers: { cookie } })
    ).text();
    async function change(path: string, body: unknown, method = 'POST') {
      const response = await fetch(url + path, {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      expect(response.ok, JSON.stringify(result)).toBe(true);
      return result;
    }
    const seen = new Set<CapabilityReasonCode>();
    const enabled = { available: true, reason: null };
    const disabled = { available: false, reason: 'feature_disabled' };
    const missing = { available: false, reason: 'provider_not_configured' };
    async function readFeatures() {
      const response = await fetch(`${url}/v1/capabilities?bookId=${book.id}`, {
        headers: { cookie },
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as CapabilitiesResponse).features;
    }
    let reflectiveMode = true;
    async function verify(reason: CapabilityReasonCode | null) {
      const response = await fetch(`${url}/v1/capabilities?bookId=${book.id}`, {
        headers: reason === 'auth_missing' ? {} : { cookie },
      });
      expect(response.status).toBe(200);
      const { features } = (await response.json()) as CapabilitiesResponse;
      expect(features.prep).toEqual({ available: reason === null, reason });
      expect(features.checkpoint).toEqual(
        reflectiveMode && reason === null
          ? { available: false, reason: 'feature_disabled' }
          : { available: reason === null, reason },
      );
      if (reason) {
        const gate = {
          available: false,
          reason:
            reason === 'book_not_authorized'
              ? 'provider_not_configured'
              : reason,
        };
        expect(features.freeChat).toEqual({
          ...gate,
          sub: {
            noteSearch: gate,
            semanticSearch: gate,
            webSearch: gate,
            pageControl: gate,
          },
        });
        expect(features.annotateClassify).toEqual(
          reason === 'ai_off' || reason === 'auth_missing' ? gate : disabled,
        );
      }
      if (reason) seen.add(reason);
    }
    await change(API_ROUTES.settingsAiEnabled, { aiEnabled: false }, 'PATCH');
    await verify('auth_missing');
    await verify('ai_off');
    await change(API_ROUTES.settingsAiEnabled, { aiEnabled: true }, 'PATCH');
    await verify('book_not_authorized');
    await change(
      buildBookRoute(book.id),
      { allowOutboundContent: true },
      'PATCH',
    );
    await verify('provider_not_configured');
    await change('/v1/acp/providers', {
      id: 'mock',
      driver: 'agy',
      displayName: 'Mock',
      command: process.execPath,
      args: [join(import.meta.dirname, 'mock-acp-cli.mjs'), 'acp'],
    });
    await verify('acp_auth_required');
    await change('/v1/providers', {
      id: 'loop',
      displayName: 'Loop',
      defaultProtocol: 'openai-chat',
      baseUrl: url,
    });
    const { model } = (await change('/v1/models', {
      providerId: 'loop',
      modelId: 'policy',
    })) as { model: { id: string } };
    await verify('model_unavailable');
    await change(
      `/v1/models/${encodeURIComponent(model.id)}/confirm-capabilities`,
      { contextWindow: 64000, maxOutput: 8192, enable: true },
    );
    const reflectiveGateResponse = await fetch(
      `${url}/v1/capabilities?bookId=${book.id}`,
      { headers: { cookie } },
    );
    const reflectiveGateFeatures = (
      (await reflectiveGateResponse.json()) as CapabilitiesResponse
    ).features;
    expect(reflectiveGateFeatures.prep).toEqual({
      available: true,
      reason: null,
    });
    expect(reflectiveGateFeatures.checkpoint).toEqual({
      available: false,
      reason: 'feature_disabled',
    });
    seen.add('feature_disabled');
    expect(reflectiveGateFeatures.annotateClassify).toEqual(disabled);
    expect(reflectiveGateFeatures.freeChat).toEqual({
      ...enabled,
      sub: {
        noteSearch: disabled,
        semanticSearch: missing,
        webSearch: missing,
        pageControl: enabled,
      },
    });
    await change(
      '/v1/settings/privacy',
      { allowAiReadNotes: true, autoClassifyNotes: true },
      'PATCH',
    );
    expect((await readFeatures()).annotateClassify).toEqual({
      available: false,
      reason: 'model_unavailable',
    });
    await change(
      '/v1/models/routing-defaults',
      { slots: [{ tier: 'fast', catalogModelId: model.id }] },
      'PUT',
    );
    expect((await readFeatures()).annotateClassify).toEqual(enabled);
    await change('/v1/settings/privacy', { autoClassifyNotes: false }, 'PATCH');
    expect(await readFeatures()).toMatchObject({
      annotateClassify: disabled,
      freeChat: { sub: { noteSearch: enabled } },
    });
    await change('/v1/settings/privacy', { autoClassifyNotes: true }, 'PATCH');
    await change(
      buildBookRoute(book.id),
      { readingMode: 'cognitive' },
      'PATCH',
    );
    reflectiveMode = false;
    await verify(null);
    await change(
      buildBookRoute(book.id),
      { readingMode: 'reflective' },
      'PATCH',
    );
    const reflectiveCapsRes = await fetch(
      `${url}/v1/capabilities?bookId=${book.id}`,
      { headers: { cookie } },
    );
    const reflectiveFeatures = (
      (await reflectiveCapsRes.json()) as CapabilitiesResponse
    ).features;
    expect(reflectiveFeatures.prep).toEqual({ available: true, reason: null });
    expect(reflectiveFeatures.checkpoint).toEqual({
      available: false,
      reason: 'feature_disabled',
    });
    expect(seen).toEqual(new Set(CAPABILITY_REASON_CODES));

    const allFeatures = [
      reflectiveFeatures.ocr,
      reflectiveFeatures.prep,
      reflectiveFeatures.checkpoint,
      reflectiveFeatures.annotateClassify,
      reflectiveFeatures.review,
      reflectiveFeatures.freeChat,
      reflectiveFeatures.freeChat.sub.noteSearch,
      reflectiveFeatures.freeChat.sub.semanticSearch,
      reflectiveFeatures.freeChat.sub.webSearch,
      reflectiveFeatures.freeChat.sub.pageControl,
    ];
    for (const feature of allFeatures) {
      expect(feature.reason === null).toBe(feature.available);
      if (feature.reason !== null && feature.reason !== undefined)
        expect(CAPABILITY_REASON_CODES).toContain(feature.reason);
    }

    await change(
      buildBookRoute(book.id),
      { allowOutboundContent: false },
      'PATCH',
    );
    const unauthorizedFeatures = await readFeatures();
    expect(unauthorizedFeatures.prep).toEqual({
      available: false,
      reason: 'book_not_authorized',
    });
    expect(unauthorizedFeatures.annotateClassify).toEqual({
      available: false,
      reason: 'book_not_authorized',
    });
    expect(unauthorizedFeatures.freeChat.available).toBe(true);
    expect(unauthorizedFeatures.freeChat.sub.noteSearch).toEqual({
      available: true,
      reason: null,
    });
    await change('/v1/settings/privacy', { allowAiReadNotes: false }, 'PATCH');
    expect(await readFeatures()).toMatchObject({
      annotateClassify: disabled,
      freeChat: {
        ...enabled,
        sub: { noteSearch: disabled, pageControl: enabled },
      },
    });
  });

  it('enforces exact 1-to-1 (method, path) parity on the live HTTP server, HEAD rules, and rejects ghost sub-routes', async () => {
    const markdown = readFileSync(CONTRACT_DOC_PATH, 'utf8');
    const { methodRoutes, methodPathKeys } =
      extractDocumentedEndpoints(markdown);
    expect(methodRoutes.length).toBeGreaterThanOrEqual(128);

    const workDir = mkdtempSync(join(tmpdir(), 'qiandu-parity-'));
    tempDirs.push(workDir);
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(workDir, 'data'),
      webDistDir: join(workDir, 'web-dist'),
      authMode: 'none',
    });
    activeServers.push(server);
    const addr = await server.start();

    const uniqueByNormalized = new Map<string, string>();
    const documentedGetPaths = new Set<string>();
    for (const entry of methodRoutes) {
      if (!uniqueByNormalized.has(entry.normalizedPath)) {
        uniqueByNormalized.set(entry.normalizedPath, entry.path);
      }
      if (entry.method === 'GET') {
        documentedGetPaths.add(entry.normalizedPath);
      }
    }

    const liveMethodPathKeys = new Set<string>();
    const { requiredFields } = publicWireTypes();

    for (const [normalizedPath, templatePath] of uniqueByNormalized) {
      const concretePath = templatePath.replace(/:[A-Za-z0-9_]+/g, 'probe-id');

      for (const method of STANDARD_HTTP_METHODS) {
        const hasBody =
          method === 'POST' || method === 'PUT' || method === 'PATCH';
        const res = await fetch(`${addr.url}${concretePath}`, {
          method,
          headers: hasBody ? { 'content-type': 'text/plain' } : undefined,
          body: hasBody ? 'probe' : undefined,
        });
        const text = await res.text();
        const endpoint = methodRoutes.find(
          (entry) =>
            entry.normalizedPath === normalizedPath && entry.method === method,
        );
        const key = `${method} ${templatePath}`;
        expect(res.status, key).toBeLessThan(500);
        if (res.ok) {
          expect(endpoint?.success, key).toContain(`\`${res.status}\``);
          const named = /^`2\d\d` `([A-Z]\w+)`/.exec(endpoint!.success)?.[1];
          if (
            named &&
            res.headers.get('content-type')?.includes('application/json')
          ) {
            const fields = requiredFields(named);
            expect(fields.length, `${key} ${named}`).toBeGreaterThan(0);
            expect(Object.keys(JSON.parse(text)), `${key} ${named}`).toEqual(
              expect.arrayContaining(fields),
            );
          }
        } else {
          const { error } = JSON.parse(text);
          expect(API_ERROR_CODES, key).toContain(error.code);
          expect(ERROR_CATEGORIES, key).toContain(error.category);
          expect(error, key).toMatchObject({
            message: expect.any(String),
            retryable: expect.any(Boolean),
          });
          if (endpoint && !GLOBAL_ERRORS.has(`${res.status} ${error.code}`))
            assertDomainError(
              method,
              templatePath,
              res.status,
              error.code,
              endpoint.errors,
            );
        }
        expect(
          text,
          `Documented route ${method} ${templatePath} returned Unknown API route`,
        ).not.toContain('Unknown API route:');

        if (res.status !== 405) {
          liveMethodPathKeys.add(`${method} ${normalizedPath}`);
        }
      }

      // Verify HEAD rules: supported on every GET route except GET /v1/jobs/:jobId/events (SSE -> 405).
      const headRes = await fetch(`${addr.url}${concretePath}`, {
        method: 'HEAD',
      });
      const headText = await headRes.text();
      expect(headText).toBe('');

      const shouldAllowHead =
        documentedGetPaths.has(normalizedPath) &&
        normalizedPath !== '/v1/jobs/:param/events';
      if (shouldAllowHead) {
        expect(
          headRes.status,
          `HEAD ${templatePath} should be allowed (not 405)`,
        ).not.toBe(405);
      } else {
        expect(headRes.status, `HEAD ${templatePath} should return 405`).toBe(
          405,
        );
      }
    }

    // Exact 1-to-1 (method, normalizedPath) set equality between live server and docs §3.
    const undocumentedLive = [...liveMethodPathKeys]
      .filter((key) => !methodPathKeys.has(key))
      .sort();
    const unmountedDocumented = [...methodPathKeys]
      .filter((key) => !liveMethodPathKeys.has(key))
      .sort();
    expect(undocumentedLive).toEqual([]);
    expect(unmountedDocumented).toEqual([]);

    // Ghost sub-routes must never slip through (must return 404 "Unknown API route:").
    const ghostSubRoutes = [
      '/v1/acp/providers/ghost/nonexistent',
      '/v1/acp/providers/ghost/login/nonexistent',
      '/v1/models/ghost/nonexistent',
      '/v1/models/ghost/nonexistent/confirm-capabilities',
      '/v1/providers/ghost/nonexistent',
      '/v1/books/ghost/nonexistent',
      '/v1/books/ghost/prep/nonexistent',
      '/v1/books/ghost/chapters/ch/prep/nonexistent',
      '/v1/books/ghost/chapters/ch/post-reading/nonexistent',
      '/v1/books/ghost/checkpoints/q/nonexistent',
      '/v1/sessions/ghost/nonexistent',
      '/v1/settings/nonexistent',
      '/v1/jobs/ghost/nonexistent',
      '/v1/notes/ghost/nonexistent',
    ];
    for (const ghostPath of ghostSubRoutes) {
      for (const method of ['GET', 'POST', 'OPTIONS'] as const) {
        const res = await fetch(`${addr.url}${ghostPath}`, { method });
        const text = await res.text();
        expect(
          res.status,
          `Ghost route ${method} ${ghostPath} must return 404 (got ${res.status}: ${text})`,
        ).toBe(404);
        expect(text).toContain('Unknown API route:');
      }
    }
  });
});
