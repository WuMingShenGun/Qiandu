import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;

interface Argon2HashOptions {
  readonly memory: number;
  readonly passes: number;
  readonly parallelism: number;
  readonly tagLength: number;
}

// OWASP-recommended Argon2id baseline (19 MiB, 2 iterations, 1 lane, 32-byte tag).
const DEFAULT_ARGON2_OPTIONS: Argon2HashOptions = {
  memory: 19456,
  passes: 2,
  parallelism: 1,
  tagLength: 32,
};

const SALT_BYTES = 16;
const PHC_PARAM_RE = /^m=(\d+),t=(\d+),p=(\d+)$/;

function deriveArgon2id(
  password: string,
  nonce: Buffer,
  options: Argon2HashOptions,
): Promise<Buffer> {
  return new Promise((resolveKey, rejectKey) => {
    argon2(
      'argon2id',
      {
        message: password,
        nonce,
        memory: options.memory,
        passes: options.passes,
        parallelism: options.parallelism,
        tagLength: options.tagLength,
      },
      (error, derivedKey) => {
        if (error !== null) {
          rejectKey(error);
          return;
        }
        resolveKey(derivedKey);
      },
    );
  });
}

function toBase64NoPad(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '');
}

export function validatePasswordPolicy(password: unknown): string | null {
  if (typeof password !== 'string') {
    return 'Password must be a string.';
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `Password must be at most ${MAX_PASSWORD_LENGTH} characters long.`;
  }
  return null;
}

export async function hashPassword(
  password: string,
  overrides?: Partial<Argon2HashOptions>,
): Promise<string> {
  const options: Argon2HashOptions = {
    memory: overrides?.memory ?? DEFAULT_ARGON2_OPTIONS.memory,
    passes: overrides?.passes ?? DEFAULT_ARGON2_OPTIONS.passes,
    parallelism: overrides?.parallelism ?? DEFAULT_ARGON2_OPTIONS.parallelism,
    tagLength: overrides?.tagLength ?? DEFAULT_ARGON2_OPTIONS.tagLength,
  };

  const salt = randomBytes(SALT_BYTES);
  const derived = await deriveArgon2id(password, salt, options);

  return `$argon2id$v=19$m=${options.memory},t=${options.passes},p=${options.parallelism}$${toBase64NoPad(salt)}$${toBase64NoPad(derived)}`;
}

export async function verifyPassword(
  password: string,
  encodedHash: string,
): Promise<boolean> {
  if (
    typeof password !== 'string' ||
    password.length === 0 ||
    password.length > MAX_PASSWORD_LENGTH
  ) {
    return false;
  }

  const parts = encodedHash.split('$');
  // Expected: ['', 'argon2id', 'v=19', 'm=...,t=...,p=...', '<salt>', '<hash>']
  if (
    parts.length !== 6 ||
    parts[0] !== '' ||
    parts[1] !== 'argon2id' ||
    parts[2] !== 'v=19'
  ) {
    return false;
  }

  const paramMatch = PHC_PARAM_RE.exec(parts[3]!);
  if (!paramMatch) {
    return false;
  }

  const memory = Number(paramMatch[1]);
  const passes = Number(paramMatch[2]);
  const parallelism = Number(paramMatch[3]);

  if (
    !Number.isInteger(memory) ||
    !Number.isInteger(passes) ||
    !Number.isInteger(parallelism) ||
    memory < 8 ||
    passes < 1 ||
    parallelism < 1
  ) {
    return false;
  }

  const salt = Buffer.from(parts[4]!, 'base64');
  const expected = Buffer.from(parts[5]!, 'base64');
  if (salt.byteLength < 8 || expected.byteLength < 16) {
    return false;
  }

  try {
    const computed = await deriveArgon2id(password, salt, {
      memory,
      passes,
      parallelism,
      tagLength: expected.byteLength,
    });
    if (computed.byteLength !== expected.byteLength) {
      return false;
    }
    return timingSafeEqual(computed, expected);
  } catch {
    return false;
  }
}
