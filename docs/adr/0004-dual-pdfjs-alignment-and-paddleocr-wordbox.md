# 0004: Dual-Side pdfjs-dist Alignment and Segregated PaddleOCR Word-Box Layers

Initial release strictly supports PDF documents. Both the server parser and the browser reader align canonical page text on `pdfjs-dist` so character offsets match end-to-end, while scanned pages without native text are rasterized and processed via a pluggable OCR engine interface defaulting to the official asynchronous PaddleOCR API (`PP-OCRv6` with `returnWordBox` word-level bounding boxes, plus optional `PaddleOCR-VL-1.6`). Native (`native`) and OCR (`ocr`) text layers are stored and anchored on strictly segregated tracks, and every note—including plain highlights—must pass the shared four-stage relocation check before rendering or server persistence.

## Considered Options

- **Server-side bitmap rendering of PDF pages**: Rejected because it increases bandwidth/caching overhead and sacrifices native browser text selection fidelity.
- **Mixing OCR text into the native offset stream or using vertical ratio anchors**: Rejected because mixed offsets silently corrupt positions across text-layer rebuilds and ratio anchors drift undetectably across zoom levels and font changes.
- **Supporting EPUB/Markdown/Web clipping in P0**: Rejected to focus engineering depth on rock-solid PDF anchoring before adding disparate document coordinate systems.

## Consequences

- Canonical text normalization, quote/context extraction (with language-adaptive CJK/word sizing), cross-page split, and four-stage relocation live once in `@qiandu/shared` and run identically on server and client.
- When a text layer changes or rebuilds and relocation fails, anchors transition explicitly to `needs_reanchor` with visible placeholders and manual rebind rather than silently highlighting wrong text.
- Alternate OCR engines can be added later without changing the segregated `ocr` text-layer schema or word-box coordinate contract.
