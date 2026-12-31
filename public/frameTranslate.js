import { readOcrResponse } from './coverOcr.js';
import { needsTranslation } from './langDetect.js';
import { groupLines, MAX_FRAME_SIDE } from './ocrCore.js';

// Motion blur and small background details often produce spurious words on video frames.
const MIN_FRAME_SCORE = 0.7;

// Draw just the decoded video. DOM subtitles, danmaku and controls must not be read by OCR.
async function recognizeFrame(video, signal) {
  const scale = Math.min(1, MAX_FRAME_SIDE / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement('canvas');
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, width, height);
  const res = await fetch(`/api/ocr/frame?width=${width}&height=${height}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: ctx.getImageData(0, 0, width, height).data,
    signal,
  });
  return readOcrResponse(res);
}

/** Match object-fit: contain, including portrait video in a landscape stage and fullscreen. */
export function frameBounds(video, controls, subtitles) {
  const scale = Math.min(video.clientWidth / video.videoWidth, video.clientHeight / video.videoHeight);
  const width = video.videoWidth * scale;
  const height = video.videoHeight * scale;
  const top = (video.clientHeight - height) / 2;
  const controlsTop = video.clientHeight - controls.offsetHeight;
  const limit = subtitles?.offsetHeight ? Math.min(controlsTop, subtitles.offsetTop - 4) : controlsTop;
  return {
    width, height,
    left: (video.clientWidth - width) / 2, top,
    bottom: Math.min(height, limit - top),
  };
}

/** Size lettering in displayed pixels. OCR boxes include space around the glyphs.
 * For vertical labels the column width, not the length of the column, limits the font.
 */
export function frameTextLayout({ box, lineCount = 1 }, image, bounds) {
  const sx = bounds.width / image.width;
  const sy = bounds.height / image.height;
  const width = (box.x1 - box.x0) * sx;
  const height = (box.y1 - box.y0) * sy;
  const rows = Math.max(1, lineCount);
  const lineHeight = Math.min(width, height / rows);
  const minFont = Math.min(9, lineHeight * 1.2);
  const fontSize = Math.max(minFont, lineHeight * 0.78);
  return {
    cx: (box.x0 + box.x1) * sx / 2,
    cy: (box.y0 + box.y1) * sy / 2,
    fontSize,
    minFont,
    rows,
    maxWidth: Math.min(bounds.width, Math.max(width * 1.8, fontSize * 6)),
  };
}

export function createFrameOverlay({ video, layer, controls, subtitles }) {
  let result = null;

  function draw() {
    layer.replaceChildren();
    if (!result || !video.videoWidth || !video.videoHeight) return;
    const bounds = frameBounds(video, controls, subtitles);
    if (bounds.width <= 0 || bounds.bottom <= 0) return;
    const nodes = result.blocks.map((block) => {
      const spot = frameTextLayout(block, result, bounds);
      const node = document.createElement('div');
      node.className = 'cover-tr-block frame-tr-block';
      node.dir = 'auto';
      node.textContent = block.text;
      node.style.fontSize = `${spot.fontSize}px`;
      node.style.maxWidth = 'none';
      layer.appendChild(node);
      return { node, spot };
    });

    // Fit longer translations using the browser's font metrics before wrapping at word boundaries.
    const widths = nodes.map(({ node }) => node.offsetWidth);
    nodes.forEach(({ node, spot }, i) => {
      const available = spot.maxWidth * spot.rows;
      const fit = Math.max(0.75, Math.min(1, available / Math.max(1, widths[i])));
      node.style.fontSize = `${Math.max(spot.minFont, spot.fontSize * fit)}px`;
      node.style.maxWidth = `${spot.maxWidth}px`;
    });

    // Measure together, then keep the translated boxes inside the picture and above the seek bar.
    const sizes = nodes.map(({ node }) => [node.offsetWidth, node.offsetHeight]);
    const placed = [];
    nodes.forEach(({ node, spot }, i) => {
      const [w, h] = sizes[i];
      const x = Math.max(0, Math.min(bounds.width - w, spot.cx - w / 2));
      const y = Math.max(0, Math.min(bounds.bottom - h, spot.cy - h / 2));
      const nearby = placed.filter((b) => x < b.right && x + w > b.left);
      const candidates = [y, ...nearby.flatMap((b) => [b.top - h - 2, b.bottom + 2])];
      const top = candidates.sort((a, b) => Math.abs(a - y) - Math.abs(b - y)).find((v) =>
        v >= 0 && v + h <= bounds.bottom && nearby.every((b) => v >= b.bottom || v + h <= b.top)
      ) ?? y;
      placed.push({ left: x, right: x + w, top, bottom: top + h });
      node.style.left = `${bounds.left + x}px`;
      node.style.top = `${bounds.top + top}px`;
    });
  }

  const observer = new ResizeObserver(draw);
  observer.observe(video);
  observer.observe(controls);
  observer.observe(subtitles);
  video.addEventListener('resize', draw);
  return (next) => {
    result = next;
    draw();
  };
}

/** A pause owns one cancellable capture. A seek or a settings change invalidates both async stages. */
export function createFrameTranslator({
  video, isEnabled, getTargetLang, translateTexts, render, setBusy, onError,
  recognize = recognizeFrame, delayMs = 300,
}) {
  // A newly attached video also reports video.paused before playback starts.
  let activePause = false;
  let timer;
  let request;
  let recognized = null;

  function clear({ reuseOcr = false } = {}) {
    clearTimeout(timer);
    request?.abort();
    request = null;
    if (!reuseOcr) recognized = null;
    setBusy(false);
    render(null);
  }

  function reset() {
    activePause = false;
    clear();
  }

  function canRead() {
    return activePause && isEnabled() && video.paused && !video.ended && !video.seeking && !video.error &&
      video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
  }

  async function run() {
    if (!canRead()) return;
    request = new AbortController();
    const { signal } = request;
    const lang = getTargetLang();
    const current = () => !signal.aborted && canRead() && lang === getTargetLang();
    setBusy(true);
    try {
      const result = recognized || await recognize(video, signal);
      if (!current()) return;
      // Only keep recognized text and coordinates for language changes during this pause.
      recognized = result;
      const { width, height, lines } = result;
      // OCR has no source-language tag. Include Latin text even when the target isn't Chinese.
      const sourceLang = 'und';
      const legible = lines.filter((line) => line.score == null || line.score >= MIN_FRAME_SCORE);
      const groups = groupLines(legible, { maxGapRatio: 0.45, joinWords: true })
        .filter(({ text }) => needsTranslation(text, lang, { sourceLang }));
      if (!groups.length) return;
      const translations = await translateTexts(groups.map((g) => g.text), lang, 'subtitle', { signal, sourceLang });
      if (!current()) return;
      const blocks = groups.map((g, i) => ({ ...g, text: String(translations[i] || '').trim() }))
        .filter((block, i) => block.text && block.text !== groups[i].text);
      if (blocks.length) render({ width, height, blocks });
    } catch (err) {
      if (current()) onError(err);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  function refresh(options) {
    clear(options);
    if (canRead()) timer = setTimeout(run, delayMs);
  }

  video.addEventListener('pause', () => {
    activePause = video.paused && !video.ended;
    refresh();
  });
  video.addEventListener('seeking', () => clear());
  video.addEventListener('seeked', () => refresh());
  video.addEventListener('loadeddata', () => refresh());
  for (const event of ['play', 'ended', 'emptied', 'error']) video.addEventListener(event, reset);
  return { refresh, reset };
}
