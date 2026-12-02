/**
 * The "import login from a local browser" list in the login dialog: finds browsers on this computer
 * that are signed in to Bilibili and imports the chosen one's login.
 */

/**
 * @param {{
 *   elements: object,
 *   t: Function,
 *   requestJson: (url: string, options?: object) => Promise<object>,
 *   showModalError: (message?: string) => void,
 *   onImported: (auth: object) => void,
 * }} deps
 */
export function createBrowserImportPanel({ elements, t, requestJson, showModalError, onImported }) {
  let scanGen = 0;
  let lastState = null;

  function renderList(items) {
    elements.authBrowserList?.replaceChildren(...items);
  }

  function makeNote(text, tone = '') {
    const note = document.createElement('div');
    note.className = `meta-text auth-browser-note${tone ? ` is-${tone}` : ''}`;
    note.textContent = text;
    return note;
  }

  function render() {
    if (!lastState) return;
    if (lastState.kind === 'scanning') {
      renderList([makeNote(t('auth.browserScanning'))]);
    } else if (lastState.kind === 'empty') {
      renderList([makeNote(t('auth.browserNone'))]);
    } else if (lastState.kind === 'error') {
      renderList([makeNote(lastState.message || t('auth.browserScanFailed'), 'bad')]);
    } else if (lastState.kind === 'list') {
      renderList(lastState.sources.map((source) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'hud-opt auth-browser-item';
        btn.title = t('auth.browserImportTitle', { label: source.label });
        const name = document.createElement('span');
        name.className = 'auth-browser-name';
        name.textContent = source.uname ? `${source.browserLabel || source.label} · ${source.uname}` : source.label;
        const action = document.createElement('span');
        action.className = 'auth-browser-action';
        action.textContent = t('auth.browserImport');
        btn.append(name, action);
        btn.addEventListener('click', () => importFrom(source, btn));
        return btn;
      }));
    }
  }

  async function importFrom(source, btn) {
    showModalError('');
    const buttons = elements.authBrowserList?.querySelectorAll('button') || [];
    buttons.forEach((b) => { b.disabled = true; });
    const label = btn.querySelector('.auth-browser-action');
    if (label) label.textContent = t('auth.browserImporting');
    try {
      const json = await requestJson('/api/auth/browser-import', { method: 'POST', body: { id: source.id } });
      onImported(json.auth);
    } catch (err) {
      showModalError(err.message || t('auth.browserImportFailed'));
      buttons.forEach((b) => { b.disabled = false; });
      if (label) label.textContent = t('auth.browserImport');
    }
  }

  async function scan() {
    if (!elements.authBrowserList) return;
    const gen = ++scanGen;
    lastState = { kind: 'scanning' };
    render();
    try {
      const json = await requestJson('/api/auth/browser-sources');
      if (gen !== scanGen) return;
      // Hide browsers without a Bilibili login and those whose login Bilibili rejected as expired.
      const sources = (Array.isArray(json.sources) ? json.sources : [])
        .filter((s) => s.hasBiliLogin && s.loginStatus !== 'expired');
      lastState = sources.length === 0 ? { kind: 'empty' } : { kind: 'list', sources };
    } catch (err) {
      if (gen !== scanGen) return;
      lastState = { kind: 'error', message: err.message || '' };
    }
    render();
  }

  elements.authBrowserRescanBtn?.addEventListener('click', scan);

  return { scan, refreshI18n: render };
}
