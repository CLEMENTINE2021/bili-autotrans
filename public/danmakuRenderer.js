import { needsResidualTranslation, needsTranslation as needsTranslationForTarget } from './langDetect.js?v=2';

export { needsTranslationForTarget };

const SCROLL_DURATION_SEC = 7.5;
const FIXED_DURATION_SEC = 4.0;
const LANE_HEIGHT_PX = 34;

export const DENSITY_PROFILES = {
  sparse: { maxActive: 20, heightRatio: 0.65, minGapPx: 38, fixedMaxLanes: 2 },
  balanced: { maxActive: 38, heightRatio: 0.8, minGapPx: 26, fixedMaxLanes: 3 },
  full: { maxActive: 75, heightRatio: 0.92, minGapPx: 16, fixedMaxLanes: 4 },
};
const MICRO_BATCH_MS = 60;
const MICRO_BATCH_MAX = 4;
const MAX_PENDING_QUEUE = 60;
const CACHED_MORPH_DELAY_MS = 220;
const PREFETCH_LOOKAHEAD_SEC = 6.5;
const PREFETCH_BATCH_MAX = 4;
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
 * Supports on-appearance Chinese -> English translation morphing.
 */
export class DanmakuRenderer {
  constructor(layerEl, videoEl, { onTranslateError } = {}) {
    this.layerEl = layerEl;
    this.videoEl = videoEl;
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

    this.measureEl = document.createElement('span');
    this.measureEl.className = 'danmaku-item danmaku-translated';
    this.measureEl.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;top:-9999px;left:-9999px;';
    this.layerEl.appendChild(this.measureEl);

    // On-appearance translation state
    this.translationCache = new Map();
    this.prefetchedKeys = new Set();
    this.pendingTranslateQueue = [];
    this.batchTimer = null;
    this.prefetchAbortController = null;
    this.activeAbortControllers = new Set();
    this.timers = new Set();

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
    this.clearActive();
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

  resetActiveEntriesToOriginal() {
    for (const entry of [...this.activeScroll, ...this.activeFixed]) {
      if (!entry.removed && entry.el.isConnected && entry.originalText) {
        entry.el.textContent = entry.originalText;
        entry.el.style.fontSize = `${entry.baseFontSize}px`;
        entry.el.classList.remove('danmaku-translated', 'danmaku-morph-out', 'danmaku-morph-in');
        entry.width = entry.el.offsetWidth || entry.width;
        entry.reservedWidth = entry.width;
        entry.isTranslated = false;
      }
    }
  }

  setTargetLang(targetLang) {
    const next = String(targetLang || 'en').trim().toLowerCase() || 'en';
    if (next === this.targetLang) return;
    this.targetLang = next;
    this.cancelPendingTranslations();
    this.translationCache.clear();
    this.prefetchedKeys.clear();
    this.resetActiveEntriesToOriginal();
    if (this.translateEnabled) {
      for (const entry of [...this.activeScroll, ...this.activeFixed]) {
        if (!entry.removed && this.shouldTranslateItem(entry.originalText, entry.officialTranslated)) {
          this.scheduleEntryTranslation(entry);
        }
      }
    }
  }

  shouldTranslateItem(text, officialTranslated = false) {
    return needsResidualTranslation(text, this.targetLang, {
      officialTranslated: Boolean(officialTranslated),
    });
  }

  setTranslateEnabled(enabled) {
    this.translateEnabled = Boolean(enabled);
    if (!this.translateEnabled) {
      this.cancelPendingTranslations();
      this.resetActiveEntriesToOriginal();
      return;
    }

    // Translate currently visible untranslated items right away
    for (const entry of [...this.activeScroll, ...this.activeFixed]) {
      if (!entry.removed && !entry.isTranslated && this.shouldTranslateItem(entry.originalText, entry.officialTranslated)) {
        this.scheduleEntryTranslation(entry);
      }
    }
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

  measureTranslatedWidth(text, translatedFontSize) {
    if (!this.measureEl) return 0;
    this.measureEl.style.fontSize = `${translatedFontSize}px`;
    this.measureEl.textContent = text;
    return this.measureEl.offsetWidth || 0;
  }

  cancelPendingTranslations() {
    if (this.batchTimer !== null) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    this.pendingTranslateQueue = [];
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
    for (const controller of this.activeAbortControllers) {
      controller.abort();
    }
    this.activeAbortControllers.clear();
    this.abortPrefetch();
  }

  abortPrefetch() {
    if (this.prefetchAbortController) {
      this.prefetchAbortController.abort();
      this.prefetchAbortController = null;
    }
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
    const cacheKey = normalizeCacheKey(item.text);

    const el = document.createElement('span');
    el.className = `danmaku-item danmaku-${item.mode}`;
    el.textContent = item.text;
    el.style.color = item.color || '#ffffff';
    const fontSize = Math.max(15, Math.min(26, Math.round(item.size * 0.8)));
    const translatedFontSize = Math.max(13, Math.min(18, Math.round(fontSize * 0.78)));
    el.style.fontSize = `${fontSize}px`;
    this.layerEl.appendChild(el);

    const width = el.offsetWidth || item.text.length * fontSize;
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
        baseFontSize: fontSize,
        translatedFontSize,
        isFixed: true,
        lane: chosenLane,
        spawnSeq: ++this.nextSpawnSeq,
        width,
        reservedWidth: width,
        remainingSec: FIXED_DURATION_SEC,
        removed: false,
        isTranslated: false,
      };
      this.activeFixed.push(entry);
      this.scheduleEntryTranslation(entry);
      return;
    }

    // Reserve future translated width so expansion never rear-ends trailing danmaku
    let reservedWidth = width;
    if (this.translateEnabled && this.shouldTranslateItem(item.text, item.officialTranslated)) {
      const cached = this.translationCache.get(cacheKey);
      if (cached && cached !== item.text) {
        const measuredEn = this.measureTranslatedWidth(cached, translatedFontSize);
        if (measuredEn > 0) {
          reservedWidth = Math.max(width, measuredEn);
        }
      } else {
        reservedWidth = Math.max(width, Math.min(this.stageWidth * 0.65, Math.round(width * 1.9)));
      }
    }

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
      baseFontSize: fontSize,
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
      isTranslated: false,
    };
    this.scrollLaneLastEntry[lane] = entry;
    this.activeScroll.push(entry);
    this.scheduleEntryTranslation(entry);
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

  scheduleEntryTranslation(entry) {
    if (!this.translateEnabled || !this.shouldTranslateItem(entry.originalText, entry.officialTranslated)) {
      return;
    }

    const cached = this.translationCache.get(normalizeCacheKey(entry.originalText));
    if (cached !== undefined) {
      if (cached && cached !== entry.originalText) {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          if (!entry.removed && this.translateEnabled) {
            this.morphEntryText(entry, cached);
          }
        }, CACHED_MORPH_DELAY_MS);
        this.timers.add(timer);
      }
      return;
    }

    if (this.pendingTranslateQueue.length >= MAX_PENDING_QUEUE) {
      this.pendingTranslateQueue = this.pendingTranslateQueue.filter(
        (queued) => !queued.removed && queued.el.isConnected
      );
      if (this.pendingTranslateQueue.length >= MAX_PENDING_QUEUE) {
        this.pendingTranslateQueue.shift();
      }
    }

    this.pendingTranslateQueue.push(entry);
    if (this.pendingTranslateQueue.length >= MICRO_BATCH_MAX) {
      if (this.batchTimer !== null) {
        clearTimeout(this.batchTimer);
        this.batchTimer = null;
      }
      this.flushTranslateBatch();
    } else if (this.batchTimer === null) {
      this.batchTimer = setTimeout(() => {
        this.batchTimer = null;
        this.flushTranslateBatch();
      }, MICRO_BATCH_MS);
    }
  }

  async flushTranslateBatch() {
    if (this.pendingTranslateQueue.length === 0 || !this.translateEnabled) {
      this.pendingTranslateQueue = [];
      return;
    }

    const batchEntries = this.pendingTranslateQueue
      .splice(0, MICRO_BATCH_MAX)
      .filter((entry) => !entry.removed && entry.el.isConnected);

    if (this.pendingTranslateQueue.length > 0 && this.batchTimer === null) {
      this.batchTimer = setTimeout(() => {
        this.batchTimer = null;
        this.flushTranslateBatch();
      }, MICRO_BATCH_MS);
    }

    if (batchEntries.length === 0) return;

    // Live on-screen danmaku take strict priority over background lookahead prefetch
    this.abortPrefetch();

    const texts = batchEntries.map((e) => e.originalText);
    const controller = new AbortController();
    this.activeAbortControllers.add(controller);

    try {
      const res = await fetch('/api/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          texts,
          mode: 'danmaku',
          targetLang: this.targetLang,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = await res.json();
      if (!json.ok || !Array.isArray(json.translations)) {
        throw new Error(json.error || '翻译失败');
      }

      for (let i = 0; i < batchEntries.length; i++) {
        const entry = batchEntries[i];
        const translated = String(json.translations[i] || '').trim();
        if (translated) {
          this.setCachedTranslation(entry.originalText, translated);
          if (!entry.removed && entry.el.isConnected && this.translateEnabled && translated !== entry.originalText) {
            this.morphEntryText(entry, translated);
          }
        }
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        this.onTranslateError?.(err.message || '弹幕翻译不可用');
      }
    } finally {
      this.activeAbortControllers.delete(controller);
    }
  }

  async prefetchLookahead(currentTime) {
    if (
      !this.translateEnabled ||
      this.videoEl.paused ||
      this.prefetchAbortController ||
      this.pendingTranslateQueue.length > 0 ||
      this.activeAbortControllers.size > 0
    ) {
      return;
    }

    const targets = [];
    const targetKeys = [];
    const limitSec = currentTime + PREFETCH_LOOKAHEAD_SEC;
    for (let i = this.nextIndex; i < this.items.length && i < this.nextIndex + 80; i++) {
      const item = this.items[i];
      if (item.time > limitSec) break;
      if (!item.text || !this.shouldTranslateItem(item.text, item.officialTranslated)) continue;
      const key = normalizeCacheKey(item.text);
      if (this.translationCache.has(key) || this.prefetchedKeys.has(key)) continue;
      this.prefetchedKeys.add(key);
      if (this.prefetchedKeys.size > MAX_CACHE_SIZE) {
        const oldest = this.prefetchedKeys.values().next().value;
        if (oldest !== undefined) this.prefetchedKeys.delete(oldest);
      }
      targets.push(item.text);
      targetKeys.push(key);
      if (targets.length >= PREFETCH_BATCH_MAX) break;
    }

    if (targets.length === 0) return;

    const controller = new AbortController();
    this.prefetchAbortController = controller;
    try {
      const res = await fetch('/api/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          texts: targets,
          mode: 'danmaku',
          targetLang: this.targetLang,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        for (const key of targetKeys) {
          this.prefetchedKeys.delete(key);
        }
        return;
      }
      const json = await res.json();
      if (!json.ok || !Array.isArray(json.translations)) {
        for (const key of targetKeys) {
          this.prefetchedKeys.delete(key);
        }
        return;
      }
      for (let i = 0; i < targets.length; i++) {
        const translated = String(json.translations[i] || '').trim();
        if (translated) {
          this.setCachedTranslation(targets[i], translated);
        }
      }
    } catch {
      for (const key of targetKeys) {
        this.prefetchedKeys.delete(key);
      }
    } finally {
      if (this.prefetchAbortController === controller) {
        this.prefetchAbortController = null;
      }
    }
  }

  morphEntryText(entry, translatedText) {
    if (entry.removed || !entry.el.isConnected || entry.isTranslated) return;
    entry.isTranslated = true;
    entry.el.classList.add('danmaku-morph-out');

    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (entry.removed || !entry.el.isConnected || !this.translateEnabled) return;

      entry.el.textContent = translatedText;
      entry.el.style.fontSize = `${entry.translatedFontSize}px`;
      entry.el.classList.remove('danmaku-morph-out');
      entry.el.classList.add('danmaku-translated', 'danmaku-morph-in');
      entry.width = entry.el.offsetWidth || entry.width;
      entry.reservedWidth = Math.max(entry.reservedWidth || 0, entry.width);
      this.resolveLaneExpansionOverlap(entry);

      const clearInTimer = setTimeout(() => {
        this.timers.delete(clearInTimer);
        entry.el.classList.remove('danmaku-morph-in');
      }, 240);
      this.timers.add(clearInTimer);
    }, 110);
    this.timers.add(timer);
  }

  destroy() {
    this.stopLoop();
    this.clearActive();
    this.measureEl?.remove();
    this.resizeObserver?.disconnect();
    this.videoEl.removeEventListener('play', this.onPlay);
    this.videoEl.removeEventListener('pause', this.onPause);
    this.videoEl.removeEventListener('ended', this.onPause);
    this.videoEl.removeEventListener('seeked', this.onSeeked);
  }
}
