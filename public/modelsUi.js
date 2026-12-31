/**
 * Model manager dialog: lists the local speech-to-text and translation models by category,
 * and installs, cancels or uninstalls them through /api/models.
 */
import { STORAGE_KEYS } from './storageKeys.js';

async function readJsonResponse(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}`);
  }
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

const POLL_MS = 800;

export function createModelsController({ elements, t, onModelInstalled, onModelsChanged }) {
  let categories = [];
  let pollTimer = null;
  let busyIds = new Set();
  let lastInstalled = new Map();
  let installQueue = [];
  // Server mode: visitors on other computers can see the models but only the host machine manages them.
  let readOnly = false;

  function isModalOpen() {
    return Boolean(elements.modelModal && !elements.modelModal.classList.contains('hidden'));
  }

  function showError(msg = '') {
    if (!elements.modelModalError) return;
    elements.modelModalError.textContent = msg;
    elements.modelModalError.classList.toggle('hidden', !msg);
  }

  function allModels() {
    return categories.flatMap((c) => (c.models || []).map((m) => ({ ...m, category: m.category || c.id })));
  }

  /** The bundled GPU runtime has nothing to install or remove, so it is not listed. */
  function visibleModels() {
    return allModels().filter((m) => !(m.category === 'gpu' && !m.managed));
  }

  function anyDownloading() {
    return allModels().some((m) => m.state === 'downloading');
  }

  function renderHeaderButton() {
    if (!elements.modelManagerBtnText) return;
    const downloading = allModels().find((m) => m.state === 'downloading');
    elements.modelManagerBtnText.textContent = downloading
      ? t('models.headerBtnProgress', { percent: downloading.download?.percent || 0 })
      : t('models.headerBtn');
    if (downloading) {
      elements.modelManagerBtn.dataset.progress = `${Math.round(downloading.download?.percent || 0)}%`;
    } else {
      delete elements.modelManagerBtn.dataset.progress;
    }
  }

  function statusText(model) {
    if (model.external) return t(model.category === 'gpu' ? 'models.statusBundled' : 'models.statusExternal');
    if (model.state === 'downloading') {
      const dl = model.download || {};
      const got = formatBytes(dl.receivedBytes || 0);
      const total = dl.totalBytes ? formatBytes(dl.totalBytes) : '?';
      return t('models.statusDownloading', { percent: dl.percent || 0, got, total });
    }
    const size = formatBytes(model.sizeBytes);
    if (!model.installed) return t('models.statusNotInstalled', { size });
    if (model.state === 'in_use') return t('models.statusInUse', { size });
    return t('models.statusInstalled', { size });
  }

  function makeButton(label, className, onClick, disabled = false) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = label;
    btn.disabled = disabled;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function renderModel(model) {
    const row = document.createElement('div');
    row.className = 'model-row';
    row.dataset.modelId = model.id;

    const main = document.createElement('div');
    main.className = 'model-row-main';
    const name = document.createElement('div');
    name.className = 'model-name';
    name.textContent = model.name;
    const meta = document.createElement('div');
    meta.className = 'meta-text model-meta';
    meta.textContent = `${t(`models.category.${model.category}`)} · ${statusText(model)}`;
    main.append(name, meta);

    const actions = document.createElement('div');
    actions.className = 'model-row-actions';
    const busy = busyIds.has(model.id);
    if (model.managed && !readOnly) {
      if (model.state === 'downloading') {
        actions.appendChild(makeButton(t('models.cancel'), 'header-btn', () => runAction('cancel', model), busy));
      } else if (model.installed) {
        actions.appendChild(makeButton(t('models.uninstall'), 'header-btn model-uninstall-btn', () => {
          if (window.confirm(t('models.uninstallConfirm', { name: model.name }))) runAction('uninstall', model);
        }, busy));
      } else {
        actions.appendChild(makeButton(t('models.install'), 'btn btn-primary model-install-btn', () => runAction('install', model), busy));
      }
    }

    row.append(main, actions);

    if (model.state === 'downloading') {
      const track = document.createElement('div');
      track.className = 'model-progress';
      const fill = document.createElement('div');
      fill.className = 'model-progress-fill';
      fill.style.width = `${Math.max(0, Math.min(100, Number(model.download?.percent) || 0))}%`;
      track.appendChild(fill);
      row.appendChild(track);
    }
    if (model.error) {
      const err = document.createElement('div');
      err.className = 'meta-text model-error';
      err.textContent = t('models.installFailed', { error: model.error });
      row.appendChild(err);
    }
    return row;
  }

  function pendingModels() {
    return allModels().filter((m) => m.managed && !m.installed && m.state !== 'downloading');
  }

  function renderRecommend() {
    const box = elements.modelRecommend;
    if (!box) return;
    const pending = pendingModels();
    const queued = installQueue.length;
    const managed = allModels().filter((m) => m.managed);
    box.replaceChildren();
    if (managed.length === 0) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    const text = document.createElement('div');
    text.className = 'model-recommend-text';
    if (readOnly) {
      text.textContent = t('models.readOnly');
      box.append(text);
      return;
    }
    if (pending.length === 0 && !anyDownloading() && queued === 0) {
      text.textContent = t('models.allInstalled');
      box.append(text);
      return;
    }
    if (queued === 0 && !anyDownloading()) {
      text.textContent = t('models.recommend');
      box.append(text);
      // One missing model already has its own Install button.
      if (pending.length >= 2) {
        const size = formatBytes(pending.reduce((sum, m) => sum + (Number(m.sizeBytes) || 0), 0));
        box.append(makeButton(t('models.installAll', { count: pending.length, size }), 'btn btn-primary', installAll));
      }
      return;
    }
    text.textContent = t('models.installingAll', { count: queued });
    box.append(text);
  }

  /** Installs every missing model, one after another (the GPU step reloads the translation model). */
  function installAll() {
    showError('');
    installQueue = pendingModels().map((m) => m.id);
    advanceQueue();
  }

  function advanceQueue() {
    if (installQueue.length === 0 || anyDownloading()) return;
    const id = installQueue.shift();
    const model = allModels().find((m) => m.id === id);
    if (!model || model.installed) {
      advanceQueue();
      return;
    }
    runAction('install', model).then(() => {
      // A failed install is recorded on the model; carry on with the rest.
      advanceQueue();
    });
  }

  function render() {
    renderHeaderButton();
    renderRecommend();
    if (!elements.modelList) return;
    elements.modelList.replaceChildren(...visibleModels().map(renderModel));
  }

  function applyPayload(json) {
    if (typeof json?.readOnly === 'boolean') readOnly = json.readOnly;
    applyCategories(json?.categories);
  }

  function applyCategories(next) {
    if (!Array.isArray(next)) return;
    const prevInstalled = lastInstalled;
    categories = next;
    lastInstalled = new Map(allModels().map((m) => [m.id, Boolean(m.installed)]));
    render();
    let changed = false;
    for (const category of categories) {
      for (const model of category.models || []) {
        const was = prevInstalled.get(model.id);
        if (was === undefined || was === model.installed) continue;
        changed = true;
        if (model.installed) onModelInstalled?.(category.id, model);
      }
    }
    if (changed) onModelsChanged?.();
    schedulePoll();
    if (installQueue.length > 0 && !anyDownloading() && busyIds.size === 0) advanceQueue();
  }

  function schedulePoll() {
    if (pollTimer !== null || !anyDownloading()) return;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      await refresh();
    }, POLL_MS);
  }

  async function refresh() {
    try {
      const res = await fetch('/api/models');
      const json = await readJsonResponse(res);
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      applyPayload(json);
    } catch (err) {
      if (isModalOpen()) showError(t('models.loadFailed', { error: err.message || '' }));
    }
  }

  async function runAction(action, model) {
    showError('');
    if (action === 'cancel') installQueue = [];
    busyIds.add(model.id);
    render();
    try {
      const res = await fetch(`/api/models/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: model.id }),
      });
      const json = await readJsonResponse(res);
      busyIds.delete(model.id);
      if (json.categories) applyPayload(json);
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
    } catch (err) {
      busyIds.delete(model.id);
      render();
      showError(err.message || t('models.actionFailed'));
    }
  }

  function openModal() {
    if (!elements.modelModal) return;
    showError('');
    elements.modelModal.classList.remove('hidden');
    render();
    refresh();
  }

  /**
   * First visit on the computer running the app: open the manager once if models are missing.
   * Closing it without installing does not bring it back; the header button still opens it.
   */
  async function maybePromptInstall() {
    await refresh();
    if (readOnly || isModalOpen() || pendingModels().length === 0) return;
    try {
      if (localStorage.getItem(STORAGE_KEYS.modelsPromptShown) === '1') return;
      localStorage.setItem(STORAGE_KEYS.modelsPromptShown, '1');
    } catch {
      return;
    }
    openModal();
  }

  function closeModal() {
    elements.modelModal?.classList.add('hidden');
  }

  elements.modelManagerBtn?.addEventListener('click', () => openModal());
  elements.modelModalCloseBtn?.addEventListener('click', closeModal);
  elements.modelModal?.addEventListener('click', (e) => {
    if (e.target === elements.modelModal) closeModal();
  });

  return {
    openModal,
    maybePromptInstall,
    closeModal,
    isModalOpen,
    refresh,
    refreshI18n: render,
  };
}
