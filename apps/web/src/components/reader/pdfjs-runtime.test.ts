import { describe, expect, it } from 'vitest';
import {
  buildAuthenticatedPdfDocumentParams,
  resolvePdfjsAssetUrls,
} from './pdfjs-runtime.ts';

describe('pdfjs runtime asset configuration', () => {
  it('resolves trailing-slash wasm, cMap, standardFont, and icc asset URLs relative to document base', () => {
    const assets = resolvePdfjsAssetUrls(
      'https://reader.example.test:8463/#/books/book_1/read',
      '/',
    );

    expect(assets).toEqual({
      wasmUrl: 'https://reader.example.test:8463/pdfjs/wasm/',
      cMapUrl: 'https://reader.example.test:8463/pdfjs/cmaps/',
      standardFontDataUrl:
        'https://reader.example.test:8463/pdfjs/standard_fonts/',
      iccUrl: 'https://reader.example.test:8463/pdfjs/iccs/',
    });
  });

  it('builds getDocument options with wasmUrl, cMaps, standard fonts, and ICC profiles for JBIG2/JPX/CJK PDFs', () => {
    const params = buildAuthenticatedPdfDocumentParams(
      'book_jbig2',
      'https://reader.example.test:8463/#/books/book_jbig2/read',
      '/',
    );

    expect(params.url).toBe('/v1/books/book_jbig2/pdf');
    expect(params.withCredentials).toBe(true);
    expect(params.cMapPacked).toBe(true);
    expect(params.wasmUrl).toBe('https://reader.example.test:8463/pdfjs/wasm/');
    expect(params.cMapUrl).toBe(
      'https://reader.example.test:8463/pdfjs/cmaps/',
    );
    expect(params.standardFontDataUrl).toBe(
      'https://reader.example.test:8463/pdfjs/standard_fonts/',
    );
    expect(params.iccUrl).toBe('https://reader.example.test:8463/pdfjs/iccs/');
  });
});
