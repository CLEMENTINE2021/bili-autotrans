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
// Keep enough detail for recognition while bounding each raw RGBA upload to 6.25 MiB.
export const MAX_FRAME_SIDE = 1280;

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

/** Convex hull (Andrew's monotone chain) of [x, y] points. */
function convexHull(points) {
  const pts = [...points].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  if (pts.length <= 2) return pts;
  const cross = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i -= 1) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** Smallest rotated rectangle around the points: a centre, two perpendicular unit axes and the lengths along them. */
export function minAreaRect(points) {
  const hull = convexHull(points);
  let best = null;
  for (let i = 0; i < hull.length; i += 1) {
    const p = hull[i];
    const q = hull[(i + 1) % hull.length];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (len === 0) continue;
    const u = [(q[0] - p[0]) / len, (q[1] - p[1]) / len];
    const v = [-u[1], u[0]];
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const h of hull) {
      const pu = h[0] * u[0] + h[1] * u[1];
      const pv = h[0] * v[0] + h[1] * v[1];
      if (pu < minU) minU = pu;
      if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv;
      if (pv > maxV) maxV = pv;
    }
    const area = (maxU - minU) * (maxV - minV);
    if (!best || area < best.area) {
      const cu = (minU + maxU) / 2;
      const cv = (minV + maxV) / 2;
      best = {
        area,
        cx: u[0] * cu + v[0] * cv,
        cy: u[1] * cu + v[1] * cv,
        u,
        v,
        lu: maxU - minU,
        lv: maxV - minV,
      };
    }
  }
  return best;
}

/**
 * Four corners (top-left, top-right, bottom-right, bottom-left, in the direction the text reads) of a rotated
 * rectangle. Text is read along the longer side; a roughly square one reads along whichever side is closer to
 * horizontal. Steep text reads top to bottom, which the recognizer gets as a quarter turn.
 */
export function textQuad(rect, grow = 0) {
  const { u, v } = rect;
  const lu = rect.lu + 2 * grow;
  const lv = rect.lv + 2 * grow;
  const elongated = Math.max(lu, lv) / Math.max(1e-6, Math.min(lu, lv)) >= 1.5;
  const useU = elongated ? lu >= lv : Math.abs(u[1]) <= Math.abs(v[1]);
  let d = useU ? [u[0], u[1]] : [v[0], v[1]];
  const ld = useU ? lu : lv;
  const lp = useU ? lv : lu;
  const steep = Math.abs(d[1]) > Math.abs(d[0]);
  if (steep ? d[1] < 0 : d[0] < 0) d = [-d[0], -d[1]];
  const e = [-d[1], d[0]];
  const ox = rect.cx - (d[0] * ld) / 2 - (e[0] * lp) / 2;
  const oy = rect.cy - (d[1] * ld) / 2 - (e[1] * lp) / 2;
  return [
    [ox, oy],
    [ox + d[0] * ld, oy + d[1] * ld],
    [ox + d[0] * ld + e[0] * lp, oy + d[1] * ld + e[1] * lp],
    [ox + e[0] * lp, oy + e[1] * lp],
  ];
}

/** An upright rectangle for laying text over a (possibly tilted) quad: same centre and the same two lengths. */
export function layoutBoxFromQuad(quad) {
  const [q0, q1, , q3] = quad;
  const ld = Math.hypot(q1[0] - q0[0], q1[1] - q0[1]);
  const lp = Math.hypot(q3[0] - q0[0], q3[1] - q0[1]);
  const steep = Math.abs(q1[1] - q0[1]) > Math.abs(q1[0] - q0[0]);
  const w = steep ? lp : ld;
  const h = steep ? ld : lp;
  const cx = (quad[0][0] + quad[1][0] + quad[2][0] + quad[3][0]) / 4;
  const cy = (quad[0][1] + quad[1][1] + quad[2][1] + quad[3][1]) / 4;
  return { x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 };
}

/**
 * Turns the detector's probability map into text boxes. Each connected component becomes its smallest rotated
 * rectangle (so a slanted line is one tight box, not a big square full of background), scored by the mean
 * probability inside that rectangle and then grown by the "unclip" distance.
 * @param {Float32Array|number[]} prob w*h probabilities
 * @returns {{x0:number,y0:number,x1:number,y1:number,score:number,quad:number[][]}[]} boxes in map pixels,
 *   reading order; x0..y1 bound the quad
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
  const rowMin = new Int32Array(height).fill(width);
  const rowMax = new Int32Array(height).fill(-1);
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
      if (x < rowMin[y]) rowMin[y] = x;
      if (x > rowMax[y]) rowMax[y] = x;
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
    // Corner points of the component's pixels: enough to find the smallest rectangle around it.
    const points = [];
    for (let y = y0; y <= y1; y += 1) {
      if (rowMax[y] >= 0) points.push([rowMin[y], y], [rowMax[y] + 1, y], [rowMin[y], y + 1], [rowMax[y] + 1, y + 1]);
      rowMin[y] = width;
      rowMax[y] = -1;
    }
    let rect = minAreaRect(points);
    // Nearly upright: keep it exactly upright instead of a rectangle tilted by a pixel's jitter.
    if (!rect || rect.area >= w * h * 0.97) {
      rect = { cx: x0 + w / 2, cy: y0 + h / 2, u: [1, 0], v: [0, 1], lu: w, lv: h, area: w * h };
    }
    if (Math.min(rect.lu, rect.lv) < minSize) continue;

    // Score = mean probability over the pixels inside the rectangle.
    let sum = 0;
    let count = 0;
    for (let y = y0; y <= y1; y += 1) {
      const row = y * width;
      for (let x = x0; x <= x1; x += 1) {
        const dx = x + 0.5 - rect.cx;
        const dy = y + 0.5 - rect.cy;
        if (Math.abs(dx * rect.u[0] + dy * rect.u[1]) <= rect.lu / 2 && Math.abs(dx * rect.v[0] + dy * rect.v[1]) <= rect.lv / 2) {
          sum += prob[row + x];
          count += 1;
        }
      }
    }
    const score = count > 0 ? sum / count : 0;
    if (score < boxThresh) continue;

    const dist = (rect.lu * rect.lv * unclipRatio) / (2 * (rect.lu + rect.lv));
    const quad = textQuad(rect, dist).map(([x, y]) => [Math.max(0, Math.min(width, x)), Math.max(0, Math.min(height, y))]);
    boxes.push({
      x0: Math.min(...quad.map((q) => q[0])),
      y0: Math.min(...quad.map((q) => q[1])),
      x1: Math.max(...quad.map((q) => q[0])),
      y1: Math.max(...quad.map((q) => q[1])),
      score,
      quad,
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
    quad: b.quad?.map(([x, y]) => [Math.max(0, Math.min(to.width, x * sx)), Math.max(0, Math.min(to.height, y * sy))]),
  }));
}

/** Width of the recognizer input for a crop of this size (height is always REC_HEIGHT). */
export function planRecWidth(cropWidth, cropHeight) {
  const ratio = cropWidth / Math.max(1, cropHeight);
  const scaled = Math.ceil(REC_HEIGHT * ratio);
  return Math.max(REC_MIN_WIDTH, Math.min(REC_MAX_WIDTH, scaled));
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
export function groupLines(lines, { maxGapRatio = 0.9, heightTolerance = 0.45, joinWords = false } = {}) {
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
    const text = g.lines.reduce((prev, line) => {
      const space = joinWords && /[\p{Script=Latin}\d.,!?]$/u.test(prev) && /^[\p{Script=Latin}\d]/u.test(line.text);
      return prev + (space ? ' ' : '') + line.text;
    }, '');
    return { box, lineCount: g.lines.length, text };
  });
}
