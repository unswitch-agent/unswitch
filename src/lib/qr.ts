/**
 * Pure TypeScript ISO/IEC 18004 (QR Code Model 2) encoder for Versions 1–10 at
 * Error Correction Level M (Byte mode, UTF-8). Zero external dependencies so
 * pairing URLs never leave the user's browser or device.
 */

interface VersionSpec {
  version: number;
  size: number;
  totalCodewords: number;
  ecPerBlock: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
  alignmentCoords: readonly number[];
}

const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, size: 21, totalCodewords: 26, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0, alignmentCoords: [] },
  { version: 2, size: 25, totalCodewords: 44, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 18] },
  { version: 3, size: 29, totalCodewords: 70, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 22] },
  { version: 4, size: 33, totalCodewords: 100, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 26] },
  { version: 5, size: 37, totalCodewords: 134, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 30] },
  { version: 6, size: 41, totalCodewords: 172, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 34] },
  { version: 7, size: 45, totalCodewords: 196, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0, alignmentCoords: [6, 22, 38] },
  { version: 8, size: 49, totalCodewords: 242, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, alignmentCoords: [6, 24, 42] },
  { version: 9, size: 53, totalCodewords: 292, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37, alignmentCoords: [6, 26, 46] },
  { version: 10, size: 57, totalCodewords: 346, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44, alignmentCoords: [6, 28, 50] },
];

// GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildRsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function computeRsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = buildRsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function totalDataCodewords(spec: VersionSpec): number {
  return spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
}

function pickVersion(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const ccBits = spec.version >= 10 ? 16 : 8;
    const totalDataBits = totalDataCodewords(spec) * 8;
    const requiredBits = 4 + ccBits + byteLength * 8;
    if (requiredBits <= totalDataBits) {
      return spec;
    }
  }
  throw new Error(`QR payload length ${byteLength} exceeds supported Version 10 capacity (213 bytes).`);
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode (0100) + character count
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version >= 10 ? 16 : 8);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const maxBits = totalDataCodewords(spec) * 8;
  const terminatorLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminatorLen; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(totalDataCodewords(spec));
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | bits[i + b];
    }
    codewords[idx++] = byte;
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (idx < codewords.length) {
    codewords[idx++] = padBytes[padIdx % 2];
    padIdx += 1;
  }
  return codewords;
}

function interleaveCodewords(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const blocks: Uint8Array[] = [];
  const ecs: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.g1Blocks; i += 1) {
    const slice = data.subarray(offset, offset + spec.g1Data);
    blocks.push(slice);
    ecs.push(computeRsRemainder(slice, spec.ecPerBlock));
    offset += spec.g1Data;
  }
  for (let i = 0; i < spec.g2Blocks; i += 1) {
    const slice = data.subarray(offset, offset + spec.g2Data);
    blocks.push(slice);
    ecs.push(computeRsRemainder(slice, spec.ecPerBlock));
    offset += spec.g2Data;
  }

  const out = new Uint8Array(spec.totalCodewords);
  let outIdx = 0;
  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of blocks) {
      if (i < block.length) {
        out[outIdx++] = block[i];
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of ecs) {
      out[outIdx++] = ec[i];
    }
  }
  return out;
}

function bch15Format(ecLevelM00: number, mask: number): number {
  const data = ((ecLevelM00 & 0b11) << 3) | (mask & 0b111);
  let rem = data << 10;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if ((rem >>> bit) & 1) {
      rem ^= 0b10100110111 << (bit - 10);
    }
  }
  return (((data << 10) | rem) ^ 0x5412) & 0x7fff;
}

function bch18Version(version: number): number {
  let rem = (version & 0x3f) << 12;
  for (let bit = 17; bit >= 12; bit -= 1) {
    if ((rem >>> bit) & 1) {
      rem ^= 0b1111100100101 << (bit - 12);
    }
  }
  return ((version << 12) | rem) & 0x3ffff;
}

function makeBoolMatrix(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array<boolean>(size).fill(false));
}

function drawFinderWithSeparator(
  modules: boolean[][],
  fnMask: boolean[][],
  topRow: number,
  leftCol: number,
): void {
  const n = modules.length;
  for (let dr = -1; dr <= 7; dr += 1) {
    const r = topRow + dr;
    if (r < 0 || r >= n) continue;
    for (let dc = -1; dc <= 7; dc += 1) {
      const c = leftCol + dc;
      if (c < 0 || c >= n) continue;
      fnMask[r][c] = true;
      if (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) {
        const isDark =
          dr === 0 ||
          dr === 6 ||
          dc === 0 ||
          dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
        modules[r][c] = isDark;
      } else {
        modules[r][c] = false;
      }
    }
  }
}

function drawAlignment(
  modules: boolean[][],
  fnMask: boolean[][],
  centerRow: number,
  centerCol: number,
): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const r = centerRow + dr;
      const c = centerCol + dc;
      fnMask[r][c] = true;
      modules[r][c] = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
    }
  }
}

function drawFunctionPatterns(spec: VersionSpec): { modules: boolean[][]; fnMask: boolean[][] } {
  const n = spec.size;
  const modules = makeBoolMatrix(n);
  const fnMask = makeBoolMatrix(n);

  drawFinderWithSeparator(modules, fnMask, 0, 0);
  drawFinderWithSeparator(modules, fnMask, 0, n - 7);
  drawFinderWithSeparator(modules, fnMask, n - 7, 0);

  // Timing patterns
  for (let i = 8; i <= n - 9; i += 1) {
    const dark = i % 2 === 0;
    fnMask[6][i] = true;
    modules[6][i] = dark;
    fnMask[i][6] = true;
    modules[i][6] = dark;
  }

  // Alignment patterns (skipping finder corners)
  for (const r of spec.alignmentCoords) {
    for (const c of spec.alignmentCoords) {
      if ((r < 9 && c < 9) || (r < 9 && c > n - 10) || (r > n - 10 && c < 9)) {
        continue;
      }
      drawAlignment(modules, fnMask, r, c);
    }
  }

  // Dark module
  const darkRow = 4 * spec.version + 9;
  fnMask[darkRow][8] = true;
  modules[darkRow][8] = true;

  // Reserve format info cells
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      fnMask[8][i] = true;
      fnMask[i][8] = true;
    }
  }
  for (let i = n - 8; i < n; i += 1) {
    fnMask[8][i] = true;
  }
  for (let i = n - 7; i < n; i += 1) {
    fnMask[i][8] = true;
  }

  // Version info blocks (Version >= 7)
  if (spec.version >= 7) {
    const verBits = bch18Version(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((verBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = n - 11 + (i % 3);
      fnMask[b][a] = true;
      modules[b][a] = bit;
      fnMask[a][b] = true;
      modules[a][b] = bit;
    }
  }

  return { modules, fnMask };
}

function writeFormatInfo(modules: boolean[][], mask: number): void {
  const n = modules.length;
  // Error correction level M indicator is 0b00
  const fmt = bch15Format(0b00, mask);
  for (let i = 0; i < 15; i += 1) {
    const bit = ((fmt >>> i) & 1) === 1;
    // Top-left copy: bit 0 (LSB) at (0, 8), bit 14 (MSB) at (8, 0)
    if (i < 6) modules[i][8] = bit;
    else if (i === 6) modules[7][8] = bit;
    else if (i === 7) modules[8][8] = bit;
    else if (i === 8) modules[8][7] = bit;
    else modules[8][14 - i] = bit;

    // Split copy: bit 0 (LSB) at (8, n-1), bit 14 (MSB) at (n-1, 8)
    if (i < 8) modules[8][n - 1 - i] = bit;
    else modules[n - 15 + i][8] = bit;
  }
}

function placeDataBits(modules: boolean[][], fnMask: boolean[][], codewords: Uint8Array): void {
  const n = modules.length;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right -= 1;
    for (let step = 0; step < n; step += 1) {
      const r = upward ? n - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        if (fnMask[r][c]) continue;
        let bit = false;
        if (bitIdx < totalBits) {
          bit = ((codewords[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
        modules[r][c] = bit;
      }
    }
    upward = !upward;
  }
}

function maskCondition(mask: number, r: number, c: number): boolean {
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
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMask(base: boolean[][], fnMask: boolean[][], mask: number): boolean[][] {
  const n = base.length;
  const out = base.map((row) => row.slice());
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (!fnMask[r][c] && maskCondition(mask, r, c)) {
        out[r][c] = !out[r][c];
      }
    }
  }
  writeFormatInfo(out, mask);
  return out;
}

function penaltyScore(modules: boolean[][]): number {
  const n = modules.length;
  let penalty = 0;

  // N1: 5+ consecutive same-color modules in rows and columns
  const countLineRuns = (getCell: (i: number) => boolean) => {
    let runColor = getCell(0);
    let runLen = 1;
    for (let i = 1; i < n; i += 1) {
      const color = getCell(i);
      if (color === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = color;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  };

  for (let i = 0; i < n; i += 1) {
    countLineRuns((c) => modules[i][c]);
    countLineRuns((r) => modules[r][i]);
  }

  // N2: 2x2 same-color blocks
  for (let r = 0; r < n - 1; r += 1) {
    for (let c = 0; c < n - 1; c += 1) {
      const color = modules[r][c];
      if (modules[r][c + 1] === color && modules[r + 1][c] === color && modules[r + 1][c + 1] === color) {
        penalty += 3;
      }
    }
  }

  // N3: 1:1:3:1:1 ratio finder-like pattern with 4 light modules on either side
  const pA = [true, false, true, true, true, false, true, false, false, false, false];
  const pB = [false, false, false, false, true, false, true, true, true, false, true];
  const checkN3 = (getCell: (i: number) => boolean) => {
    for (let start = 0; start <= n - 11; start += 1) {
      let matchA = true;
      let matchB = true;
      for (let k = 0; k < 11; k += 1) {
        const val = getCell(start + k);
        if (val !== pA[k]) matchA = false;
        if (val !== pB[k]) matchB = false;
        if (!matchA && !matchB) break;
      }
      if (matchA) penalty += 40;
      if (matchB) penalty += 40;
    }
  };
  for (let i = 0; i < n; i += 1) {
    checkN3((c) => modules[i][c]);
    checkN3((r) => modules[r][i]);
  }

  // N4: dark module percentage deviation from 50%
  let dark = 0;
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (modules[r][c]) dark += 1;
    }
  }
  const percent = (dark * 100) / (n * n);
  const k = Math.floor(Math.abs(percent - 50) / 5);
  penalty += k * 10;

  return penalty;
}

/** Encode a UTF-8 string into a square QR module matrix (true = dark module). */
export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const spec = pickVersion(bytes.length);
  const data = encodeDataCodewords(bytes, spec);
  const allCodewords = interleaveCodewords(data, spec);
  const { modules: base, fnMask } = drawFunctionPatterns(spec);
  placeDataBits(base, fnMask, allCodewords);

  let bestMatrix: boolean[][] | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = applyMask(base, fnMask, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMatrix = candidate;
    }
  }
  return bestMatrix!;
}

/** Convert a QR matrix into an SVG viewBox and compact filled `<path>` string with quiet zone. */
export function qrToSvgPath(matrix: boolean[][], quietZone = 4): { viewBox: string; path: string } {
  const n = matrix.length;
  const total = n + quietZone * 2;
  const parts: string[] = [];
  for (let r = 0; r < n; r += 1) {
    let c = 0;
    while (c < n) {
      if (!matrix[r][c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < n && matrix[r][c]) c += 1;
      parts.push(`M${start + quietZone},${r + quietZone}h${c - start}v1h-${c - start}z`);
    }
  }
  return {
    viewBox: `0 0 ${total} ${total}`,
    path: parts.join(""),
  };
}
