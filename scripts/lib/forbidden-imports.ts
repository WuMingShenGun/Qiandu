import { builtinModules } from 'node:module';

export const NODE_BUILTIN_NAMES: readonly string[] = Array.from(
  new Set(builtinModules.map((mod) => mod.replace(/^node:/, ''))),
);

export const FORBIDDEN_WEB_PACKAGES: readonly string[] = [
  'electron',
  'better-sqlite3',
  'sqlite3',
  'sql.js',
  'pg',
  'mysql',
  'mysql2',
  'mongodb',
  'prisma',
  'drizzle-orm',
  'knex',
  'typeorm',
  'sequelize',
  '@qiandu/server',
];

export const FORBIDDEN_WEB_PREFIXES: readonly string[] = [
  'node:',
  '@electron/',
  'electron-',
  '@prisma/',
  '@qiandu/server/',
];

export const ESLINT_FORBIDDEN_WEB_PATTERNS: readonly string[] = [
  'node:*',
  'electron',
  'electron/*',
  '@electron/*',
  'electron-*',
  'better-sqlite3',
  'sqlite3',
  'sql.js',
  'pg',
  'mysql',
  'mysql2',
  'mongodb',
  'prisma',
  '@prisma/*',
  'drizzle-orm',
  'knex',
  'typeorm',
  'sequelize',
  '@qiandu/server',
  '@qiandu/server/*',
  '**/apps/server/**',
  ...NODE_BUILTIN_NAMES,
];
