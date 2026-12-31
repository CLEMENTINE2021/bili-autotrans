import { hasChinese, needsResidualTranslation, needsTranslation as needsTranslationForTarget } from './langDetect.js';

export { needsTranslationForTarget };

const SCROLL_DURATION_SEC = 7.5;
const FIXED_DURATION_SEC = 4.0;
const LANE_HEIGHT_PX = 34;

export const DENSITY_PROFILES = {
  sparse: { maxActive: 20, heightRatio: 0.65, minGapPx: 38, fixedMaxLanes: 2 },
  balanced: { maxActive: 38, heightRatio: 0.8, minGapPx: 26, fixedMaxLanes: 3 },
  full: { maxActive: 75, heightRatio: 0.92, minGapPx: 16, fixedMaxLanes: 4 },
};
const PREFETCH_LOOKAHEAD_SEC = 12;
const BATCH_SIZE = 4;
const MAX_CACHE_SIZE = 4000;

function normalizeCacheKey(text) {
  return String(text || '').replace(/(哈|啊|哦|呵){4,}/g, '$1$1$1');
}

/**
 * Picks the first scrolling lane whose trailing entry's reserved right edge clears stageWidth.
 */
export function findNonOverlappingScrollLane(scrollLaneLastEntry, maxLanes, stageWidth, minGapPx) {
  for (let i = 0; i < maxLanes; i++) {
    const prev = scrollLaneLastEntry[i];
    if (!prev || prev.removed) {
      return i;
    }
    const prevWidth = Math.max(prev.width || 0, prev.reservedWidth || 0);
    if (prev.x + prevWidth + minGapPx <= stageWidth) {
      return i;
    }
  }
  return -1;
}

export function hasHorizontalOverlap(aX, aWidth, bX, bWidth, minGapPx = 12) {
  return aX < bX + bWidth + minGapPx && bX < aX + aWidth + minGapPx;
}

/**
 * Browser-side danmaku overlay synced to HTMLVideoElement time, play/pause, seek, and playbackRate.
 * Prefetches missing translations and updates any matching comments already on screen.
 */
export class DanmakuRenderer {
  constructor(layerEl, videoEl, { translateTexts, onTranslateError } = {}) {
    this.layerEl = layerEl;
    this.videoEl = videoEl;
    this.translateTexts = translateTexts;
    this.onTranslateError = onTranslateError;

    this.items = [];
    this.nextIndex = 0;
    this.enabled = true;
    this.translateEnabled = true;
    this.targetLang = 'en';
    this.opacity = 0.95;
    this.density = 'balanced';

    this.activeScroll = [];
    this.activeFixed = [];
    this.scrollLaneLastEntry = [];
    this.topLaneUntil = [];
    this.bottomLaneUntil = [];
    this.nextSpawnSeq = 0;
    this.rafId = null;
    this.lastFrameMs = 0;

    this.translationCache = new Map();
    this.translationRequest = null;
    this.nextCheckMs = 0;

    this.stageWidth = layerEl.clientWidth || 800;
    this.stageHeight = layerEl.clientHeight || 400;

    if ('ResizeObserver' in window) {
      this.resizeObserver = new ResizeObserver(() => {
        this.stageWidth = this.layerEl.clientWidth || 800;
        this.stageHeight = this.layerEl.clientHeight || 400;
      });
      this.resizeObserver.observe(this.layerEl);
    }

    this.onPlay = () => this.startLoop();
    this.onPause = () => this.stopLoop();
    this.onSeeked = () => this.resyncToCurrentTime();

    this.videoEl.addEventListener('play', this.onPlay);
    this.videoEl.addEventListener('pause', this.onPause);
    this.videoEl.addEventListener('ended', this.onPause);
    this.videoEl.addEventListener('seeked', this.onSeeked);
  }

  setItems(items = []) {
    this.items = Array.isArray(items) ? items : [];
    this.resyncToCurrentTime();
    if (this.enabled && !this.videoEl.paused && !this.videoEl.ended) {
      this.startLoop();
    }
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    this.layerEl.classList.toggle('hidden', !this.enabled);
    if (!this.enabled) {
      this.stopLoop();
      this.clearActive();
    } else {
      this.resyncToCurrentTime();
      if (!this.videoEl.paused && !this.videoEl.ended) {
        this.startLoop();
      }
    }
  }

  setTargetLang(targetLang) {
    const next = String(targetLang || 'en').trim().toLowerCase() || 'en';
    if (next === this.targetLang) return;
    this.targetLang = next;
    this.translationCache.clear();
    // The old list can contain official translations in the previous language.
    this.items = [];
    this.resyncToCurrentTime();
  }

  shouldTranslateItem(text, officialTranslated = false) {
    if (this.targetLang === 'zh' || !hasChinese(text)) return false;
    return needsResidualTranslation(text, this.targetLang, { officialTranslated });
  }

  setTranslateEnabled(enabled) {
    if (this.translateEnabled === Boolean(enabled)) return;
    this.translateEnabled = Boolean(enabled);
    if (!this.translateEnabled) this.cancelPendingTranslations();
  }

  setOpacity(value) {
    const num = Number.parseFloat(value);
    this.opacity = Number.isFinite(num) ? Math.min(1, Math.max(0.1, num)) : 0.95;
    this.layerEl.style.opacity = String(this.opacity);
  }

  setDensity(value) {
    this.density = Object.hasOwn(DENSITY_PROFILES, value) ? value : 'balanced';
  }

  getProfile() {
    return DENSITY_PROFILES[this.density] || DENSITY_PROFILES.balanced;
  }

  getScrollSpeed() {
    // Uniform pixel speed per stage width prevents faster wide items overtaking shorter ahead items
    return Math.max(125, Math.min(220, (this.stageWidth + 240) / SCROLL_DURATION_SEC));
  }

  cancelPendingTranslations() {
    this.translationRequest?.abort();
    this.translationRequest = null;
    this.nextCheckMs = 0;
  }

  setCachedTranslation(rawText, translatedText) {
    const key = normalizeCacheKey(rawText);
    if (this.translationCache.has(key)) {
      this.translationCache.delete(key);
    } else if (this.translationCache.size >= MAX_CACHE_SIZE) {
      const oldest = this.translationCache.keys().next().value;
      if (oldest !== undefined) this.translationCache.delete(oldest);
    }
    this.translationCache.set(key, translatedText);
  }

  clearActive() {
    this.cancelPendingTranslations();
    for (const entry of this.activeScroll) {
      entry.removed = true;
      entry.el.remove();
    }
    for (const entry of this.activeFixed) {
      entry.removed = true;
      entry.el.remove();
    }
    this.activeScroll = [];
    this.activeFixed = [];
    this.scrollLaneLastEntry = [];
    this.topLaneUntil = [];
    this.bottomLaneUntil = [];
  }

  findIndexForTime(targetSec) {
    let lo = 0;
    let hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.items[mid].time < targetSec) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  resyncToCurrentTime() {
    this.clearActive();
    const t = Math.max(0, (this.videoEl.currentTime || 0) - 0.1);
    this.nextIndex = this.findIndexForTime(t);
  }

  startLoop() {
    if (!this.enabled || this.rafId !== null) return;
    this.lastFrameMs = performance.now();
    const tick = (nowMs) => {
      this.rafId = null;
      if (!this.enabled || this.videoEl.paused || this.videoEl.ended) {
        return;
      }
      const realDeltaSec = Math.min(0.1, Math.max(0, (nowMs - this.lastFrameMs) / 1000));
      this.lastFrameMs = nowMs;
      const rate = this.videoEl.playbackRate || 1;
      this.step(realDeltaSec * rate, this.videoEl.currentTime || 0);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stopLoop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  laneCount() {
    const profile = this.getProfile();
    return Math.max(3, Math.floor((this.stageHeight * profile.heightRatio) / LANE_HEIGHT_PX));
  }

  step(videoDeltaSec, currentTime) {
    this.stageWidth = this.layerEl.clientWidth || this.stageWidth;
    this.stageHeight = this.layerEl.clientHeight || this.stageHeight;

    // 1. Advance scrolling danmaku
    const keptScroll = [];
    for (const entry of this.activeScroll) {
      if (entry.removed) continue;
      entry.x -= entry.speed * videoDeltaSec;
      if (entry.x + entry.width < -10) {
        entry.removed = true;
        entry.el.remove();
        if (this.scrollLaneLastEntry[entry.lane] === entry) {
          this.scrollLaneLastEntry[entry.lane] = null;
        }
        continue;
      }
      entry.el.style.transform = `translate3d(${entry.x.toFixed(1)}px, ${entry.y}px, 0)`;
      keptScroll.push(entry);
    }
    this.activeScroll = keptScroll;

    // 2. Advance top/bottom fixed danmaku
    const keptFixed = [];
    for (const entry of this.activeFixed) {
      entry.remainingSec -= videoDeltaSec;
      if (entry.remainingSec <= 0) {
        entry.removed = true;
        entry.el.remove();
        continue;
      }
      keptFixed.push(entry);
    }
    this.activeFixed = keptFixed;

    // 3. Emit newly due danmaku without forcing overlaps
    while (
      this.nextIndex < this.items.length &&
      this.items[this.nextIndex].time < currentTime - 1.2
    ) {
      this.nextIndex++;
    }

    const profile = this.getProfile();
    while (
      this.nextIndex < this.items.length &&
      this.items[this.nextIndex].time <= currentTime + 0.05
    ) {
      const item = this.items[this.nextIndex++];
      if (this.activeScroll.length + this.activeFixed.length >= profile.maxActive) {
        continue;
      }
      this.spawnItem(item, currentTime);
    }

    this.prefetchLookahead(currentTime);
  }

  spawnItem(item, currentTime) {
    const profile = this.getProfile();
    const cached = this.translateEnabled && this.translationCache.get(normalizeCacheKey(item.text));
    const isTranslated = Boolean(cached && cached !== item.text);

    const el = document.createElement('span');
    el.className = `danmaku-item danmaku-${item.mode}`;
    el.textContent = isTranslated ? cached : item.text;
    el.style.color = item.color || '#ffffff';
    const fontSize = Math.max(15, Math.min(26, Math.round(item.size * 0.8)));
    const translatedFontSize = Math.max(13, Math.min(18, Math.round(fontSize * 0.78)));
    el.style.fontSize = `${isTranslated ? translatedFontSize : fontSize}px`;
    if (isTranslated) el.classList.add('danmaku-translated');
    this.layerEl.appendChild(el);

    const width = el.offsetWidth || el.textContent.length * (isTranslated ? translatedFontSize : fontSize);
    const maxLanes = this.laneCount();

    if (item.mode === 'top' || item.mode === 'bottom') {
      const laneArr = item.mode === 'top' ? this.topLaneUntil : this.bottomLaneUntil;
      const fixedLimit = Math.min(profile.fixedMaxLanes, Math.max(2, Math.floor(maxLanes / 2)));
      let chosenLane = -1;
      for (let i = 0; i < fixedLimit; i++) {
        if ((laneArr[i] || 0) <= currentTime) {
          chosenLane = i;
          break;
        }
      }
      if (chosenLane === -1) {
        el.remove();
        return;
      }
      laneArr[chosenLane] = currentTime + FIXED_DURATION_SEC;
      const y =
        item.mode === 'top'
          ? 8 + chosenLane * LANE_HEIGHT_PX
          : Math.max(8, this.stageHeight - (chosenLane + 1) * LANE_HEIGHT_PX - 6);
      el.style.left = '50%';
      el.style.transform = `translate3d(-50%, ${y}px, 0)`;
      const entry = {
        el,
        originalText: item.text,
        officialTranslated: Boolean(item.officialTranslated),
        translatedFontSize,
        isFixed: true,
        lane: chosenLane,
        spawnSeq: ++this.nextSpawnSeq,
        width,
        reservedWidth: width,
        remainingSec: FIXED_DURATION_SEC,
        removed: false,
        isTranslated,
      };
      this.activeFixed.push(entry);
      return;
    }

    // Leave space for an in-flight translation that may be longer than the original.
    const reserve = this.translateEnabled && !cached && this.shouldTranslateItem(item.text, item.officialTranslated);
    const reservedWidth = reserve ? Math.max(width, Math.min(this.stageWidth * 0.65, width * 1.9)) : width;

    const lane = findNonOverlappingScrollLane(
      this.scrollLaneLastEntry,
      maxLanes,
      this.stageWidth,
      profile.minGapPx
    );
    if (lane === -1) {
      el.remove();
      return;
    }

    const speed = this.getScrollSpeed();
    const x = this.stageWidth;
    const y = 8 + lane * LANE_HEIGHT_PX;
    el.style.transform = `translate3d(${x.toFixed(1)}px, ${y}px, 0)`;
    const entry = {
      el,
      originalText: item.text,
      officialTranslated: Boolean(item.officialTranslated),
      translatedFontSize,
      isFixed: false,
      lane,
      spawnSeq: ++this.nextSpawnSeq,
      x,
      y,
      width,
      reservedWidth,
      speed,
      removed: false,
      isTranslated,
    };
    this.scrollLaneLastEntry[lane] = entry;
    this.activeScroll.push(entry);
  }

  resolveLaneExpansionOverlap(expandedEntry) {
    if (expandedEntry.isFixed || expandedEntry.removed) return;
    const gap = Math.max(12, Math.floor(this.getProfile().minGapPx * 0.6));
    for (const other of this.activeScroll) {
      if (other === expandedEntry || other.removed || other.lane !== expandedEntry.lane) continue;
      if (hasHorizontalOverlap(expandedEntry.x, expandedEntry.width, other.x, other.width, gap)) {
        // Drop the newer trailing item so expanded English never collides with adjacent text
        const victim = other.spawnSeq > expandedEntry.spawnSeq ? other : expandedEntry;
        victim.removed = true;
        victim.el.remove();
        if (this.scrollLaneLastEntry[victim.lane] === victim) {
          this.scrollLaneLastEntry[victim.lane] = null;
        }
        if (victim === expandedEntry) break;
      }
    }
  }

  async prefetchLookahead(currentTime) {
    if (!this.enabled || !this.translateEnabled || !this.translateTexts || this.targetLang === 'zh' ||
        this.videoEl.paused || this.translationRequest || performance.now() < this.nextCheckMs) return;
    this.nextCheckMs = performance.now() + 200;

    // One bounded batch at a time. Rebuild from the playhead so slow hardware
    // never accumulates a queue of expired comments.
    const batch = new Map();
    const add = (text, official) => {
      if (batch.size >= BATCH_SIZE || !this.shouldTranslateItem(text, official)) return;
      const key = normalizeCacheKey(text);
      if (!this.translationCache.has(key)) batch.set(key, text);
    };
    const visible = () => [...this.activeScroll, ...this.activeFixed];
    for (const entry of visible()) {
      if (!entry.removed && !entry.isTranslated) add(entry.originalText, entry.officialTranslated);
    }
    const limit = currentTime + PREFETCH_LOOKAHEAD_SEC * (this.videoEl.playbackRate || 1);
    for (let i = this.nextIndex; i < this.items.length && batch.size < BATCH_SIZE; i++) {
      const item = this.items[i];
      if (item.time > limit || i >= this.nextIndex + 80) break;
      add(item.text, item.officialTranslated);
    }
    if (!batch.size) return;

    const controller = new AbortController();
    this.translationRequest = controller;
    const texts = [...batch.values()];
    try {
      const results = await this.translateTexts(texts, this.targetLang, 'danmaku', { signal: controller.signal });
      if (controller.signal.aborted) return;
      texts.forEach((text, i) => this.setCachedTranslation(text, results[i]?.trim() || text));
      for (const entry of visible()) {
        if (entry.removed || entry.isTranslated) continue;
        const translated = this.translationCache.get(normalizeCacheKey(entry.originalText));
        if (!translated || translated === entry.originalText) continue;
        entry.isTranslated = true;
        entry.el.textContent = translated;
        entry.el.style.fontSize = `${entry.translatedFontSize}px`;
        entry.el.classList.add('danmaku-translated', 'danmaku-morph-in');
        entry.width = entry.el.offsetWidth || entry.width;
        entry.reservedWidth = Math.max(entry.reservedWidth, entry.width);
        this.resolveLaneExpansionOverlap(entry);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      this.nextCheckMs = performance.now() + 5000;
      this.onTranslateError?.(err);
    } finally {
      if (this.translationRequest === controller) this.translationRequest = null;
    }
  }

  destroy() {
    this.stopLoop();
    this.clearActive();
    this.resizeObserver?.disconnect();
    this.videoEl.removeEventListener('play', this.onPlay);
    this.videoEl.removeEventListener('pause', this.onPause);
    this.videoEl.removeEventListener('ended', this.onPause);
    this.videoEl.removeEventListener('seeked', this.onSeeked);
  }
}
