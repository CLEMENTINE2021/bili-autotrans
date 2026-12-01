/**
 * Short notices issued by the app itself (not by the video), stacked in the top-right corner of the player.
 * Used for things the user can act on: signed out, missing models, failures.
 *
 * show({ id, text, level, onClick, durationMs })
 *   id          a notice with the same id is replaced instead of stacked
 *   level       'warn' (orange, default) or 'error' (red)
 *   onClick     makes the notice clickable, e.g. to open the model manager
 */
const DEFAULT_DURATION_MS = 10000;

export function createSystemNotices({ container, t }) {
  const active = new Map(); // id -> { el, timer }

  function remove(id) {
    const entry = active.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.el.remove();
    active.delete(id);
  }

  function show({ id, text, level = 'warn', onClick = null, durationMs = DEFAULT_DURATION_MS }) {
    if (!container || !text) return;
    remove(id);

    const el = document.createElement(onClick ? 'button' : 'div');
    if (onClick) el.type = 'button';
    el.className = `system-notice is-${level}`;
    if (!onClick) el.setAttribute('role', 'status');

    const tag = document.createElement('span');
    tag.className = 'system-notice-tag';
    tag.textContent = t('subtitle.systemNoticeTag');
    const body = document.createElement('span');
    body.textContent = text;
    el.append(tag, body);

    el.addEventListener('click', () => {
      remove(id);
      onClick?.();
    });
    container.appendChild(el);

    const timer = setTimeout(() => remove(id), durationMs);
    timer?.unref?.();
    active.set(id, { el, timer });
  }

  function clear() {
    for (const id of [...active.keys()]) remove(id);
  }

  return { show, dismiss: remove, clear };
}
