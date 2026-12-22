import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { MASTER_KEY_BYTES } from './master-key.ts';

const ALGORITHM = 'aes-256-gcm';
const ENVELOPE_VERSION = 'v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export class SecretDecryptionError extends Error {
  constructor(message = 'Failed to decrypt secret payload.') {
    super(message);
    this.name = 'SecretDecryptionError';
  }
}

export interface SecretCipher {
  encrypt(plaintext: string, aad?: string): string;
  decrypt(envelope: string, aad?: string): string;
  encryptRecord(
    entries: Readonly<Record<string, string>>,
    contextPrefix?: string,
  ): Record<string, string>;
  decryptRecord(
    entries: Readonly<Record<string, string>>,
    contextPrefix?: string,
  ): Record<string, string>;
}

function assertMasterKey(masterKey: Buffer): void {
  if (!Buffer.isBuffer(masterKey) || masterKey.byteLength !== MASTER_KEY_BYTES) {
    throw new Error(
      `Master key must be a ${MASTER_KEY_BYTES}-byte Buffer for AES-256-GCM.`,
    );
  }
}

export function encryptSecret(
  plaintext: string,
  masterKey: Buffer,
  aad?: string,
): string {
  assertMasterKey(masterKey);

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, masterKey, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  if (aad !== undefined) {
    cipher.setAAD(Buffer.from(aad, 'utf8'));
  }

  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return [
    ENVELOPE_VERSION,
    iv.toString('base64url'),
    authTag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join(':');
}

export function decryptSecret(
  envelope: string,
  masterKey: Buffer,
  aad?: string,
): string {
  assertMasterKey(masterKey);

  const parts = envelope.split(':');
  if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION) {
    throw new SecretDecryptionError('Unsupported or malformed secret envelope.');
  }

  const iv = Buffer.from(parts[1]!, 'base64url');
  const authTag = Buffer.from(parts[2]!, 'base64url');
  const ciphertext = Buffer.from(parts[3]!, 'base64url');

  if (iv.byteLength !== IV_BYTES || authTag.byteLength !== AUTH_TAG_BYTES) {
    throw new SecretDecryptionError('Malformed secret envelope parameters.');
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, masterKey, iv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    if (aad !== undefined) {
      decipher.setAAD(Buffer.from(aad, 'utf8'));
    }
    decipher.setAuthTag(authTag);

    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return plaintext.toString('utf8');
  } catch {
    throw new SecretDecryptionError(
      'Failed to authenticate or decrypt secret envelope.',
    );
  }
}

export function createSecretCipher(masterKey: Buffer): SecretCipher {
  assertMasterKey(masterKey);
  const keyCopy = Buffer.from(masterKey);

  return {
    encrypt(plaintext: string, aad?: string): string {
      return encryptSecret(plaintext, keyCopy, aad);
    },
    decrypt(envelope: string, aad?: string): string {
      return decryptSecret(envelope, keyCopy, aad);
    },
    encryptRecord(
      entries: Readonly<Record<string, string>>,
      contextPrefix = 'record',
    ): Record<string, string> {
      const result: Record<string, string> = {};
      for (const [entryKey, value] of Object.entries(entries)) {
        result[entryKey] = encryptSecret(
          value,
          keyCopy,
          `${contextPrefix}:${entryKey}`,
        );
      }
      return result;
    },
    decryptRecord(
      entries: Readonly<Record<string, string>>,
      contextPrefix = 'record',
    ): Record<string, string> {
      const result: Record<string, string> = {};
      for (const [entryKey, envelope] of Object.entries(entries)) {
        result[entryKey] = decryptSecret(
          envelope,
          keyCopy,
          `${contextPrefix}:${entryKey}`,
        );
      }
      return result;
    },
  };
}
