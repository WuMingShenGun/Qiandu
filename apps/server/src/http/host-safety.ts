const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

export function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '0:0:0:0:0:0:0:1'
  ) {
    return true;
  }

  if (normalized.startsWith('::ffff:')) {
    return IPV4_LOOPBACK_RE.test(normalized.slice('::ffff:'.length));
  }

  return IPV4_LOOPBACK_RE.test(normalized);
}
