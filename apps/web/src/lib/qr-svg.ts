// Minimal zero-dependency ISO/IEC 18004 QR encoder (Byte mode, EC Level L, Versions 1-10).

interface VersionSpec {
  readonly version: number;
  readonly ecPerBlock: number;
  readonly groups: readonly (readonly [blocks: number, dataBytes: number])[];
  readonly alignment: readonly number[];
}

const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, ecPerBlock: 7, groups: [[1, 19]], alignment: [] },
  { version: 2, ecPerBlock: 10, groups: [[1, 34]], alignment: [6, 18] },
  { version: 3, ecPerBlock: 15, groups: [[1, 55]], alignment: [6, 22] },
  { version: 4, ecPerBlock: 20, groups: [[1, 80]], alignment: [6, 26] },
  { version: 5, ecPerBlock: 26, groups: [[1, 108]], alignment: [6, 30] },
  { version: 6, ecPerBlock: 18, groups: [[2, 68]], alignment: [6, 34] },
  { version: 7, ecPerBlock: 20, groups: [[2, 78]], alignment: [6, 22, 38] },
  { version: 8, ecPerBlock: 24, groups: [[2, 97]], alignment: [6, 24, 42] },
  { version: 9, ecPerBlock: 30, groups: [[2, 116]], alignment: [6, 26, 46] },
  {
    version: 10,
    ecPerBlock: 18,
    groups: [
      [2, 68],
      [2, 69],
    ],
    alignment: [6, 28, 50],
  },
];

// GF(256) log/exp tables with primitive polynomial 0x11d.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function polyMul(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i += 1) {
    for (let j = 0; j < b.length; j += 1) {
      out[i + j]! ^= gfMul(a[i]!, b[j]!);
    }
  }
  return out;
}

function reedSolomon(data: readonly number[], ecLength: number): number[] {
  let gen = [1];
  for (let i = 0; i < ecLength; i += 1) {
    gen = polyMul(gen, [1, GF_EXP[i]!]);
  }
  const msg = [...data, ...new Array<number>(ecLength).fill(0)];
  for (let i = 0; i < data.length; i += 1) {
    const coef = msg[i]!;
    if (coef === 0) continue;
    for (let j = 1; j < gen.length; j += 1) {
      msg[i + j]! ^= gfMul(gen[j]!, coef);
    }
  }
  return msg.slice(data.length);
}

function pickVersion(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const totalDataBytes = spec.groups.reduce(
      (sum, [blocks, bytes]) => sum + blocks * bytes,
      0,
    );
    const totalBitsNeeded = 4 + countBits + byteLength * 8;
    if (totalBitsNeeded <= totalDataBytes * 8) {
      return spec;
    }
  }
  throw new Error(
    `QR payload too long (${byteLength} bytes); maximum supported is 271 bytes.`,
  );
}

function buildCodewords(bytes: Uint8Array, spec: VersionSpec): number[] {
  const totalDataBytes = spec.groups.reduce(
    (sum, [blocks, dataBytes]) => sum + blocks * dataBytes,
    0,
  );
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator: 0100.
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const byte of bytes) {
    pushBits(byte, 8);
  }
  // Terminator (up to 4 zero bits).
  const remaining = totalDataBytes * 8 - bits.length;
  for (let i = 0; i < Math.min(4, remaining); i += 1) {
    bits.push(0);
  }
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | bits[i + b]!;
    }
    data.push(byte);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (data.length < totalDataBytes) {
    data.push(padBytes[padIdx % 2]!);
    padIdx += 1;
  }

  // Split into blocks and compute RS error correction.
  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let offset = 0;
  for (const [blocks, dataBytes] of spec.groups) {
    for (let b = 0; b < blocks; b += 1) {
      const slice = data.slice(offset, offset + dataBytes);
      offset += dataBytes;
      dataBlocks.push(slice);
      ecBlocks.push(reedSolomon(slice, spec.ecPerBlock));
    }
  }

  const result: number[] = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) result.push(block[i]!);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of ecBlocks) {
      result.push(block[i]!);
    }
  }
  return result;
}

function createMatrix(size: number): {
  modules: boolean[][];
  isFunction: boolean[][];
} {
  return {
    modules: Array.from({ length: size }, () =>
      new Array<boolean>(size).fill(false),
    ),
    isFunction: Array.from({ length: size }, () =>
      new Array<boolean>(size).fill(false),
    ),
  };
}

function setFunc(
  modules: boolean[][],
  isFunction: boolean[][],
  row: number,
  col: number,
  dark: boolean,
): void {
  const size = modules.length;
  if (row < 0 || col < 0 || row >= size || col >= size) return;
  modules[row]![col] = dark;
  isFunction[row]![col] = true;
}

function drawFinder(
  modules: boolean[][],
  isFunction: boolean[][],
  top: number,
  left: number,
): void {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr;
      const c = left + dc;
      if (dr === -1 || dr === 7 || dc === -1 || dc === 7) {
        setFunc(modules, isFunction, r, c, false);
      } else {
        const isDark =
          dr === 0 ||
          dr === 6 ||
          dc === 0 ||
          dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
        setFunc(modules, isFunction, r, c, isDark);
      }
    }
  }
}

function drawAlignment(
  modules: boolean[][],
  isFunction: boolean[][],
  centerR: number,
  centerC: number,
): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setFunc(modules, isFunction, centerR + dr, centerC + dc, dist !== 1);
    }
  }
}

function computeFormatBits(mask: number): number {
  // EC Level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function drawFormatBits(
  modules: boolean[][],
  isFunction: boolean[][],
  mask: number,
): void {
  const size = modules.length;
  const bits = computeFormatBits(mask);
  const bitAt = (i: number) => ((bits >>> i) & 1) === 1;

  for (let i = 0; i <= 5; i += 1) setFunc(modules, isFunction, 8, i, bitAt(i));
  setFunc(modules, isFunction, 8, 7, bitAt(6));
  setFunc(modules, isFunction, 8, 8, bitAt(7));
  setFunc(modules, isFunction, 7, 8, bitAt(8));
  for (let i = 9; i < 15; i += 1) {
    setFunc(modules, isFunction, 14 - i, 8, bitAt(i));
  }

  for (let i = 0; i < 7; i += 1) {
    setFunc(modules, isFunction, size - 1 - i, 8, bitAt(i));
  }
  for (let i = 7; i < 15; i += 1) {
    setFunc(modules, isFunction, 8, size - 15 + i, bitAt(i));
  }
}

function drawVersionBits(
  modules: boolean[][],
  isFunction: boolean[][],
  version: number,
): void {
  if (version < 7) return;
  const size = modules.length;
  const bits = computeVersionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const dark = ((bits >>> i) & 1) === 1;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setFunc(modules, isFunction, b, a, dark);
    setFunc(modules, isFunction, a, b, dark);
  }
}

function maskMatches(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function scorePenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: runs of 5+ identical modules.
  for (let r = 0; r < size; r += 1) {
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r]![c] === modules[r]![c - 1]) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += runLen - 2;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += runLen - 2;
  }
  for (let c = 0; c < size; c += 1) {
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r]![c] === modules[r - 1]![c]) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += runLen - 2;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += runLen - 2;
  }

  // Rule 2: 2x2 blocks of same color.
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r]![c];
      if (
        v === modules[r]![c + 1] &&
        v === modules[r + 1]![c] &&
        v === modules[r + 1]![c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark/light balance.
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]![c]) darkCount += 1;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

interface QrMatrix {
  readonly version: number;
  readonly size: number;
  readonly modules: readonly (readonly boolean[])[];
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = pickVersion(bytes.length);
  const size = 17 + 4 * spec.version;
  const { modules, isFunction } = createMatrix(size);

  drawFinder(modules, isFunction, 0, 0);
  drawFinder(modules, isFunction, 0, size - 7);
  drawFinder(modules, isFunction, size - 7, 0);

  for (let i = 8; i < size - 8; i += 1) {
    setFunc(modules, isFunction, 6, i, i % 2 === 0);
    setFunc(modules, isFunction, i, 6, i % 2 === 0);
  }

  const aligns = spec.alignment;
  for (let i = 0; i < aligns.length; i += 1) {
    for (let j = 0; j < aligns.length; j += 1) {
      const isCorner =
        (i === 0 && j === 0) ||
        (i === 0 && j === aligns.length - 1) ||
        (i === aligns.length - 1 && j === 0);
      if (!isCorner) {
        drawAlignment(modules, isFunction, aligns[i]!, aligns[j]!);
      }
    }
  }

  // Dark module and format placeholders.
  setFunc(modules, isFunction, 4 * spec.version + 9, 8, true);
  drawFormatBits(modules, isFunction, 0);
  drawVersionBits(modules, isFunction, spec.version);

  const codewords = buildCodewords(bytes, spec);
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = right - dc;
        if (isFunction[r]![c]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          dark =
            ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex += 1;
        }
        modules[r]![c] = dark;
      }
    }
    upward = !upward;
  }

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules: boolean[][] = modules;

  for (let mask = 0; mask < 8; mask += 1) {
    const trial = modules.map((row, r) =>
      row.map((val, c) =>
        isFunction[r]![c] ? val : maskMatches(mask, r, c) ? !val : val,
      ),
    );
    drawFormatBits(
      trial,
      isFunction.map((r) => [...r]),
      mask,
    );
    const penalty = scorePenalty(trial);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = trial;
    }
  }
  void bestMask;

  return {
    version: spec.version,
    size,
    modules: bestModules,
  };
}

export function buildQrSvgPath(
  text: string,
  quietZone = 4,
): { readonly viewBoxSize: number; readonly d: string } {
  const { size, modules } = encodeQrMatrix(text);
  const viewBoxSize = size + quietZone * 2;
  const parts: string[] = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]![c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }
  return { viewBoxSize, d: parts.join('') };
}

export function renderQrSvg(text: string, quietZone = 4): string {
  const { viewBoxSize, d } = buildQrSvgPath(text, quietZone);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewBoxSize} ${viewBoxSize}" shape-rendering="crispEdges"><rect width="${viewBoxSize}" height="${viewBoxSize}" fill="#ffffff"/><path d="${d}" fill="#111111"/></svg>`;
}
