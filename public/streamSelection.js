/**
 * Picks which video and audio streams to play. Pure functions: whether the browser can decode a stream
 * is passed in as `isPlayable`, so the choices can be tested without a browser.
 */

export const CODEC_RANK = { avc: 3, av1: 2, vp9: 2, hevc: 1 };
const CODEC_LABELS = { avc: 'AVC (H.264)', hevc: 'HEVC (H.265)', av1: 'AV1', vp9: 'VP9' };

export function codecLabel(family) {
  return CODEC_LABELS[family] || String(family || '').toUpperCase();
}

export function isMimeSupported(mimeType, codec) {
  if (!codec || typeof globalThis.MediaSource?.isTypeSupported !== 'function') return true;
  return globalThis.MediaSource.isTypeSupported(`${mimeType}; codecs="${codec}"`);
}

export const isStreamPlayable = (s) => isMimeSupported(s.mimeType, s.codec);

/** Higher resolution first, then higher frame rate, then the codec most browsers decode best. */
export function compareVideoStreams(a, b) {
  if (b.id !== a.id) return b.id - a.id;
  if (b.fps !== a.fps) return b.fps - a.fps;
  return (CODEC_RANK[b.codecFamily] || 0) - (CODEC_RANK[a.codecFamily] || 0);
}

export function compareCodecRank(a, b) {
  return (CODEC_RANK[b.codecFamily] || 0) - (CODEC_RANK[a.codecFamily] || 0);
}

/** Best stream by `compare`, preferring playable ones; falls back to all streams when none is playable. */
function pickPlayable(streams, isPlayable, compare) {
  if (!streams.length) return -1;
  const supported = streams.filter(isPlayable);
  const pool = [...(supported.length ? supported : streams)].sort(compare);
  return pool[0].index;
}

export function pickDefaultVideoIndex(streams, isPlayable = isStreamPlayable) {
  return pickPlayable(streams, isPlayable, (a, b) => compareVideoStreams(a, b) || b.bandwidth - a.bandwidth);
}

/** Highest-bitrate audio the browser can decode (Hi-Res FLAC / Dolby included when supported). */
export function pickDefaultAudioIndex(streams, isPlayable = isStreamPlayable) {
  return pickPlayable(streams, isPlayable, (a, b) => b.bandwidth - a.bandwidth);
}

/** Best stream for a resolution, keeping the current codec when it is available there. */
export function pickStreamForResolution(streams, id, preferredFamily, isPlayable = isStreamPlayable) {
  const candidates = streams.filter((s) => s.id === id);
  const playable = candidates.filter(isPlayable);
  const pool = playable.length ? playable : candidates;
  return (
    pool.find((s) => s.codecFamily === preferredFamily) ||
    [...pool].sort((a, b) => compareVideoStreams(a, b) || b.bandwidth - a.bandwidth)[0]
  );
}
