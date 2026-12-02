/**
 * User-defined home tabs. Each tab is a saved set of fetch conditions:
 *   source 'ranking'  Bilibili's ranking for one partition (rid)
 *   source 'search'   a keyword search, sorted by relevance / views / newest
 * plus filters applied to whatever comes back (blocked words, duration, minimum views).
 * Tabs live in localStorage; nothing is sent anywhere except the usual feed / search requests.
 */
import { STORAGE_KEYS } from './storageKeys.js';

export const FEED_TABS_STORAGE_KEY = STORAGE_KEYS.feedTabs;
export const MAX_FEED_TABS = 12;
export const CUSTOM_KIND_PREFIX = 'custom:';

// Partition ids of Bilibili's ranking/v2 endpoint.
export const RANKING_PARTITIONS = [
  { rid: 0, label: '全站 · All' },
  { rid: 1, label: '动画 · Animation' },
  { rid: 3, label: '音乐 · Music' },
  { rid: 4, label: '游戏 · Games' },
  { rid: 5, label: '娱乐 · Entertainment' },
  { rid: 36, label: '知识 · Knowledge' },
  { rid: 119, label: '鬼畜 · Kichiku' },
  { rid: 129, label: '舞蹈 · Dance' },
  { rid: 155, label: '时尚 · Fashion' },
  { rid: 160, label: '生活 · Life' },
  { rid: 181, label: '影视 · Film & TV' },
  { rid: 188, label: '科技 · Technology' },
  { rid: 211, label: '美食 · Food' },
  { rid: 217, label: '动物圈 · Animals' },
  { rid: 223, label: '汽车 · Cars' },
];

export const SEARCH_ORDER_CHOICES = ['totalrank', 'click', 'pubdate'];

function clampNumber(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(min, Math.min(max, n));
}

export function parseKeywordList(text) {
  const seen = new Set();
  const out = [];
  for (const part of String(text || '').split(/[,，;；\n]+/)) {
    const word = part.trim();
    const key = word.toLowerCase();
    if (!word || seen.has(key)) continue;
    seen.add(key);
    out.push(word.slice(0, 40));
    if (out.length >= 50) break;
  }
  return out;
}

/** Returns a clean tab object, or null when the input cannot describe a tab. */
export function normalizeTab(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  if (!id) return null;
  const source = raw.source === 'search' ? 'search' : 'ranking';
  const knownRid = RANKING_PARTITIONS.some((p) => p.rid === Number(raw.rid));
  const f = raw.filters && typeof raw.filters === 'object' ? raw.filters : {};
  const keywords = Array.isArray(f.exclude) ? f.exclude : parseKeywordList(f.exclude);
  return {
    id,
    name: String(raw.name || '').trim().slice(0, 24) || id,
    source,
    rid: knownRid ? Number(raw.rid) : 0,
    keyword: String(raw.keyword || '').trim().slice(0, 100),
    order: SEARCH_ORDER_CHOICES.includes(raw.order) ? raw.order : 'totalrank',
    filters: {
      exclude: keywords.map((k) => String(k).trim().slice(0, 40)).filter(Boolean).slice(0, 50),
      minDurationMin: clampNumber(f.minDurationMin, 0, 1000),
      maxDurationMin: clampNumber(f.maxDurationMin, 0, 1000),
      minViews: Math.floor(clampNumber(f.minViews, 0, 1e10)),
    },
  };
}

export function newTabId() {
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function loadTabs(storage = globalThis.localStorage) {
  try {
    const parsed = JSON.parse(storage?.getItem(FEED_TABS_STORAGE_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeTab).filter(Boolean).slice(0, MAX_FEED_TABS);
  } catch {
    return [];
  }
}

export function saveTabs(tabs, storage = globalThis.localStorage) {
  try {
    storage?.setItem(FEED_TABS_STORAGE_KEY, JSON.stringify(tabs));
  } catch {
    // Storage full or disabled: the tabs just last for this page load.
  }
}

/** Applies a tab's filters to feed or search items. */
export function filterItems(items, filters) {
  const f = filters || {};
  const words = (f.exclude || []).map((w) => w.toLowerCase());
  const minSec = (f.minDurationMin || 0) * 60;
  const maxSec = (f.maxDurationMin || 0) * 60;
  const minViews = f.minViews || 0;
  return (items || []).filter((item) => {
    if (words.length > 0) {
      const haystack = `${item.rawTitle || ''}\n${item.title || ''}\n${item.uploader?.name || ''}`.toLowerCase();
      if (words.some((w) => haystack.includes(w))) return false;
    }
    if (minSec > 0 && (Number(item.duration) || 0) < minSec) return false;
    if (maxSec > 0 && (Number(item.duration) || 0) > maxSec) return false;
    if (minViews > 0 && (Number(item.viewCount) || 0) < minViews) return false;
    return true;
  });
}
