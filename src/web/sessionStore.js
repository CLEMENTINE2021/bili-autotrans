import crypto from 'node:crypto';

export const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_SESSIONS = 50;

/** In-memory store of extracted videos, keyed by an unguessable id, with expiry and a size cap. */
export class SessionStore {
  constructor(ttlMs = SESSION_TTL_MS, maxEntries = MAX_SESSIONS, onEvict = null) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.onEvict = onEvict;
    this.map = new Map();
  }

  deleteEntry(id, entry) {
    this.map.delete(id);
    if (entry?.data && typeof this.onEvict === 'function') {
      this.onEvict(entry.data);
    }
  }

  create(data) {
    this.prune();
    if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey) this.deleteEntry(oldestKey, this.map.get(oldestKey));
    }
    const id = crypto.randomBytes(12).toString('hex');
    this.map.set(id, { data, createdAt: Date.now() });
    return id;
  }

  get(id) {
    const entry = this.map.get(id);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > this.ttlMs) {
      this.deleteEntry(id, entry);
      return null;
    }
    return entry.data;
  }

  prune() {
    const now = Date.now();
    for (const [id, entry] of this.map.entries()) {
      if (now - entry.createdAt > this.ttlMs) {
        this.deleteEntry(id, entry);
      }
    }
  }

  clearSubtitlesCaches(authSid = '') {
    for (const entry of this.map.values()) {
      if (authSid && entry?.data?.authSid && entry.data.authSid !== authSid) {
        continue;
      }
      if (entry?.data?.subtitlesCache instanceof Map) {
        entry.data.subtitlesCache.clear();
      }
    }
  }
}
