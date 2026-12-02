/** Small text helpers shared by the page modules. */

/** Seconds as m:ss, or h:mm:ss from one hour on. */
export function formatDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${rem}` : `${m}:${rem}`;
}

/** BV/av ids, bilibili.com and b23.tv links go straight to the player; anything else is a search. */
export function isVideoInput(text) {
  const value = String(text || '').trim();
  return (
    /^BV[0-9A-Za-z]{10}([/?#].*)?$/.test(value) ||
    /^av\d+([/?#].*)?$/i.test(value) ||
    /^(https?:\/\/)?([\w-]+\.)*(bilibili\.com|b23\.tv)\//i.test(value)
  );
}
