import { describe, expect, it } from 'vitest';
import { encodeQrMatrix, renderQrSvg } from './qr-svg.ts';
import {
  consumePairHashFromLocation,
  extractPairTokenFromHash,
} from './pair-hash.ts';

describe('qr-svg', () => {
  it('encodes short and LAN pairing URLs into valid ISO QR matrices and SVGs', () => {
    const shortMatrix = encodeQrMatrix('https://a.co');
    expect(shortMatrix.version).toBe(1);
    expect(shortMatrix.size).toBe(21);

    // Top-left finder pattern outer border is dark
    for (let i = 0; i < 7; i += 1) {
      expect(shortMatrix.modules[0]![i]).toBe(true);
      expect(shortMatrix.modules[6]![i]).toBe(true);
      expect(shortMatrix.modules[i]![0]).toBe(true);
      expect(shortMatrix.modules[i]![6]).toBe(true);
    }
    // Dark module at (4*v + 9, 8)
    expect(shortMatrix.modules[4 * shortMatrix.version + 9]![8]).toBe(true);

    const pairingUrl =
      'https://203.0.113.42:3721/#pair=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
    const svg = renderQrSvg(pairingUrl);
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('<path ');
    expect(svg).toContain('</svg>');
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain('NaN');
  });

  it('scales cleanly up to longer HTTPS URLs (versions 5-10) and rejects oversized payloads', () => {
    const longUrl = `https://reader.example.invalid:3721/#pair=${'a'.repeat(100)}`;
    const matrix = encodeQrMatrix(longUrl);
    expect(matrix.version).toBeGreaterThanOrEqual(6);
    expect(matrix.size).toBe(17 + 4 * matrix.version);

    expect(() => encodeQrMatrix('x'.repeat(300))).toThrow();
  });
});

describe('pair-hash', () => {
  it('extracts pairing tokens only from #pair=... hash fragments', () => {
    expect(extractPairTokenFromHash('#pair=abc_DEF-123')).toBe('abc_DEF-123');
    expect(extractPairTokenFromHash('#/books/123')).toBeNull();
    expect(extractPairTokenFromHash('#pair=')).toBeNull();
    expect(extractPairTokenFromHash('')).toBeNull();
  });

  it('scrubs #pair=<token> from the URL immediately via history.replaceState before consuming', async () => {
    const events: string[] = [];
    const fakeLocation = {
      pathname: '/',
      search: '?from=qr',
      hash: '#pair=secret-token-value-1234567890',
    };
    const fakeHistory = {
      replaceState(_data: unknown, _unused: string, url: string) {
        events.push(`replace:${url}`);
        fakeLocation.hash = '';
      },
    };

    const result = await consumePairHashFromLocation({
      location: fakeLocation,
      history: fakeHistory,
      consumeToken: async (token) => {
        events.push(`consume:${token}`);
        return true;
      },
    });

    expect(result).toEqual({ attempted: true, ok: true, error: null });
    expect(events).toEqual([
      'replace:/?from=qr',
      'consume:secret-token-value-1234567890',
    ]);
  });
});
