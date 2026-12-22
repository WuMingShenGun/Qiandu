export const REDACTED_PLACEHOLDER = '[REDACTED]' as const;

export interface SecretRedactor {
  register(secret: string | undefined | null): void;
  redact(text: string): string;
  redactKnownSecrets(text: string): string;
  redactError(error: unknown): string;
}

const MIN_KNOWN_SECRET_LENGTH = 4;

const SECRET_FIELD_NAMES =
  '(?:api[_-]?key|ocr[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|master[_-]?key|session[_-]?token|reset[_-]?token|token|password|newPassword|currentPassword)';

const REDACTION_PATTERNS: ReadonlyArray<{
  readonly regex: RegExp;
  readonly replacement: string;
}> = [
  // Credentials embedded in proxy/service URLs (scheme://user:pass@host or scheme://token@host)
  {
    regex: /([a-z][a-z0-9+.-]*:\/\/)([^/\s"'@]+)(@)/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}$3`,
  },
  // Bearer tokens in headers or logs
  {
    regex: /(\bBearer\s+)([^\s"',;]+)/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
  // Explicit session cookie value (preserve neighboring cookies like theme=warm)
  {
    regex: /(\bqiandu_session=)([^;\s"',]+)/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
  // Header-style API keys & authorization values
  {
    regex:
      /(\b(?:x-api-key|api-key|x-goog-api-key|proxy-authorization|authorization)\s*[:=]\s*(?:Bearer\s+)?)([^\r\n"',;]+)/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
  // Double-quoted JSON/kv secret fields (preserves quotes, redacts full multi-word values)
  {
    regex: new RegExp(
      `(["']?\\b${SECRET_FIELD_NAMES}["']?\\s*[:=]\\s*")((?:\\\\.|[^"\\\\])*)(")`,
      'gi',
    ),
    replacement: `$1${REDACTED_PLACEHOLDER}$3`,
  },
  // Single-quoted kv secret fields (preserves quotes, redacts full multi-word values)
  {
    regex: new RegExp(
      `(["']?\\b${SECRET_FIELD_NAMES}["']?\\s*[:=]\\s*')((?:\\\\.|[^'\\\\])*)(')`,
      'gi',
    ),
    replacement: `$1${REDACTED_PLACEHOLDER}$3`,
  },
  // Unquoted query/env secret fields
  {
    regex: new RegExp(
      `(["']?\\b${SECRET_FIELD_NAMES}["']?\\s*[:=]\\s*)([^\\s"',;&}]+)`,
      'gi',
    ),
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
  // OpenAI / Anthropic / Stripe-like sk-* keys
  {
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // Google / Gemini AIza* keys
  {
    regex: /\bAIza[0-9A-Za-z_-]{16,}\b/g,
    replacement: REDACTED_PLACEHOLDER,
  },
];

export function maskSecretTail4(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 4) {
    return '****';
  }
  return `****${trimmed.slice(-4)}`;
}

function redactKnownSecrets(
  text: string,
  knownSecrets?: Iterable<string>,
): string {
  let output = text;

  if (knownSecrets !== undefined) {
    const candidates = new Set<string>();
    for (const secret of knownSecrets) {
      if (secret.length >= MIN_KNOWN_SECRET_LENGTH) {
        candidates.add(secret);
        const encoded = encodeURIComponent(secret);
        if (encoded !== secret && encoded.length >= MIN_KNOWN_SECRET_LENGTH) {
          candidates.add(encoded);
        }
      }
    }

    const sorted = Array.from(candidates).sort((a, b) => b.length - a.length);
    for (const candidate of sorted) {
      if (output.includes(candidate)) {
        output = output.split(candidate).join(REDACTED_PLACEHOLDER);
      }
    }
  }

  return output;
}

export function redactSecrets(
  text: string,
  knownSecrets?: Iterable<string>,
): string {
  let output = redactKnownSecrets(text, knownSecrets);

  for (const rule of REDACTION_PATTERNS) {
    output = output.replace(rule.regex, rule.replacement);
  }

  return output;
}

export function createSecretRedactor(
  initialSecrets?: Iterable<string>,
): SecretRedactor {
  const registry = new Set<string>();

  function register(secret: string | undefined | null): void {
    if (typeof secret === 'string' && secret.length >= MIN_KNOWN_SECRET_LENGTH) {
      registry.add(secret);
    }
  }

  if (initialSecrets !== undefined) {
    for (const secret of initialSecrets) {
      register(secret);
    }
  }

  return {
    register,
    redact(text: string): string {
      return redactSecrets(text, registry);
    },
    redactKnownSecrets(text: string): string {
      return redactKnownSecrets(text, registry);
    },
    redactError(error: unknown): string {
      const raw =
        error instanceof Error ? error.message : String(error ?? 'Unknown error');
      return redactSecrets(raw, registry);
    },
  };
}
