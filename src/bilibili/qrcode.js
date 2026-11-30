/**
 * Lightweight zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1–12).
 * Used to render crisp local SVG QR codes for Bilibili Passport login without third-party calls.
 */

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function computeRsGenerator(ecCount) {
  let poly = [1];
  for (let i = 0; i < ecCount; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function computeRsRemainder(data, ecCount) {
  const gen = computeRsGenerator(ecCount);
  const work = new Uint8Array(data.length + ecCount);
  work.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = work[i];
    if (coef === 0) continue;
    for (let j = 0; j < gen.length; j++) {
      work[i + j] ^= gfMul(gen[j], coef);
    }
  }
  return work.slice(data.length);
}

// [version, ecPerBlock, [[count, dataLen], ...], alignmentPositions]
const VERSION_SPECS = [
  null,
  [1, 7, [[1, 19]], []],
  [2, 10, [[1, 34]], [6, 18]],
  [3, 15, [[1, 55]], [6, 22]],
  [4, 20, [[1, 80]], [6, 26]],
  [5, 26, [[1, 108]], [6, 30]],
  [6, 18, [[2, 68]], [6, 34]],
  [7, 20, [[2, 78]], [6, 22, 38]],
  [8, 24, [[2, 97]], [6, 24, 42]],
  [9, 30, [[2, 116]], [6, 26, 46]],
  [10, 18, [[2, 68], [2, 69]], [6, 28, 50]],
  [11, 20, [[4, 81]], [6, 30, 54]],
  [12, 24, [[2, 92], [2, 93]], [6, 32, 58]],
];

function selectVersionForBytes(byteLen) {
  for (let v = 1; v < VERSION_SPECS.length; v++) {
    const [, , groups] = VERSION_SPECS[v];
    const totalDataCodewords = groups.reduce((acc, [cnt, len]) => acc + cnt * len, 0);
    const headerBits = v <= 9 ? 4 + 8 : 4 + 16;
    const capacityBytes = Math.floor((totalDataCodewords * 8 - headerBits) / 8);
    if (byteLen <= capacityBytes) {
      return v;
    }
  }
  throw new Error(`QR payload too long (${byteLen} bytes)`);
}

function encodeCodewords(bytes, version) {
  const [, ecPerBlock, groups] = VERSION_SPECS[version];
  const totalDataCodewords = groups.reduce((acc, [cnt, len]) => acc + cnt * len, 0);
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Mode: Byte (0100), followed by character count (8 bits for V1-9, 16 bits for V10+)
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  // Terminator up to 4 zero bits
  const maxBits = totalDataCodewords * 8;
  const terminatorLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminatorLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    dataBytes.push(v);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (dataBytes.length < totalDataCodewords) {
    dataBytes.push(padBytes[padIdx]);
    padIdx ^= 1;
  }

  // Split into RS blocks & interleave data + EC codewords
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, len] of groups) {
    for (let i = 0; i < count; i++) {
      const block = Uint8Array.from(dataBytes.slice(offset, offset + len));
      offset += len;
      dataBlocks.push(block);
      ecBlocks.push(computeRsRemainder(block, ecPerBlock));
    }
  }

  const interleaved = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) interleaved.push(block[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      interleaved.push(ec[i]);
    }
  }
  return interleaved;
}

function createEmptyGrid(size) {
  return Array.from({ length: size }, () => new Int8Array(size).fill(-1));
}

function placeFinderPattern(modules, reserved, row, col) {
  const size = modules.length;
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = row + dr;
      const c = col + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inSquare = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const onOuter = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      modules[r][c] = inSquare && (onOuter || inInner) ? 1 : 0;
      reserved[r][c] = 1;
    }
  }
}

function placeAlignmentPattern(modules, reserved, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const r = centerR + dr;
      const c = centerC + dc;
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      modules[r][c] = dark ? 1 : 0;
      reserved[r][c] = 1;
    }
  }
}

function reserveFormatAndVersion(modules, reserved, version) {
  const size = modules.length;
  // Format information areas around top-left, top-right, bottom-left finders
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1;
  }
  for (let i = 0; i < 7; i++) {
    reserved[size - 1 - i][8] = 1;
  }
  // Always-dark module at (4*version + 9, 8)
  modules[4 * version + 9][8] = 1;
  reserved[4 * version + 9][8] = 1;

  if (version >= 7) {
    // 18-bit Golay(18, 6) version info
    let rem = version << 12;
    for (let i = 17; i >= 12; i--) {
      if ((rem >>> i) & 1) {
        rem ^= 0x1f25 << (i - 12);
      }
    }
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = (bits >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      modules[a][b] = bit;
      modules[b][a] = bit;
      reserved[a][b] = 1;
      reserved[b][a] = 1;
    }
  }
}

function writeFormatInfo(modules, maskPattern) {
  const size = modules.length;
  // ECC Level L = 01
  const data = (0b01 << 3) | maskPattern;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  const formatBits = ((data << 10) | rem) ^ 0x5412;

  for (let i = 0; i < 15; i++) {
    const bit = (formatBits >>> i) & 1;
    // Vertical strip (col 8) + horizontal strip (row 8)
    if (i < 6) modules[i][8] = bit;
    else if (i < 8) modules[i + 1][8] = bit;
    else modules[size - 15 + i][8] = bit;

    if (i < 8) modules[8][size - 1 - i] = bit;
    else if (i === 8) modules[8][7] = bit;
    else modules[8][14 - i] = bit;
  }
}

function shouldFlipMask(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function scoreMaskPenalty(modules) {
  const n = modules.length;
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in row or col
  for (let r = 0; r < n; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns
  const matchPattern = (arr, idx, pat) => {
    for (let k = 0; k < pat.length; k++) {
      if (arr[idx + k] !== pat[k]) return false;
    }
    return true;
  };
  const patA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const patB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c <= n - 11; c++) {
      if (matchPattern(modules[r], c, patA) || matchPattern(modules[r], c, patB)) {
        penalty += 40;
      }
    }
  }
  const colArr = new Int8Array(n);
  for (let c = 0; c < n; c++) {
    for (let r = 0; r < n; r++) colArr[r] = modules[r][c];
    for (let r = 0; r <= n - 11; r++) {
      if (matchPattern(colArr, r, patA) || matchPattern(colArr, r, patB)) {
        penalty += 40;
      }
    }
  }

  // Rule 4: dark module ratio deviation from 50%
  let darkCount = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r][c] === 1) darkCount += 1;
    }
  }
  const percent = (darkCount * 100) / (n * n);
  const prev5 = Math.floor(Math.abs(percent - 50) / 5);
  penalty += prev5 * 10;

  return penalty;
}

/**
 * Encodes UTF-8 string `text` into a 2D boolean QR Code matrix (`true` = dark module).
 */
export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const version = selectVersionForBytes(bytes.length);
  const codewords = encodeCodewords(bytes, version);
  const size = version * 4 + 17;

  const baseModules = createEmptyGrid(size);
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  // Finder patterns
  placeFinderPattern(baseModules, reserved, 0, 0);
  placeFinderPattern(baseModules, reserved, 0, size - 7);
  placeFinderPattern(baseModules, reserved, size - 7, 0);

  // Alignment patterns
  const alignPos = VERSION_SPECS[version][3];
  for (const r of alignPos) {
    for (const c of alignPos) {
      if (reserved[r][c]) continue;
      placeAlignmentPattern(baseModules, reserved, r, c);
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const bit = i % 2 === 0 ? 1 : 0;
    if (!reserved[6][i]) {
      baseModules[6][i] = bit;
      reserved[6][i] = 1;
    }
    if (!reserved[i][6]) {
      baseModules[i][6] = bit;
      reserved[i][6] = 1;
    }
  }

  reserveFormatAndVersion(baseModules, reserved, version);

  // Place data + EC bits in zig-zag order
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col -= 1;
    for (let i = 0; i < size; i++) {
      const r = upward ? size - 1 - i : i;
      for (const dc of [0, -1]) {
        const c = col + dc;
        if (reserved[r][c]) continue;
        let bit = 0;
        if (bitIndex < totalBits) {
          const byte = codewords[bitIndex >>> 3];
          bit = (byte >>> (7 - (bitIndex & 7))) & 1;
          bitIndex += 1;
        }
        baseModules[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // Try all 8 masks and choose lowest penalty
  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestGrid = null;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) => (reserved[r][c] ? val : val ^ (shouldFlipMask(mask, r, c) ? 1 : 0)))
    );
    writeFormatInfo(candidate, mask);
    const penalty = scoreMaskPenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestGrid = candidate;
    }
  }
  void bestMask;

  return bestGrid.map((row) => Array.from(row, (v) => v === 1));
}

/**
 * Renders `text` as a crisp self-contained white-padded SVG QR code.
 */
export function renderQrSvg(text, { margin = 2 } = {}) {
  const matrix = encodeQrMatrix(text);
  const n = matrix.length;
  const total = n + margin * 2;
  const parts = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) {
        parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" ` +
    `shape-rendering="crispEdges" role="img" aria-label="B站扫码登录二维码">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<path fill="#0b0d14" d="${parts.join('')}"/></svg>`
  );
}
