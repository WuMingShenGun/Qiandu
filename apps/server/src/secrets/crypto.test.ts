import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SecretDecryptionError,
  createSecretCipher,
  decryptSecret,
  encryptSecret,
} from './crypto.ts';

describe('AEAD secret encryption (aes-256-gcm v1)', () => {
  it('encrypts and decrypts secrets into versioned v1 envelopes with random 12-byte IVs', () => {
    const key = randomBytes(32);
    const plaintext = 'sk-proj-secret-api-key-9876543210';

    const envelopeA = encryptSecret(plaintext, key);
    const envelopeB = encryptSecret(plaintext, key);

    expect(envelopeA.startsWith('v1:')).toBe(true);
    expect(envelopeB.startsWith('v1:')).toBe(true);
    expect(envelopeA).not.toBe(envelopeB);
    expect(envelopeA).not.toContain(plaintext);

    const parts = envelopeA.split(':');
    expect(parts).toHaveLength(4);
    expect(Buffer.from(parts[1]!, 'base64url').byteLength).toBe(12);
    expect(Buffer.from(parts[2]!, 'base64url').byteLength).toBe(16);

    expect(decryptSecret(envelopeA, key)).toBe(plaintext);
    expect(decryptSecret(envelopeB, key)).toBe(plaintext);
    expect(decryptSecret(encryptSecret('', key), key)).toBe('');
    expect(decryptSecret(encryptSecret('中文密钥内容-🔑', key), key)).toBe(
      '中文密钥内容-🔑',
    );
  });

  it('enforces AAD binding and rejects tampered envelopes or wrong master keys', () => {
    const keyA = randomBytes(32);
    const keyB = randomBytes(32);
    const plaintext = 'AIzaSyTestSecretKeyValue1234567890';

    const envelope = encryptSecret(plaintext, keyA, 'provider:ocr:key');
    expect(decryptSecret(envelope, keyA, 'provider:ocr:key')).toBe(plaintext);

    // Wrong AAD or missing AAD must fail.
    expect(() => decryptSecret(envelope, keyA, 'provider:other')).toThrow(
      SecretDecryptionError,
    );
    expect(() => decryptSecret(envelope, keyA)).toThrow(SecretDecryptionError);

    // Wrong master key must fail.
    expect(() => decryptSecret(envelope, keyB, 'provider:ocr:key')).toThrow(
      SecretDecryptionError,
    );

    // Tampered ciphertext must fail.
    const [ver, iv, tag, ct] = envelope.split(':') as [string, string, string, string];
    const ctBuf = Buffer.from(ct, 'base64url');
    ctBuf[0] = (ctBuf[0] ?? 0) ^ 0xff;
    const tamperedCt = `${ver}:${iv}:${tag}:${ctBuf.toString('base64url')}`;
    expect(() => decryptSecret(tamperedCt, keyA, 'provider:ocr:key')).toThrow(
      SecretDecryptionError,
    );

    // Unknown version must fail.
    expect(() =>
      decryptSecret(`v2:${iv}:${tag}:${ct}`, keyA, 'provider:ocr:key'),
    ).toThrow(SecretDecryptionError);

    // Malformed envelope error never leaks input secrets.
    try {
      decryptSecret(`bad:${plaintext}`, keyA);
    } catch (error) {
      expect(error).toBeInstanceOf(SecretDecryptionError);
      expect((error as Error).message).not.toContain(plaintext);
    }
  });

  it('supports structured acp.env record encryption via createSecretCipher', () => {
    const key = randomBytes(32);
    const cipher = createSecretCipher(key);

    const envInput = {
      GEMINI_API_KEY: 'AIzaSyFakeSecretValue0123456789abc',
      OPENAI_API_KEY: 'sk-test-1234567890abcdef',
    };

    const encrypted = cipher.encryptRecord(envInput, 'acp:env');
    expect(encrypted.GEMINI_API_KEY).toMatch(/^v1:/);
    expect(encrypted.GEMINI_API_KEY).not.toContain(envInput.GEMINI_API_KEY);
    expect(encrypted.OPENAI_API_KEY).toMatch(/^v1:/);

    expect(cipher.decryptRecord(encrypted, 'acp:env')).toEqual(envInput);

    // Cross-field transplant must fail because each key binds its own AAD context.
    expect(() =>
      cipher.decryptRecord(
        {
          GEMINI_API_KEY: encrypted.OPENAI_API_KEY!,
          OPENAI_API_KEY: encrypted.GEMINI_API_KEY!,
        },
        'acp:env',
      ),
    ).toThrow(SecretDecryptionError);
  });
});
