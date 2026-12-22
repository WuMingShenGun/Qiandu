import { buildBookPdfRoute } from '@qiandu/shared';
import {
  GlobalWorkerOptions,
  TextLayer,
  VerbosityLevel,
  getDocument,
  setLayerDimensions,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type PageViewport,
  type RenderTask,
} from 'pdfjs-dist';

let workerConfigured = false;

interface PdfjsAssetUrls {
  readonly wasmUrl: string;
  readonly cMapUrl: string;
  readonly standardFontDataUrl: string;
  readonly iccUrl: string;
}

export function resolvePdfjsAssetUrls(
  baseHref?: string,
  basePath?: string,
): PdfjsAssetUrls {
  const effectiveBaseHref =
    baseHref ??
    (typeof document !== 'undefined' && document.baseURI
      ? document.baseURI
      : typeof window !== 'undefined'
        ? window.location.href
        : 'http://127.0.0.1/');
  const rawBasePath = basePath ?? import.meta.env.BASE_URL ?? '/';
  const normalizedBasePath = rawBasePath.endsWith('/')
    ? rawBasePath
    : `${rawBasePath}/`;
  const pdfjsRootUrl = new URL(
    `${normalizedBasePath}pdfjs/`,
    effectiveBaseHref,
  );

  return {
    wasmUrl: new URL('wasm/', pdfjsRootUrl).toString(),
    cMapUrl: new URL('cmaps/', pdfjsRootUrl).toString(),
    standardFontDataUrl: new URL('standard_fonts/', pdfjsRootUrl).toString(),
    iccUrl: new URL('iccs/', pdfjsRootUrl).toString(),
  };
}

function ensurePdfWorkerConfigured(): void {
  if (workerConfigured) {
    return;
  }
  GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url,
  ).toString();
  workerConfigured = true;
}

export function buildAuthenticatedPdfDocumentParams(
  bookId: string,
  baseHref?: string,
  basePath?: string,
) {
  const assets = resolvePdfjsAssetUrls(baseHref, basePath);
  return {
    url: buildBookPdfRoute(bookId),
    withCredentials: true,
    disableAutoFetch: true,
    disableStream: false,
    disableRange: false,
    wasmUrl: assets.wasmUrl,
    cMapUrl: assets.cMapUrl,
    cMapPacked: true,
    standardFontDataUrl: assets.standardFontDataUrl,
    iccUrl: assets.iccUrl,
    verbosity: VerbosityLevel.ERRORS,
  };
}

export function openAuthenticatedPdfDocument(
  bookId: string,
): PDFDocumentLoadingTask {
  ensurePdfWorkerConfigured();
  return getDocument(buildAuthenticatedPdfDocumentParams(bookId));
}

export {
  TextLayer,
  setLayerDimensions,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type PageViewport,
  type RenderTask,
};
