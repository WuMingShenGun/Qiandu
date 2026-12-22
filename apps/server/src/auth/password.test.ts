import { describe, expect, it } from 'vitest';
import {
  hashPassword,
  validatePasswordPolicy,
  verifyPassword,
} from './password.ts';

describe('Node 24 built-in Argon2id password hashing', () => {
  it('hashes with Argon2id and random 16-byte salts, verifying with timingSafeEqual', async () => {
    const hashA = await hashPassword('warm-paper-reading-2026!');
    const hashB = await hashPassword('warm-paper-reading-2026!');

    expect(hashA).toMatch(
      /^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+={0,2}\$[A-Za-z0-9+/]+={0,2}$/,
    );
    expect(hashA).not.toBe(hashB);

    const parts = hashA.split('$');
    const saltBuf = Buffer.from(parts[4]!, 'base64');
    expect(saltBuf.byteLength).toBe(16);

    expect(await verifyPassword('warm-paper-reading-2026!', hashA)).toBe(true);
    expect(await verifyPassword('warm-paper-reading-2026!', hashB)).toBe(true);
    expect(await verifyPassword('wrong-password-2026!', hashA)).toBe(false);
    expect(await verifyPassword('', hashA)).toBe(false);
    expect(
      await verifyPassword('warm-paper-reading-2026!', 'not-a-phc-hash'),
    ).toBe(false);
  });

  it('enforces password policy bounds without silently trimming passphrases', () => {
    expect(validatePasswordPolicy('short7')).toMatch(/at least 8/i);
    expect(validatePasswordPolicy('a'.repeat(1025))).toMatch(/1024/);
    expect(validatePasswordPolicy('  eight  ')).toBeNull();
  });
});
