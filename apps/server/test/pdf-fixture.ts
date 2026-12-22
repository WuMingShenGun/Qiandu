export interface PdfFixtureLine {
  readonly text: string;
  readonly x?: number;
  readonly y: number;
  readonly fontSize?: number;
}

export interface PdfFixtureScannedImage {
  readonly width?: number;
  readonly height?: number;
  readonly rgb?: readonly [number, number, number];
}

export interface PdfFixturePage {
  readonly lines: readonly PdfFixtureLine[];
  readonly scannedImage?: PdfFixtureScannedImage;
  readonly width?: number;
  readonly height?: number;
}

export interface PdfFixturePageLabelRange {
  /** 0-based physical page index where this numbering range starts. */
  readonly startPageIndex: number;
  readonly style: 'D' | 'r' | 'R' | 'a' | 'A';
  readonly startNumber?: number;
  readonly prefix?: string;
}

export interface PdfFixtureOutlineItem {
  readonly title: string;
  /** 1-based physical page number. */
  readonly pageNumber: number;
  readonly children?: readonly PdfFixtureOutlineItem[];
}

export interface BuildPdfFixtureOptions {
  readonly pages: readonly PdfFixturePage[];
  readonly pageLabels?: readonly PdfFixturePageLabelRange[];
  readonly outlines?: readonly PdfFixtureOutlineItem[];
  readonly title?: string;
}

function escapePdfString(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)');
}

function encodePdfLiteral(value: string): string {
  // Use UTF-16BE hex string if non-ASCII characters appear so PDF.js decodes CJK outline titles cleanly.
  if (/[^\x20-\x7e]/.test(value)) {
    const bytes: number[] = [0xfe, 0xff];
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      bytes.push((code >> 8) & 0xff, code & 0xff);
    }
    return `<${bytes.map((b) => b.toString(16).padStart(2, '0')).join('')}>`;
  }
  return `(${escapePdfString(value)})`;
}

function buildScannedImageRgbHex(spec: PdfFixtureScannedImage): {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer;
} {
  const width = Math.max(2, spec.width ?? 16);
  const height = Math.max(2, spec.height ?? 16);
  const [r, g, b] = spec.rgb ?? [245, 240, 232];
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    // Draw dark ink stripes across middle rows so rasterized PNG has real visual contrast.
    const isInkBand =
      y >= Math.floor(height * 0.35) && y <= Math.floor(height * 0.55);
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 3;
      if (isInkBand && x >= 2 && x < width - 2) {
        data[idx] = 32;
        data[idx + 1] = 28;
        data[idx + 2] = 24;
      } else {
        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
      }
    }
  }
  return { width, height, data };
}

function buildPageStream(
  page: PdfFixturePage,
  width: number,
  height: number,
  hasImageXObject: boolean,
  glyphs: string,
): string {
  const ops: string[] = [];
  if (hasImageXObject) {
    ops.push(`q ${width} 0 0 ${height} 0 0 cm /Im1 Do Q`);
  }
  for (const line of page.lines) {
    const fontSize = line.fontSize ?? 12;
    const x = line.x ?? 72;
    const text = glyphs
      ? Array.from(line.text, (char) =>
          String.fromCharCode(33 + glyphs.indexOf(char)),
        ).join('')
      : line.text;
    ops.push(
      `BT /F1 ${fontSize} Tf 1 0 0 1 ${x} ${line.y} Tm (${escapePdfString(text)}) Tj ET`,
    );
  }
  return ops.length > 0 ? `${ops.join('\n')}\n` : '';
}

interface OutlineNodeSpec {
  readonly objNum: number;
  readonly title: string;
  readonly pageObjNum: number;
  readonly parentObjNum: number;
  prevObjNum: number | null;
  nextObjNum: number | null;
  firstChildObjNum: number | null;
  lastChildObjNum: number | null;
  childCount: number;
}

/**
 * Programmatically constructs a spec-compliant PDF 1.4 binary buffer with valid
 * byte-offset xref table, real text streams, optional /PageLabels, and optional /Outlines.
 * Used in integration tests parsed by the real pdfjs-dist engine (zero mocking).
 */
export function buildValidPdfFixture(
  options: BuildPdfFixtureOptions,
): Uint8Array {
  if (options.pages.length === 0) {
    throw new Error('PDF fixture must contain at least one page.');
  }

  // Object allocation:
  // 1: Catalog
  // 2: Pages
  // 3: Helvetica Font
  // 4.. : Optional Image XObject + Content stream + Page tuples
  const objects = new Map<number, Buffer>();
  let nextObjNum = 4;

  const setAsciiObject = (objNum: number, body: string): void => {
    objects.set(objNum, Buffer.from(body, 'latin1'));
  };

  const pageObjNums: number[] = [];
  const alphabet = [
    ...new Set(
      options.pages
        .flatMap((page) => page.lines.map((line) => line.text))
        .join(''),
    ),
  ].join('');
  const glyphs = /[^\x20-\x7e]/.test(alphabet) ? alphabet : '';
  if (glyphs.length > 94)
    throw new Error('Fixture exceeds single-byte font capacity');
  for (const page of options.pages) {
    const width = page.width ?? 612;
    const height = page.height ?? 792;

    let imageObjNum: number | null = null;
    if (page.scannedImage !== undefined) {
      imageObjNum = nextObjNum;
      nextObjNum += 1;
      const img = buildScannedImageRgbHex(page.scannedImage);
      const header = Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${img.data.byteLength} >>\nstream\n`,
        'latin1',
      );
      const footer = Buffer.from('\nendstream', 'latin1');
      objects.set(imageObjNum, Buffer.concat([header, img.data, footer]));
    }

    const streamObjNum = nextObjNum;
    const pageObjNum = nextObjNum + 1;
    nextObjNum += 2;

    const streamBody = buildPageStream(
      page,
      width,
      height,
      imageObjNum !== null,
      glyphs,
    );
    const streamByteLen = Buffer.byteLength(streamBody, 'latin1');
    setAsciiObject(
      streamObjNum,
      `<< /Length ${streamByteLen} >>\nstream\n${streamBody}endstream`,
    );

    const resourceParts = ['/Font << /F1 3 0 R >>'];
    if (imageObjNum !== null) {
      resourceParts.push(`/XObject << /Im1 ${imageObjNum} 0 R >>`);
    }
    setAsciiObject(
      pageObjNum,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << ${resourceParts.join(' ')} >> /Contents ${streamObjNum} 0 R >>`,
    );
    pageObjNums.push(pageObjNum);
  }

  setAsciiObject(
    2,
    `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>`,
  );
  let unicodeMap = '';
  if (glyphs) {
    const mappings = Array.from(
      glyphs,
      (char, index) =>
        `<${(33 + index).toString(16)}> <${char.charCodeAt(0).toString(16).padStart(4, '0')}>`,
    );
    const cmap = `begincmap\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n${mappings.length} beginbfchar\n${mappings.join('\n')}\nendbfchar\nendcmap\n`;
    unicodeMap = `/ToUnicode ${nextObjNum} 0 R`;
    setAsciiObject(
      nextObjNum++,
      `<< /Length ${cmap.length} >>\nstream\n${cmap}endstream`,
    );
  }
  setAsciiObject(
    3,
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica ${unicodeMap} >>`,
  );

  // Optional /Outlines tree
  let outlinesObjNum: number | null = null;
  if (options.outlines && options.outlines.length > 0) {
    outlinesObjNum = nextObjNum;
    nextObjNum += 1;

    const allNodes: OutlineNodeSpec[] = [];

    function allocateSiblings(
      items: readonly PdfFixtureOutlineItem[],
      parentObjNum: number,
    ): { first: number; last: number; totalCount: number } {
      const siblingNodes: OutlineNodeSpec[] = [];
      let totalCount = 0;

      for (const item of items) {
        const pageObjNum = pageObjNums[item.pageNumber - 1];
        if (pageObjNum === undefined) {
          throw new Error(
            `Outline item "${item.title}" targets invalid 1-based page ${item.pageNumber}.`,
          );
        }
        const objNum = nextObjNum;
        nextObjNum += 1;
        const node: OutlineNodeSpec = {
          objNum,
          title: item.title,
          pageObjNum,
          parentObjNum,
          prevObjNum: null,
          nextObjNum: null,
          firstChildObjNum: null,
          lastChildObjNum: null,
          childCount: 0,
        };
        siblingNodes.push(node);
        allNodes.push(node);
        totalCount += 1;

        if (item.children && item.children.length > 0) {
          const childStats = allocateSiblings(item.children, objNum);
          node.firstChildObjNum = childStats.first;
          node.lastChildObjNum = childStats.last;
          node.childCount = childStats.totalCount;
          totalCount += childStats.totalCount;
        }
      }

      for (let i = 0; i < siblingNodes.length; i += 1) {
        const current = siblingNodes[i]!;
        if (i > 0) {
          current.prevObjNum = siblingNodes[i - 1]!.objNum;
        }
        if (i + 1 < siblingNodes.length) {
          current.nextObjNum = siblingNodes[i + 1]!.objNum;
        }
      }

      return {
        first: siblingNodes[0]!.objNum,
        last: siblingNodes[siblingNodes.length - 1]!.objNum,
        totalCount,
      };
    }

    const rootStats = allocateSiblings(options.outlines, outlinesObjNum);
    setAsciiObject(
      outlinesObjNum,
      `<< /Type /Outlines /First ${rootStats.first} 0 R /Last ${rootStats.last} 0 R /Count ${rootStats.totalCount} >>`,
    );

    for (const node of allNodes) {
      const parts = [
        `/Title ${encodePdfLiteral(node.title)}`,
        `/Parent ${node.parentObjNum} 0 R`,
        `/Dest [${node.pageObjNum} 0 R /Fit]`,
      ];
      if (node.prevObjNum !== null) {
        parts.push(`/Prev ${node.prevObjNum} 0 R`);
      }
      if (node.nextObjNum !== null) {
        parts.push(`/Next ${node.nextObjNum} 0 R`);
      }
      if (node.firstChildObjNum !== null && node.lastChildObjNum !== null) {
        parts.push(`/First ${node.firstChildObjNum} 0 R`);
        parts.push(`/Last ${node.lastChildObjNum} 0 R`);
        parts.push(`/Count ${node.childCount}`);
      }
      setAsciiObject(node.objNum, `<< ${parts.join(' ')} >>`);
    }
  }

  // Optional /Info dictionary
  let infoObjNum: number | null = null;
  if (options.title) {
    infoObjNum = nextObjNum;
    nextObjNum += 1;
    setAsciiObject(
      infoObjNum,
      `<< /Title ${encodePdfLiteral(options.title)} >>`,
    );
  }

  // Catalog dictionary
  const catalogEntries = ['/Type /Catalog', '/Pages 2 0 R'];
  if (options.pageLabels && options.pageLabels.length > 0) {
    const nums = options.pageLabels
      .map((range) => {
        const dictParts = [`/S /${range.style}`];
        if (range.startNumber !== undefined) {
          dictParts.push(`/St ${range.startNumber}`);
        }
        if (range.prefix !== undefined) {
          dictParts.push(`/P ${encodePdfLiteral(range.prefix)}`);
        }
        return `${range.startPageIndex} << ${dictParts.join(' ')} >>`;
      })
      .join(' ');
    catalogEntries.push(`/PageLabels << /Nums [${nums}] >>`);
  }
  if (outlinesObjNum !== null) {
    catalogEntries.push(`/Outlines ${outlinesObjNum} 0 R`);
  }
  setAsciiObject(1, `<< ${catalogEntries.join(' ')} >>`);

  return serializePdf(objects, infoObjNum);
}

export function buildExternalCMapPdf(): Uint8Array {
  // GBK for 目录. No embedded font or ToUnicode fallback.
  const stream = 'BT /F1 24 Tf 50 100 Td <C4BFC2BC> Tj ET';
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /GBK-EUC-H /DescendantFonts [5 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> >>',
    `<< /Length ${stream.length} >>
stream
${stream}
endstream`,
  ];
  return serializePdf(
    new Map(bodies.map((body, i) => [i + 1, Buffer.from(body)])),
    null,
  );
}

function serializePdf(
  objects: Map<number, Buffer>,
  infoObjNum: number | null,
): Uint8Array {
  const nextObjNum = objects.size + 1;
  // Serialize header + objects while tracking exact byte offsets for xref
  const chunks: Buffer[] = [];
  let offset = 0;

  function appendBuffer(buf: Buffer): void {
    chunks.push(buf);
    offset += buf.byteLength;
  }

  function appendChunk(text: string): void {
    appendBuffer(Buffer.from(text, 'latin1'));
  }

  appendChunk('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  const offsets = new Map<number, number>();
  for (let objNum = 1; objNum < nextObjNum; objNum += 1) {
    const body = objects.get(objNum);
    if (body === undefined) {
      throw new Error(`Missing PDF object ${objNum}`);
    }
    offsets.set(objNum, offset);
    appendChunk(`${objNum} 0 obj\n`);
    appendBuffer(body);
    appendChunk('\nendobj\n');
  }

  const xrefOffset = offset;
  appendChunk(`xref\n0 ${nextObjNum}\n`);
  appendChunk('0000000000 65535 f \n');
  for (let objNum = 1; objNum < nextObjNum; objNum += 1) {
    const entryOffset = offsets.get(objNum)!;
    appendChunk(`${String(entryOffset).padStart(10, '0')} 00000 n \n`);
  }

  const trailerEntries = [`/Size ${nextObjNum}`, '/Root 1 0 R'];
  if (infoObjNum !== null) {
    trailerEntries.push(`/Info ${infoObjNum} 0 R`);
  }
  appendChunk(
    `trailer\n<< ${trailerEntries.join(' ')} >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  return new Uint8Array(Buffer.concat(chunks));
}
