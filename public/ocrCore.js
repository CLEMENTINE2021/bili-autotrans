/**
 * Pure helpers of the cover-text OCR pipeline (PP-OCRv5 mobile: DB text detector + CTC text recognizer).
 * No DOM or ONNX Runtime in here, so everything can be unit-tested; the worker does the image work.
 *
 * Detector input   NCHW float32, BGR, (x/255 - mean) / std with the ImageNet constants, sides multiples of 32.
 * Detector output  one probability map; thresholded, grouped into connected components, then each component's
 *                  box is grown by the "unclip" distance (the network predicts a shrunken text core).
 * Recognizer input NCHW float32, BGR, (x/255 - 0.5) / 0.5, height 48.
 * Recognizer output per-step class scores; greedy CTC decoding, class 0 is the blank.
 */

export const DET_MEAN = [0.485, 0.456, 0.406];
export const DET_STD = [0.229, 0.224, 0.225];
export const REC_HEIGHT = 48;
export const REC_MIN_WIDTH = 320;
export const REC_MAX_WIDTH = 3200;

/** Size to resize an image to before detection: long side capped, both sides rounded to multiples of 32. */
export function planDetResize(width, height, { maxSide = 960, minSide = 64 } = {}) {
  let scale = 1;
  const long = Math.max(width, height);
  if (long > maxSide) scale = maxSide / long;
  const short = Math.min(width, height) * scale;
  if (short < minSide) scale = Math.min(scale * (minSide / short), maxSide / long);
  const round32 = (v) => Math.max(32, Math.round((v * scale) / 32) * 32);
  return { width: round32(width), height: round32(height) };
}

/** RGBA pixels (w*h*4) to a normalized BGR planar tensor for the detector. */
export function toDetTensor(rgba, width, height) {
  const plane = width * height;
  const out = new Float32Array(3 * plane);
  // channel 0 = B, 1 = G, 2 = R
  for (let i = 0; i < plane; i += 1) {
    const p = i * 4;
    out[i] = (rgba[p + 2] / 255 - DET_MEAN[0]) / DET_STD[0];
    out[plane + i] = (rgba[p + 1] / 255 - DET_MEAN[1]) / DET_STD[1];
    out[2 * plane + i] = (rgba[p] / 255 - DET_MEAN[2]) / DET_STD[2];
  }
  return out;
}

/**
 * Turns the detector's probability map into text boxes.
 * @param {Float32Array|number[]} prob w*h probabilities
 * @returns {{x0:number,y0:number,x1:number,y1:number,score:number}[]} boxes in map pixels, reading order
 */
export function dbPostprocess(prob, width, height, {
  thresh = 0.3,
  boxThresh = 0.6,
  unclipRatio = 1.5,
  minSize = 3,
  maxCandidates = 300,
} = {}) {
  const size = width * height;
  const seen = new Uint8Array(size);
  const stack = new Int32Array(size);
  const boxes = [];

  for (let start = 0; start < size; start += 1) {
    if (seen[start] || prob[start] <= thresh) continue;
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    while (top > 0) {
      const idx = stack[--top];
      const y = (idx / width) | 0;
      const x = idx - y * width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const n = ny * width + nx;
          if (seen[n] || prob[n] <= thresh) continue;
          seen[n] = 1;
          stack[top++] = n;
        }
      }
    }
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    if (Math.min(w, h) < minSize) continue;

    // Score = mean probability over the component's bounding box, like the reference implementation.
    let sum = 0;
    for (let y = y0; y <= y1; y += 1) {
      const row = y * width;
      for (let x = x0; x <= x1; x += 1) sum += prob[row + x];
    }
    const score = sum / (w * h);
    if (score < boxThresh) continue;

    const dist = (w * h * unclipRatio) / (2 * (w + h));
    boxes.push({
      x0: Math.max(0, x0 - dist),
      y0: Math.max(0, y0 - dist),
      x1: Math.min(width, x1 + 1 + dist),
      y1: Math.min(height, y1 + 1 + dist),
      score,
    });
    if (boxes.length >= maxCandidates) break;
  }
  return sortReadingOrder(boxes);
}

/** Top-to-bottom, then left-to-right; boxes on (nearly) the same line are ordered by x. */
export function sortReadingOrder(boxes) {
  const sorted = [...boxes].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  for (let i = 0; i < sorted.length - 1; i += 1) {
    for (let j = i; j >= 0; j -= 1) {
      const a = sorted[j];
      const b = sorted[j + 1];
      if (Math.abs(b.y0 - a.y0) < 10 && b.x0 < a.x0) {
        sorted[j] = b;
        sorted[j + 1] = a;
      } else {
        break;
      }
    }
  }
  return sorted;
}

/** Maps boxes from detector-map pixels back to the original image, clamped to its bounds. */
export function scaleBoxes(boxes, from, to) {
  const sx = to.width / from.width;
  const sy = to.height / from.height;
  return boxes.map((b) => ({
    x0: Math.max(0, Math.min(to.width, b.x0 * sx)),
    y0: Math.max(0, Math.min(to.height, b.y0 * sy)),
    x1: Math.max(0, Math.min(to.width, b.x1 * sx)),
    y1: Math.max(0, Math.min(to.height, b.y1 * sy)),
    score: b.score,
  }));
}

/** Width of the recognizer input for a crop of this size (height is always REC_HEIGHT). */
export function planRecWidth(cropWidth, cropHeight) {
  const ratio = cropWidth / Math.max(1, cropHeight);
  const scaled = Math.ceil(REC_HEIGHT * ratio);
  return Math.max(REC_MIN_WIDTH, Math.min(REC_MAX_WIDTH, scaled));
}

/** Tall, narrow crops are vertical text: they are turned a quarter turn before recognition. */
export function isVerticalCrop(cropWidth, cropHeight) {
  return cropHeight / Math.max(1, cropWidth) >= 1.5;
}

/**
 * RGBA pixels of a recognizer input canvas to a normalized BGR planar tensor. `contentWidth` is how many
 * columns hold the image; the rest is padding and stays 0 (the value of mid-grey after normalization).
 */
export function toRecTensor(rgba, width, height, contentWidth = width) {
  const plane = width * height;
  const out = new Float32Array(3 * plane);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < contentWidth; x += 1) {
      const i = y * width + x;
      const p = i * 4;
      out[i] = (rgba[p + 2] / 255 - 0.5) / 0.5;
      out[plane + i] = (rgba[p + 1] / 255 - 0.5) / 0.5;
      out[2 * plane + i] = (rgba[p] / 255 - 0.5) / 0.5;
    }
  }
  return out;
}

/**
 * Greedy CTC decoding.
 * @param {Float32Array} data steps*classes scores (already probabilities)
 * @param {string[]} dict characters; class index i + 1 maps to dict[i], class 0 is the blank
 * @returns {{text:string, score:number}}
 */
export function ctcDecode(data, steps, classes, dict) {
  let text = '';
  let scoreSum = 0;
  let kept = 0;
  let previous = 0;
  for (let t = 0; t < steps; t += 1) {
    const base = t * classes;
    let best = 0;
    let bestScore = data[base];
    for (let c = 1; c < classes; c += 1) {
      const v = data[base + c];
      if (v > bestScore) {
        bestScore = v;
        best = c;
      }
    }
    if (best !== 0 && best !== previous) {
      const ch = dict[best - 1];
      if (ch !== undefined) {
        text += ch;
        scoreSum += bestScore;
        kept += 1;
      }
    }
    previous = best;
  }
  return { text, score: kept > 0 ? scoreSum / kept : 0 };
}

/** The character list the recognizer was trained with, as one character per line. */
export function parseDictText(text) {
  const lines = String(text).split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Joins boxes that clearly belong to one text block (same height, stacked or side by side with a small gap)
 * so a title that the detector split over two lines is translated as one sentence.
 * @param {{text:string, box:{x0,y0,x1,y1}}[]} lines in reading order
 */
export function groupLines(lines, { maxGapRatio = 0.9, heightTolerance = 0.45 } = {}) {
  const groups = [];
  for (const line of lines) {
    const h = line.box.y1 - line.box.y0;
    let target = null;
    for (const g of groups) {
      const last = g.lines[g.lines.length - 1];
      const lastH = last.box.y1 - last.box.y0;
      const sameSize = Math.abs(h - lastH) <= Math.max(h, lastH) * heightTolerance;
      const overlapX = Math.min(last.box.x1, line.box.x1) - Math.max(last.box.x0, line.box.x0);
      const minW = Math.min(last.box.x1 - last.box.x0, line.box.x1 - line.box.x0);
      const gap = line.box.y0 - last.box.y1;
      if (sameSize && overlapX > minW * 0.4 && gap >= -h * 0.3 && gap <= h * maxGapRatio) {
        target = g;
        break;
      }
    }
    if (target) target.lines.push(line);
    else groups.push({ lines: [line] });
  }
  return groups.map((g) => {
    const box = {
      x0: Math.min(...g.lines.map((l) => l.box.x0)),
      y0: Math.min(...g.lines.map((l) => l.box.y0)),
      x1: Math.max(...g.lines.map((l) => l.box.x1)),
      y1: Math.max(...g.lines.map((l) => l.box.y1)),
    };
    return { box, lineCount: g.lines.length, text: g.lines.map((l) => l.text).join('') };
  });
}
