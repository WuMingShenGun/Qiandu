const REGION_DOT_PREFIX = /^(?:us|eu|apac|ap|jp|au|ca|global|in|sa|me|af)\./;
const VENDOR_DOT_PREFIX =
  /^(?:anthropic|google|openai|mistralai|meta|deepseek|minimax|xai|cohere)\./;
const TRAILING_DATE_OR_LATEST = /-(?:latest|\d{8}|\d{4}-\d{2}-\d{2})$/;
const TRAILING_BEDROCK_VERSION = /-v\d+$/;

/**
 * Normalizes provider route prefixes, regional/vendor dot prefixes,
 * date/bedrock suffixes, and case so HTTP and ACP model aliases resolve
 * against one canonical capability index.
 */
export function normalizeModelId(raw: string): string {
  let id = raw.trim().toLowerCase();
  if (!id) {
    return '';
  }

  const lastSlash = id.lastIndexOf('/');
  if (lastSlash >= 0) {
    id = id.slice(lastSlash + 1);
  }
  id = id.replace(/^~/, '');

  const colon = id.indexOf(':');
  if (colon >= 0) {
    id = id.slice(0, colon);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const pattern of [REGION_DOT_PREFIX, VENDOR_DOT_PREFIX]) {
      const next = id.replace(pattern, '');
      if (next !== id) {
        id = next;
        changed = true;
      }
    }
  }

  id = id.replace(TRAILING_BEDROCK_VERSION, '');
  id = id.replace(/\./g, '-');

  let previous = '';
  while (previous !== id) {
    previous = id;
    id = id.replace(TRAILING_DATE_OR_LATEST, '');
  }

  return id;
}
