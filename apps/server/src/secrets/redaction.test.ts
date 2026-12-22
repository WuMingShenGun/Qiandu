import { describe, expect, it } from 'vitest';
import {
  REDACTED_PLACEHOLDER,
  createSecretRedactor,
  maskSecretTail4,
  redactSecrets,
} from './redaction.ts';

describe('secret masking and redaction', () => {
  it('masks secrets to tail 4 characters and completely masks short values', () => {
    expect(maskSecretTail4('')).toBe('****');
    expect(maskSecretTail4('abc')).toBe('****');
    expect(maskSecretTail4('1234')).toBe('****');
    expect(maskSecretTail4('12345')).toBe('****2345');
    expect(maskSecretTail4('sk-proj-secret1234abcd')).toBe('****abcd');
  });

  it('strips Bearer tokens, API-Key headers, sk-* / AIza* keys, session cookies, and known secrets', () => {
    const customSecret = 'my-custom+provider/secret=token99';
    const rawLog = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'x-api-key: raw-header-secret-7788',
      'api-key=another-header-secret',
      'openai=sk-proj-abc123456789XYZ000',
      'anthropic=sk-ant-api03-abcdef1234567890',
      'gemini=AIzaSyD-1234567890abcdefGHIJKL',
      'Cookie: qiandu_session=rawSessionTokenValue12345; theme=warm',
      `upstream failed with ${customSecret} and url=${encodeURIComponent(customSecret)}`,
    ].join('\n');

    const redacted = redactSecrets(rawLog, [customSecret]);

    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).not.toContain('raw-header-secret-7788');
    expect(redacted).not.toContain('another-header-secret');
    expect(redacted).not.toContain('sk-proj-abc123456789XYZ000');
    expect(redacted).not.toContain('sk-ant-api03-abcdef1234567890');
    expect(redacted).not.toContain('AIzaSyD-1234567890abcdefGHIJKL');
    expect(redacted).not.toContain('rawSessionTokenValue12345');
    expect(redacted).not.toContain(customSecret);
    expect(redacted).not.toContain(encodeURIComponent(customSecret));
    expect(redacted).toContain(REDACTED_PLACEHOLDER);
    expect(redacted).toContain('theme=warm');
  });

  it('supports incremental runtime secret registration via createSecretRedactor', () => {
    const redactor = createSecretRedactor();
    const runtimeSecret = 'qiandu-master-secret-99887766';
    redactor.register(runtimeSecret);

    const error = new Error(
      `Upstream call failed with Bearer tok_998877 and secret ${runtimeSecret}`,
    );
    const safeMessage = redactor.redactError(error);

    expect(safeMessage).not.toContain('tok_998877');
    expect(safeMessage).not.toContain(runtimeSecret);
    expect(safeMessage).toContain(REDACTED_PLACEHOLDER);
  });

  it('redacts multi-word quoted passphrases, token/ocrKey fields, and proxy URLs with credentials', () => {
    const raw = [
      '{"password":"correct horse battery staple","username":"owner"}',
      "{'newPassword': 'my multi word passphrase'}",
      '{"ocrKey":"ocr-secret-value 1234","token":"opaque tok value"}',
      'proxy=http://alice:super-secret-pass@proxy.example.com:8080/v1',
      'socks5://reader:pa55word@203.0.113.5:1080',
      'normalUrl=https://example.com/books/123',
    ].join('\n');

    const redacted = redactSecrets(raw);

    expect(redacted).not.toContain('correct horse');
    expect(redacted).not.toContain('battery staple');
    expect(redacted).not.toContain('multi word passphrase');
    expect(redacted).not.toContain('ocr-secret-value');
    expect(redacted).not.toContain('1234');
    expect(redacted).not.toContain('opaque tok value');
    expect(redacted).not.toContain('super-secret-pass');
    expect(redacted).not.toContain('pa55word');
    expect(redacted).toContain('"username":"owner"');
    expect(redacted).toContain('proxy.example.com:8080/v1');
    expect(redacted).toContain('203.0.113.5:1080');
    expect(redacted).toContain('normalUrl=https://example.com/books/123');
  });

  it('redacts ONLY registered secret values in redactKnownSecrets without mangling benign prose like password= or token:', () => {
    const knownKey = 'sk-registered-live-key-4321';
    const redactor = createSecretRedactor([knownKey]);

    const llmProse =
      `To configure auth, avoid hardcoding password=example123 or token: sample-token-value. Never expose ${knownKey}.`;

    const knownOnly = redactor.redactKnownSecrets(llmProse);
    expect(knownOnly).toContain('password=example123');
    expect(knownOnly).toContain('token: sample-token-value');
    expect(knownOnly).not.toContain(knownKey);
    expect(knownOnly).toContain(REDACTED_PLACEHOLDER);

    // Full redact still strips pattern-based secrets for errors/logs.
    const fullRedacted = redactor.redact(llmProse);
    expect(fullRedacted).not.toContain('example123');
    expect(fullRedacted).not.toContain('sample-token-value');
    expect(fullRedacted).not.toContain(knownKey);
  });
});
