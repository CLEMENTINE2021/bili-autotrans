import { needsTranslation as needsTranslationForTarget } from './langDetect.js?v=5';

const MAX_SUBTITLE_CACHE = 4000;
const LOOKAHEAD_BACK_SEC = 3;
const LOOKAHEAD_AHEAD_SEC = 90;
const LOOKAHEAD_MAX_CUES = 16;
const SUBTITLE_BATCH_SIZE = 4;
const DISPLAY_TARGET_WEIGHT = 22;
const DISPLAY_SINGLE_MAX_WEIGHT = 27;

const DISPLAY_STRONG_BREAK_RE = /[.!?。！？]['"”’)]?$/;
const DISPLAY_CLAUSE_BREAK_RE = /[,;:—，、；：]$/;
const DISPLAY_CONJUNCTION_RE =
  /^(and|but|so|or|because|since|when|while|which|that|if|then|though|although)\b/i;

export function measureSubtitleWeight(text) {
  let weight = 0;
  for (const ch of String(text || '')) {
    if (/\s/.test(ch)) {
      weight += 0.25;
    } else if (/[\u0021-\u007e]/.test(ch)) {
      weight += 0.52;
    } else {
      weight += 1;
    }
  }
  return weight;
}

function findBalancedSplitIndex(rem, targetCount) {
  const totalWeight = measureSubtitleWeight(rem);
  const idealWeight = totalWeight / targetCount;
  let bestIdx = -1;
  let bestCost = Infinity;
  let prefixWeight = 0;

  for (let i = 1; i < rem.length; i++) {
    const ch = rem[i - 1];
    prefixWeight += measureSubtitleWeight(ch);
    const next = rem[i];
    const remainingWeight = totalWeight - prefixWeight;

    if (/[A-Za-z0-9'’]/.test(ch) && /[A-Za-z0-9'’]/.test(next)) continue;
    if (/[.,!?;:。，！？；：、…—)\]"']/.test(next)) continue;
    if (prefixWeight < 6 || remainingWeight < 5) continue;

    const before = rem.slice(0, i).trimEnd();
    const afterTrimmed = rem.slice(i).trimStart();
    let penalty = 6.2;
    if (DISPLAY_STRONG_BREAK_RE.test(before)) {
      penalty = 0;
    } else if (DISPLAY_CLAUSE_BREAK_RE.test(before)) {
      penalty = 1.4;
    } else if (/\s/.test(ch) || /\s/.test(next)) {
      penalty = DISPLAY_CONJUNCTION_RE.test(afterTrimmed) ? 2.6 : 4.6;
    }

    const cost = Math.abs(prefixWeight - idealWeight) * 0.65 + penalty;
    if (cost < bestCost) {
      bestCost = cost;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Splits a full translated (or original) sentence into balanced 1-line display segments
 * only after full-sentence translation has completed cleanly.
 */
export function splitTextForDisplaySegments(
  text,
  { targetWeight = DISPLAY_TARGET_WEIGHT, maxSingleWeight = DISPLAY_SINGLE_MAX_WEIGHT } = {}
) {
  const str = String(text || '').replace(/\s+/g, ' ').trim();
  if (!str) return [];
  const totalWeight = measureSubtitleWeight(str);
  if (totalWeight <= maxSingleWeight) {
    return [str];
  }

  const targetCount = Math.max(2, Math.ceil(totalWeight / targetWeight));
  const out = [];
  let rem = str;
  for (let cut = targetCount; cut > 1; cut--) {
    if (measureSubtitleWeight(rem) <= maxSingleWeight) break;
    const splitIdx = findBalancedSplitIndex(rem, cut);
    if (splitIdx <= 0) break;
    const head = rem.slice(0, splitIdx).trim();
    const tail = rem.slice(splitIdx).trim();
    if (!head || !tail) break;
    out.push(head);
    rem = tail;
  }
  if (rem) out.push(rem);
  return out;
}

/**
 * Splits a long subtitle text across `[fromSec, toSec]` proportionally to segment weight.
 */
export function splitCueForTimedDisplay(text, fromSec, toSec, opts) {
  const start = Math.max(0, Number(fromSec) || 0);
  const end = Math.max(start + 0.25, Number(toSec) || start + 0.25);
  const segs = splitTextForDisplaySegments(text, opts);
  if (segs.length <= 1) {
    return segs.length === 1 ? [{ from: start, to: end, text: segs[0] }] : [];
  }
  const weights = segs.map((s) => Math.max(1, measureSubtitleWeight(s)));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const totalDur = end - start;
  let cursor = start;
  return segs.map((segText, idx) => {
    const share = weights[idx] / totalWeight;
    const segFrom = cursor;
    const segTo = idx === segs.length - 1 ? end : segFrom + totalDur * share;
    cursor = segTo;
    return {
      from: Number(segFrom.toFixed(3)),
      to: Number(segTo.toFixed(3)),
      text: segText,
    };
  });
}

export function pickTimedSegmentAtTime(segments, currentTime) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return { idx: 0, text: '' };
  }
  if (segments.length === 1) {
    return { idx: 0, text: segments[0].text };
  }
  const t = Number(currentTime) || 0;
  for (let i = 0; i < segments.length; i++) {
    if (t <= segments[i].to || i === segments.length - 1) {
      return { idx: i, text: segments[i].text };
    }
  }
  return { idx: segments.length - 1, text: segments[segments.length - 1].text };
}

/**
 * Finds all subtitle cues active at `timeSec` in an array sorted by `from`.
 */
export function findActiveSubtitles(items, timeSec, maxCueDuration = 30) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const t = Number(timeSec);
  if (!Number.isFinite(t) || t < 0) return [];

  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid].from <= t) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const active = [];
  for (let i = lo - 1; i >= 0; i--) {
    const cue = items[i];
    if (t - cue.from > maxCueDuration) {
      break;
    }
    if (cue.from <= t && cue.to >= t) {
      active.push(cue);
    }
  }
  active.reverse();
  return active;
}

export function formatVttTimestamp(seconds) {
  const safeMs = Math.max(0, Math.round((Number(seconds) || 0) * 1000));
  const hrs = Math.floor(safeMs / 3_600_000);
  const mins = Math.floor((safeMs % 3_600_000) / 60_000);
  const secs = Math.floor((safeMs % 60_000) / 1000);
  const ms = safeMs % 1000;
  return (
    `${String(hrs).padStart(2, '0')}:` +
    `${String(mins).padStart(2, '0')}:` +
    `${String(secs).padStart(2, '0')}.` +
    `${String(ms).padStart(3, '0')}`
  );
}

/**
 * Builds a standard WebVTT string with optional bilingual lines.
 */
export function buildWebVttContent(items, { getTranslation, bilingual = true } = {}) {
  const lines = ['WEBVTT', ''];
  if (!Array.isArray(items)) return lines.join('\n');

  for (const cue of items) {
    const original = String(cue.content || '').trim();
    if (!original) continue;
    const translated = typeof getTranslation === 'function' ? getTranslation(original) : undefined;
    const hasTr = Boolean(translated && translated !== original);
    const primarySlices = splitCueForTimedDisplay(hasTr ? translated : original, cue.from, cue.to);
    const origSlices = hasTr && bilingual ? splitTextForDisplaySegments(original) : [];

    for (let i = 0; i < primarySlices.length; i++) {
      const slice = primarySlices[i];
      lines.push(`${formatVttTimestamp(slice.from)} --> ${formatVttTimestamp(slice.to)}`);
      lines.push(slice.text);
      if (hasTr && bilingual && origSlices.length > 0) {
        const origIdx = Math.min(
          origSlices.length - 1,
          Math.floor((i * origSlices.length) / primarySlices.length)
        );
        lines.push(origSlices[origIdx]);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

/**
 * Synchronizes BCC subtitles with `<video>` playback and progressively pre-translates
 * the active time window via `/api/translate` (`mode: 'subtitle'`).
 */
export class SubtitleRenderer {
  constructor(overlayEl, videoEl, { onTranslatorStatus, onTranslateError, onProgress } = {}) {
    this.overlayEl = overlayEl;
    this.videoEl = videoEl;
    this.onTranslatorStatus = onTranslatorStatus;
    this.onTranslateError = onTranslateError;
    this.onProgress = onProgress;

    this.items = [];
    this.maxCueDuration = 30;
    this.enabled = true;
    this.translateEnabled = true;
    this.nativeMatchesTarget = false;
    this.sourceLang = '';
    this.bilingual = true;
    this.targetLang = 'en';

    this.cache = new Map();
    this.generation = 0;
    this.activeAbort = null;
    this.lookaheadTimer = null;
    this.windowInFlight = false;
    this.translatingAll = false;
    this.lastRenderSig = '';
    this.lastLookaheadCheckSec = -Infinity;
    this.displaySplitMemo = new Map();

    this._onTimeUpdate = () => this.renderCurrent();
    this._onSeeked = () => {
      this.lastLookaheadCheckSec = -Infinity;
      this.abortLookahead();
      this.renderCurrent();
      this.scheduleLookahead(30);
    };
    this._onPlay = () => this.scheduleLookahead(50);

    if (this.videoEl) {
      this.videoEl.addEventListener('timeupdate', this._onTimeUpdate);
      this.videoEl.addEventListener('seeked', this._onSeeked);
      this.videoEl.addEventListener('play', this._onPlay);
    }
  }

  getCacheKey(text, targetLang = this.targetLang) {
    return `${targetLang}:${String(text || '').trim()}`;
  }

  getTranslation(text, targetLang = this.targetLang) {
    const key = this.getCacheKey(text, targetLang);
    if (!this.cache.has(key)) return undefined;
    const value = this.cache.get(key);
    this.cache.delete(key);
    this.cache.set(key, value);
    return value;
  }

  setTranslation(text, value, targetLang = this.targetLang) {
    const key = this.getCacheKey(text, targetLang);
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= MAX_SUBTITLE_CACHE) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, value);
  }

  abortLookahead() {
    this.generation += 1;
    if (this.lookaheadTimer !== null) {
      clearTimeout(this.lookaheadTimer);
      this.lookaheadTimer = null;
    }
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    this.windowInFlight = false;
    this.translatingAll = false;
  }

  isActiveTranslationEnabled() {
    return Boolean(this.translateEnabled && !this.nativeMatchesTarget);
  }

  textNeedsTranslation(text, targetLang = this.targetLang) {
    if (this.nativeMatchesTarget) return false;
    return needsTranslationForTarget(text, targetLang, { sourceLang: this.sourceLang });
  }

  shouldTranslateText(text) {
    return this.isActiveTranslationEnabled() && this.textNeedsTranslation(text, this.targetLang);
  }

  setSourceLang(sourceLang) {
    const next = String(sourceLang || '').trim();
    if (next === this.sourceLang) return;
    this.sourceLang = next;
    this.lastLookaheadCheckSec = -Infinity;
    this.lastRenderSig = '';
    this.renderCurrent();
    this.onProgress?.(this.getStats());
    if (this.enabled && this.isActiveTranslationEnabled() && this.items.length > 0) {
      this.scheduleLookahead(40);
    }
  }

  setNativeMatchesTarget(matched) {
    const next = Boolean(matched);
    if (next === this.nativeMatchesTarget) return;
    this.nativeMatchesTarget = next;
    this.lastLookaheadCheckSec = -Infinity;
    if (next) {
      this.abortLookahead();
    } else if (this.enabled && this.translateEnabled && this.items.length > 0) {
      this.scheduleLookahead(40);
    }
    this.lastRenderSig = '';
    this.renderCurrent();
    this.onProgress?.(this.getStats());
  }

  setItems(items) {
    this.abortLookahead();
    this.items = Array.isArray(items) ? items : [];
    let maxDur = 10;
    for (const cue of this.items) {
      const dur = Number(cue.to) - Number(cue.from);
      if (Number.isFinite(dur) && dur > maxDur) {
        maxDur = Math.min(dur, 120);
      }
    }
    this.maxCueDuration = maxDur;
    this.lastRenderSig = '';
    this.lastLookaheadCheckSec = -Infinity;
    this.displaySplitMemo = new Map();
    this.renderCurrent();
    this.onProgress?.(this.getStats());
    if (this.enabled && this.isActiveTranslationEnabled() && this.items.length > 0) {
      this.scheduleLookahead(40);
    }
  }

  appendItems(newItems) {
    if (!Array.isArray(newItems) || newItems.length === 0) return;
    let maxDur = this.maxCueDuration || 10;
    for (const cue of newItems) {
      this.items.push(cue);
      const dur = Number(cue.to) - Number(cue.from);
      if (Number.isFinite(dur) && dur > maxDur) {
        maxDur = Math.min(dur, 120);
      }
    }
    this.maxCueDuration = maxDur;
    this.lastRenderSig = '';
    this.renderCurrent();
    this.onProgress?.(this.getStats());
    if (
      this.enabled &&
      this.isActiveTranslationEnabled() &&
      !this.windowInFlight &&
      !this.translatingAll &&
      this.lookaheadTimer === null
    ) {
      this.scheduleLookahead(30);
    }
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    this.lastLookaheadCheckSec = -Infinity;
    if (!this.enabled) {
      this.abortLookahead();
    } else if (this.isActiveTranslationEnabled() && this.items.length > 0) {
      this.scheduleLookahead(40);
    }
    this.lastRenderSig = '';
    this.renderCurrent();
  }

  setTranslateEnabled(enabled) {
    const next = Boolean(enabled);
    if (next === this.translateEnabled) return;
    this.translateEnabled = next;
    this.lastLookaheadCheckSec = -Infinity;
    if (!this.translateEnabled) {
      this.abortLookahead();
    } else if (this.enabled && this.isActiveTranslationEnabled() && this.items.length > 0) {
      this.scheduleLookahead(40);
    }
    this.lastRenderSig = '';
    this.renderCurrent();
    this.onProgress?.(this.getStats());
  }

  setBilingual(bilingual) {
    this.bilingual = Boolean(bilingual);
    this.lastRenderSig = '';
    this.renderCurrent();
  }

  setTargetLang(langCode) {
    const next = String(langCode || 'en').trim() || 'en';
    if (next === this.targetLang) return;
    this.targetLang = next;
    this.abortLookahead();
    this.lastRenderSig = '';
    this.lastLookaheadCheckSec = -Infinity;
    this.displaySplitMemo = new Map();
    this.renderCurrent();
    this.onProgress?.(this.getStats());
    if (this.enabled && this.isActiveTranslationEnabled() && this.items.length > 0) {
      this.scheduleLookahead(40);
    }
  }

  getStats() {
    if (this.nativeMatchesTarget) {
      return {
        total: this.items.length,
        translatable: 0,
        translated: 0,
      };
    }
    let translated = 0;
    let translatable = 0;
    for (const cue of this.items) {
      if (!this.textNeedsTranslation(cue.content, this.targetLang)) {
        continue;
      }
      translatable += 1;
      if (this.getTranslation(cue.content, this.targetLang) !== undefined) {
        translated += 1;
      }
    }
    return {
      total: this.items.length,
      translatable,
      translated,
    };
  }

  exportVtt() {
    const activeTr = this.isActiveTranslationEnabled();
    return buildWebVttContent(this.items, {
      getTranslation: activeTr
        ? (text) => this.getTranslation(text, this.targetLang)
        : null,
      bilingual: activeTr && this.bilingual,
    });
  }

  getTimedSlices(text, from, to) {
    const key = `${from}:${to}:${text}`;
    let slices = this.displaySplitMemo.get(key);
    if (!slices) {
      slices = splitCueForTimedDisplay(text, from, to);
      if (this.displaySplitMemo.size > 1000) {
        this.displaySplitMemo.clear();
      }
      this.displaySplitMemo.set(key, slices);
    }
    return slices;
  }

  renderCurrent() {
    if (!this.overlayEl) return;
    if (!this.enabled || this.items.length === 0) {
      if (!this.overlayEl.classList.contains('hidden')) {
        this.overlayEl.innerHTML = '';
        this.overlayEl.classList.add('hidden');
        this.lastRenderSig = '';
      }
      return;
    }

    const currentTime = Number(this.videoEl?.currentTime) || 0;
    const activeCues = findActiveSubtitles(this.items, currentTime, this.maxCueDuration);
    if (
      this.enabled &&
      this.isActiveTranslationEnabled() &&
      !this.windowInFlight &&
      !this.translatingAll &&
      this.lookaheadTimer === null
    ) {
      const needsImmediate = activeCues.some(
        (c) =>
          this.textNeedsTranslation(c.content, this.targetLang) &&
          this.getTranslation(c.content, this.targetLang) === undefined
      );
      if (needsImmediate || Math.abs(currentTime - this.lastLookaheadCheckSec) >= 15) {
        this.lastLookaheadCheckSec = currentTime;
        this.scheduleLookahead(needsImmediate ? 20 : 120);
      }
    }

    if (activeCues.length === 0) {
      if (!this.overlayEl.classList.contains('hidden')) {
        this.overlayEl.innerHTML = '';
        this.overlayEl.classList.add('hidden');
        this.lastRenderSig = '';
      }
      return;
    }

    const visibleCues = activeCues.length > 2 ? activeCues.slice(-2) : activeCues;
    const renderItems = [];
    const parts = [];
    for (const cue of visibleCues) {
      const needTr = this.shouldTranslateText(cue.content);
      const translated = needTr ? this.getTranslation(cue.content, this.targetLang) : cue.content;
      const isPending = needTr && translated === undefined;
      const primaryFull = isPending ? cue.content : translated;
      const primarySlices = this.getTimedSlices(primaryFull, cue.from, cue.to);
      const primaryActive = pickTimedSegmentAtTime(primarySlices, currentTime);

      let secondaryText = '';
      let secondaryIdx = -1;
      if (!isPending && this.bilingual && needTr && translated !== cue.content) {
        const origSlices = this.getTimedSlices(cue.content, cue.from, cue.to);
        const origActive = pickTimedSegmentAtTime(origSlices, currentTime);
        secondaryText = origActive.text;
        secondaryIdx = origActive.idx;
      }

      renderItems.push({
        isPending,
        primaryText: primaryActive.text,
        secondaryText,
      });
      parts.push(`${cue.index}:${isPending ? 'p' : 't'}:${primaryActive.idx}:${secondaryIdx}:${primaryActive.text}`);
    }
    const sig = `${this.targetLang}|${this.bilingual}|${this.isActiveTranslationEnabled()}|${parts.join('|')}`;
    if (sig === this.lastRenderSig) return;
    this.lastRenderSig = sig;

    const frag = document.createDocumentFragment();
    for (const item of renderItems) {
      const lineBox = document.createElement('div');
      lineBox.className = 'subtitle-cue-box';

      const primaryEl = document.createElement('div');
      primaryEl.className = item.isPending ? 'subtitle-primary pending' : 'subtitle-primary';
      primaryEl.textContent = item.primaryText;
      lineBox.appendChild(primaryEl);

      if (item.secondaryText) {
        const secondaryEl = document.createElement('div');
        secondaryEl.className = 'subtitle-secondary';
        secondaryEl.textContent = item.secondaryText;
        lineBox.appendChild(secondaryEl);
      }

      frag.appendChild(lineBox);
    }

    this.overlayEl.innerHTML = '';
    this.overlayEl.appendChild(frag);
    this.overlayEl.classList.remove('hidden');
  }

  scheduleLookahead(delayMs = 80) {
    if (!this.enabled || !this.isActiveTranslationEnabled() || this.items.length === 0 || this.translatingAll) return;
    if (this.lookaheadTimer !== null) {
      clearTimeout(this.lookaheadTimer);
    }
    this.lookaheadTimer = setTimeout(() => {
      this.lookaheadTimer = null;
      this.runLookaheadLoop();
    }, delayMs);
  }

  collectUntranslatedWindow() {
    const now = Number(this.videoEl?.currentTime) || 0;
    const minFrom = Math.max(0, now - LOOKAHEAD_BACK_SEC);
    const maxFrom = now + LOOKAHEAD_AHEAD_SEC;
    const uniqueTexts = [];
    const seen = new Set();

    for (const cue of this.items) {
      if (cue.to < minFrom) continue;
      if (cue.from > maxFrom) break;
      const txt = String(cue.content || '').trim();
      if (!txt || seen.has(txt)) continue;
      if (!this.shouldTranslateText(txt)) continue;
      if (this.getTranslation(txt, this.targetLang) !== undefined) continue;
      seen.add(txt);
      uniqueTexts.push(txt);
      if (uniqueTexts.length >= LOOKAHEAD_MAX_CUES) break;
    }
    return uniqueTexts;
  }

  async translateSlice(texts, targetLang, gen, signal) {
    const res = await fetch('/api/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        texts,
        mode: 'subtitle',
        targetLang,
        ...(this.sourceLang ? { sourceLang: this.sourceLang } : {}),
      }),
      signal,
    });
    const json = await res.json();
    if (!res.ok || !json.ok) {
      throw new Error(json.error || `HTTP ${res.status}`);
    }
    if (gen !== this.generation || targetLang !== this.targetLang) {
      return false;
    }
    this.onTranslatorStatus?.(json.translator);
    const translatedList = json.translations || [];
    for (let i = 0; i < texts.length; i++) {
      this.setTranslation(texts[i], translatedList[i] || texts[i], targetLang);
    }
    this.lastRenderSig = '';
    this.renderCurrent();
    this.onProgress?.(this.getStats());
    return true;
  }

  async runLookaheadLoop() {
    if (
      !this.enabled ||
      !this.isActiveTranslationEnabled() ||
      this.windowInFlight ||
      this.translatingAll ||
      this.items.length === 0
    ) {
      return;
    }

    const gen = this.generation;
    const targetLang = this.targetLang;
    const candidates = this.collectUntranslatedWindow();
    if (candidates.length === 0) return;

    this.windowInFlight = true;
    this.activeAbort = new AbortController();

    try {
      for (let i = 0; i < candidates.length; i += SUBTITLE_BATCH_SIZE) {
        if (gen !== this.generation || !this.enabled || !this.isActiveTranslationEnabled() || targetLang !== this.targetLang) {
          break;
        }
        const batch = candidates.slice(i, i + SUBTITLE_BATCH_SIZE);
        await this.translateSlice(batch, targetLang, gen, this.activeAbort.signal);
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        this.onTranslateError?.(err.message || '字幕翻译失败');
      }
    } finally {
      if (gen === this.generation) {
        this.activeAbort = null;
        this.windowInFlight = false;
      }
    }
  }

  async translateAllRemaining() {
    if (this.items.length === 0 || !this.isActiveTranslationEnabled()) return;
    this.abortLookahead();

    const gen = this.generation;
    const targetLang = this.targetLang;
    const pending = [];
    const seen = new Set();

    for (const cue of this.items) {
      const txt = String(cue.content || '').trim();
      if (!txt || seen.has(txt)) continue;
      if (!this.textNeedsTranslation(txt, targetLang)) continue;
      if (this.getTranslation(txt, targetLang) !== undefined) continue;
      seen.add(txt);
      pending.push(txt);
    }
    if (pending.length === 0) return;

    this.translatingAll = true;
    this.activeAbort = new AbortController();
    try {
      for (let i = 0; i < pending.length; i += SUBTITLE_BATCH_SIZE) {
        if (gen !== this.generation || !this.isActiveTranslationEnabled() || targetLang !== this.targetLang) {
          break;
        }
        const batch = pending.slice(i, i + SUBTITLE_BATCH_SIZE);
        await this.translateSlice(batch, targetLang, gen, this.activeAbort.signal);
      }
    } finally {
      if (gen === this.generation) {
        this.activeAbort = null;
        this.translatingAll = false;
      }
    }
  }

  destroy() {
    this.abortLookahead();
    if (this.videoEl) {
      this.videoEl.removeEventListener('timeupdate', this._onTimeUpdate);
      this.videoEl.removeEventListener('seeked', this._onSeeked);
      this.videoEl.removeEventListener('play', this._onPlay);
    }
  }
}
