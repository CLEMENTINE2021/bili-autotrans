/**
 * Translates the text printed on video covers.
 *
 *   mode     'off' | 'hover' (translate a cover when the pointer rests on it) | 'all' (translate every cover
 *            that scrolls into view)
 *   display  'hover' (show the translation only while the pointer is on the cover) | 'always'
 *
 * Reading the text is done by the OCR worker (coverOcr.js), translating it by the local translation model.
 * Neither runs unless the matching model is installed; the first time one is missing, `onMissingModel` is
 * called once so the page can point the user at the model manager.
 */
import { groupLines } from './ocrCore.js?v=1';
import { needsResidualTranslation } from './langDetect.js?v=5';

export const COVER_SETTINGS_KEY = 'biliAutoTrans.coverTranslate';
export const COVER_MODES = ['off', 'hover', 'all'];
export const COVER_DISPLAYS = ['hover', 'always'];
const DEFAULT_SETTINGS = { mode: 'hover', display: 'hover' };
const HOVER_DELAY_MS = 250;
const MAX_CACHED_RESULTS = 300;

export function normalizeCoverSettings(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    mode: COVER_MODES.includes(value.mode) ? value.mode : DEFAULT_SETTINGS.mode,
    display: COVER_DISPLAYS.includes(value.display) ? value.display : DEFAULT_SETTINGS.display,
  };
}

export function loadCoverSettings(storage = globalThis.localStorage) {
  try {
    return normalizeCoverSettings(JSON.parse(storage?.getItem(COVER_SETTINGS_KEY) || '{}'));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

const WIDE_CHAR = /[\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]/;
const TOKEN = /[\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]|[^\s\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]+/g;
const LATIN_EM = 0.6; // average advance of bold Latin lettering, in em
const SPACE_EM = 0.3;
const LINE_HEIGHT = 1.15;

function tokenWidth(token) {
  return WIDE_CHAR.test(token[0]) ? 1 : token.length * LATIN_EM;
}

/** Greedy word wrap; returns the lines, or null when a single word is wider than `width`. */
function wrapTokens(tokens, width, fontSize) {
  const lines = [];
  let line = '';
  let lineWidth = 0;
  for (const token of tokens) {
    const w = tokenWidth(token) * fontSize;
    if (w > width) return null;
    const gap = line && !WIDE_CHAR.test(token[0]) && !WIDE_CHAR.test(line[line.length - 1]) ? SPACE_EM * fontSize : 0;
    if (line && lineWidth + gap + w > width) {
      lines.push(line);
      line = token;
      lineWidth = w;
    } else {
      line += (gap ? ' ' : '') + token;
      lineWidth += gap + w;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * Lays a translation over the spot where the original lettering was: as large as the original (but never
 * smaller than a readable minimum), wrapped at word boundaries, and allowed to grow wider and taller than the
 * original box around the same centre. Sizes are in cover pixels.
 * @returns {{ lines: string[], fontSize: number, cx: number, cy: number }}
 */
export function layoutBlock(text, box, cover, lineCount = 1) {
  // `cover.displayWidth` is how wide the cover is drawn on screen; lettering is never smaller than 9 screen px.
  const screenMin = cover.displayWidth > 0 ? (9 * cover.width) / cover.displayWidth : 0;
  const tokens = String(text).match(TOKEN) || [];
  const w = box.x1 - box.x0;
  const h = box.y1 - box.y0;
  const maxWidth = cover.width * 0.94;
  // The largest size at which the longest word still fits on one line; a word is never cut.
  const longestEm = Math.max(1, ...tokens.map(tokenWidth));
  const widthCap = maxWidth / longestEm;
  const minFont = Math.min(Math.max(8, cover.width * 0.04, screenMin), widthCap);
  // The original lettering's size is the height of one of its lines.
  const maxFont = Math.min(Math.max(minFont, (h / Math.max(1, lineCount)) * 0.9), widthCap);
  const coverHeight = cover.height * 0.92;
  const maxHeight = Math.min(coverHeight, Math.max(h * 1.4, minFont * LINE_HEIGHT * 2));

  let chosen = null;
  for (let fontSize = maxFont; fontSize >= minFont && !chosen; fontSize *= 0.92) {
    for (const width of [w, w * 1.5, w * 2.2, maxWidth]) {
      const lines = wrapTokens(tokens, Math.min(width, maxWidth), fontSize);
      if (lines && lines.length * fontSize * LINE_HEIGHT <= maxHeight) {
        chosen = { lines, fontSize };
        break;
      }
    }
  }
  if (!chosen) {
    // Too much text for a readable size: keep shrinking until it fits on the cover at all.
    let fontSize = minFont;
    let lines = wrapTokens(tokens, maxWidth, fontSize) || [String(text)];
    while (lines.length * fontSize * LINE_HEIGHT > coverHeight && fontSize > 6) {
      fontSize *= 0.92;
      lines = wrapTokens(tokens, maxWidth, fontSize) || lines;
    }
    chosen = { lines, fontSize };
  }

  const widest = Math.max(...chosen.lines.map((line) => Array.from(line).reduce((sum, ch) => sum + tokenWidth(ch), 0)));
  const blockWidth = Math.min(maxWidth, widest * chosen.fontSize + chosen.fontSize * 0.6);
  const blockHeight = chosen.lines.length * chosen.fontSize * LINE_HEIGHT + chosen.fontSize * 0.3;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  return {
    lines: chosen.lines,
    fontSize: chosen.fontSize,
    cx: clamp((box.x0 + box.x1) / 2, blockWidth / 2, cover.width - blockWidth / 2),
    cy: clamp((box.y0 + box.y1) / 2, blockHeight / 2, cover.height - blockHeight / 2),
  };
}

/**
 * @param {object} deps
 * @param {{ recognize: Function, reset: Function }} deps.ocr
 * @param {(texts: string[], targetLang: string) => Promise<string[]>} deps.translateTexts
 * @param {() => string} deps.getTargetLang
 * @param {(category: 'ocr'|'translate') => void} [deps.onMissingModel]
 */
export function createCoverTranslator({
  ocr,
  translateTexts,
  getTargetLang,
  onMissingModel = () => {},
  settings = DEFAULT_SETTINGS,
  saveSettings = () => {},
  root = typeof document !== 'undefined' ? document.body : null,
  observeVisible = null,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let current = normalizeCoverSettings(settings);
  const attached = new Map(); // element -> { url, state: 'idle'|'working'|'done'|'none', timer }
  const results = new Map(); // `${lang}\n${url}` -> Promise<{ width, height, blocks }>
  const missingReported = new Set();
  let observer = null;

  function applyRootState() {
    if (!root) return;
    root.dataset.coverMode = current.mode;
    root.dataset.coverDisplay = current.display;
  }

  /** Off, or the site language is Chinese (Chinese lettering on a cover needs no translation). */
  function isActive() {
    return current.mode !== 'off' && getTargetLang() !== 'zh';
  }

  function reportMissing(category) {
    if (missingReported.has(category)) return;
    missingReported.add(category);
    onMissingModel(category);
  }

  async function translateCover(url, lang) {
    const key = `${lang}\n${url}`;
    const cached = results.get(key);
    if (cached) return cached;
    const promise = (async () => {
      const ocrResult = await ocr.recognize(url, { priority: true });
      const groups = groupLines(ocrResult.lines);
      const wanted = groups.filter((g) => needsResidualTranslation(g.text, lang));
      if (wanted.length === 0) return { width: ocrResult.width, height: ocrResult.height, blocks: [] };
      const translated = await translateTexts(
        wanted.map((g) => g.text),
        lang
      );
      const blocks = [];
      wanted.forEach((group, i) => {
        const text = String(translated[i] || '').trim();
        if (text && text !== group.text) blocks.push({ box: group.box, text, lineCount: group.lineCount });
      });
      return { width: ocrResult.width, height: ocrResult.height, blocks };
    })();
    results.set(key, promise);
    promise.catch(() => {
      if (results.get(key) === promise) results.delete(key);
    });
    if (results.size > MAX_CACHED_RESULTS) results.delete(results.keys().next().value);
    return promise;
  }

  function renderOverlay(el, result) {
    el.querySelector(':scope > .cover-tr')?.remove();
    if (result.blocks.length === 0) return;
    const layer = document.createElement('div');
    layer.className = 'cover-tr';
    layer.setAttribute('aria-hidden', 'true');
    for (const block of result.blocks) {
      const spot = layoutBlock(
        block.text,
        block.box,
        { width: result.width, height: result.height, displayWidth: el.clientWidth },
        block.lineCount
      );
      const node = document.createElement('div');
      node.className = 'cover-tr-block';
      node.textContent = spot.lines.join('\n');
      node.style.left = `${(spot.cx / result.width) * 100}%`;
      node.style.top = `${(spot.cy / result.height) * 100}%`;
      // `cqw` is 1% of the cover's width, so the lettering scales with the card.
      node.style.fontSize = `${(spot.fontSize / result.width) * 100}cqw`;
      layer.appendChild(node);
    }
    el.appendChild(layer);
  }

  async function run(el) {
    const entry = attached.get(el);
    if (!entry || entry.state !== 'idle' || !isActive()) return;
    entry.state = 'working';
    el.classList.add('cover-working');
    try {
      const result = await translateCover(entry.url, getTargetLang());
      if (attached.get(el) !== entry) return;
      entry.state = result.blocks.length > 0 ? 'done' : 'none';
      renderOverlay(el, result);
    } catch (err) {
      if (attached.get(el) !== entry) return;
      entry.state = 'idle';
      if (err?.code === 'MODEL_NOT_INSTALLED') {
        // The OCR model and the translation model both report this code; the category says which.
        reportMissing(err.category || 'ocr');
        entry.state = 'blocked';
      }
    } finally {
      el.classList.remove('cover-working');
    }
  }

  function scheduleHover(el) {
    const entry = attached.get(el);
    if (!entry || !isActive() || entry.state !== 'idle') return;
    clearTimer(entry.timer);
    entry.timer = setTimer(() => run(el), HOVER_DELAY_MS);
  }

  function cancelHover(el) {
    const entry = attached.get(el);
    if (entry) clearTimer(entry.timer);
  }

  function ensureObserver() {
    if (observer || !observeVisible) return;
    observer = observeVisible((el) => {
      if (current.mode === 'all') run(el);
    });
  }

  /** Starts handling a cover element (the `.thumb` wrapper); `url` is the cover image address. */
  function attach(el, url) {
    if (!el || !url) return;
    detach(el);
    // Cards that left the page (a new list, another video) must not pile up.
    if (attached.size > 150) {
      for (const old of [...attached.keys()]) if (old.isConnected === false) detach(old);
    }
    attached.set(el, { url, state: 'idle', timer: null });
    el.classList.add('cover-tr-host');
    el.addEventListener('mouseenter', onEnter);
    el.addEventListener('mouseleave', onLeave);
    ensureObserver();
    if (current.mode === 'all') observer?.observe(el);
  }

  function onEnter(event) {
    scheduleHover(event.currentTarget);
  }

  function onLeave(event) {
    cancelHover(event.currentTarget);
  }

  function detach(el) {
    const entry = attached.get(el);
    if (!entry) return;
    clearTimer(entry.timer);
    el.removeEventListener('mouseenter', onEnter);
    el.removeEventListener('mouseleave', onLeave);
    observer?.unobserve?.(el);
    attached.delete(el);
  }

  function setSettings(next) {
    const before = current;
    current = normalizeCoverSettings({ ...current, ...next });
    saveSettings(current);
    applyRootState();
    if (current.mode === 'all' && before.mode !== 'all') {
      ensureObserver();
      for (const el of attached.keys()) observer?.observe(el);
    } else if (current.mode !== 'all' && before.mode === 'all') {
      for (const el of attached.keys()) observer?.unobserve?.(el);
    }
    return current;
  }

  /** Forgets everything learned so far (after a language change or a model install). */
  function reset({ resetOcr = true } = {}) {
    results.clear();
    missingReported.clear();
    if (resetOcr) ocr.reset?.();
    for (const [el, entry] of attached) {
      clearTimer(entry.timer);
      entry.state = 'idle';
      el.querySelector(':scope > .cover-tr')?.remove();
      if (current.mode === 'all') {
        observer?.unobserve?.(el);
        observer?.observe?.(el);
      }
    }
  }

  applyRootState();
  return { attach, detach, setSettings, getSettings: () => ({ ...current }), reset };
}

/** IntersectionObserver wrapper: calls onVisible(el) once each element comes near the viewport. */
export function createVisibilityObserver(onVisible) {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        onVisible(entry.target);
      }
    },
    { rootMargin: '120px' }
  );
  return observer;
}
