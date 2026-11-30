import { defaultTranslate } from './i18n.js?v=1';

/**
 * Controls the top-bar Bilibili account entry and PipePipe-inspired login / access-control modal
 * (Passport QR scan login, manual cookie override, session verification, and cookie function toggles).
 */
async function readJsonResponse(res, t = defaultTranslate) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    const rawSnippet = text.trim().slice(0, 80);
    const snippet = rawSnippet ? `: ${rawSnippet}` : '';
    throw new Error(t('auth.nonJsonResponse', { status: res.status, snippet }));
  }
}

const LOGIN_PROMPT_DISMISSED_KEY = 'biliweb.loginPromptDismissed';

export function createAuthController({ elements, state, onAuthChanged, t = defaultTranslate }) {
  let browserScanGen = 0;
  let pollTimer = null;
  let pollGen = 0;
  let activeQrKey = '';
  let manualQrMode = false;
  let lastAuthJson = '';
  let lastQrMsg = null;
  let lastBrowserState = null;

  function stopPolling() {
    pollGen += 1;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function isModalOpen() {
    return Boolean(elements.authModal && !elements.authModal.classList.contains('hidden'));
  }

  function showModalError(msg = '') {
    if (!elements.authModalError) return;
    elements.authModalError.textContent = msg;
    elements.authModalError.classList.toggle('hidden', !msg);
  }

  function setSwitchUi(btn, checked) {
    if (!btn) return;
    btn.classList.toggle('is-checked', Boolean(checked));
    btn.setAttribute('aria-checked', String(Boolean(checked)));
  }

  function applyQrStatusText(text, tone = '') {
    if (!elements.authQrStatus) return;
    elements.authQrStatus.textContent = text;
    elements.authQrStatus.classList.toggle('is-ok', tone === 'ok');
    elements.authQrStatus.classList.toggle('is-bad', tone === 'bad');
  }

  function setQrStatusKey(key, tone = '', { rawMessage = '' } = {}) {
    lastQrMsg = { key, tone, rawMessage };
    applyQrStatusText(rawMessage || t(key), tone);
  }

  function renderHeaderStatus(auth) {
    const loggedIn = Boolean(auth?.loggedIn);
    const uname = auth?.user?.uname || '';
    const face = auth?.user?.face || '';

    if (elements.authDot) {
      elements.authDot.classList.toggle('ready', loggedIn);
      elements.authDot.classList.toggle('is-bad', !loggedIn);
    }
    if (elements.accountBtn) {
      elements.accountBtn.classList.toggle('is-logged-in', loggedIn);
    }
    if (elements.accountAvatar) {
      if (loggedIn && face) {
        elements.accountAvatar.src = face;
        elements.accountAvatar.classList.remove('hidden');
      } else {
        elements.accountAvatar.removeAttribute('src');
        elements.accountAvatar.classList.add('hidden');
      }
    }
    if (elements.accountBtnText) {
      elements.accountBtnText.textContent = loggedIn
        ? uname || (auth?.source === 'env' ? t('header.envLoggedIn') : t('header.loggedIn'))
        : t('header.login');
    }
  }

  function renderModalState(auth) {
    const loggedIn = Boolean(auth?.loggedIn);
    const showAccountCard = loggedIn && !manualQrMode;

    if (elements.authModalTitle) {
      elements.authModalTitle.textContent = loggedIn
        ? t('auth.modalManageTitle')
        : t('auth.modalLoginTitle');
    }
    elements.authAccountSection?.classList.toggle('hidden', !showAccountCard);
    elements.authAdvancedAccount?.classList.toggle('hidden', !loggedIn);
    elements.authQrSection?.classList.toggle('hidden', showAccountCard);

    if (loggedIn) {
      const user = auth?.user;
      if (elements.authProfileAvatar) {
        if (user?.face) {
          elements.authProfileAvatar.src = user.face;
          elements.authProfileAvatar.classList.remove('hidden');
        } else {
          elements.authProfileAvatar.removeAttribute('src');
          elements.authProfileAvatar.classList.add('hidden');
        }
      }
      if (elements.authProfileName) {
        elements.authProfileName.textContent = user?.uname || t('auth.accountDefaultName');
      }
      if (elements.authProfileMid) {
        elements.authProfileMid.textContent = user?.mid ? `UID ${user.mid}` : t('auth.credsReady');
      }
      if (elements.authProfileVip) {
        const vipText = user?.vipStatus === 1 ? user?.vipLabel || t('auth.vipDefault') : '';
        elements.authProfileVip.textContent = vipText;
        elements.authProfileVip.classList.toggle('hidden', !vipText);
      }
      if (elements.authSourceTag) {
        const sourceLabels = {
          qr: t('auth.sourceQr'),
          override: t('auth.sourceOverride'),
          cookie: t('auth.sourceOverride'),
          browser: t('auth.sourceBrowser'),
          env: t('auth.sourceEnv'),
        };
        elements.authSourceTag.textContent = sourceLabels[auth?.source] || t('header.loggedIn');
      }
      if (elements.authMaskedCookie) {
        elements.authMaskedCookie.textContent = auth?.maskedCookie || t('auth.maskedCookieFallback');
      }
      if (elements.authLogoutBtn) {
        elements.authLogoutBtn.disabled = auth?.source === 'env' && !auth?.hasOverrideCookie;
        elements.authLogoutBtn.title =
          auth?.source === 'env' ? t('auth.logoutEnvTitle') : t('auth.logoutTitle');
      }
    }

    setSwitchUi(elements.authFuncHighResBtn, auth?.cookieFunctions?.highRes !== false);
    setSwitchUi(elements.authFuncSubtitleBtn, auth?.cookieFunctions?.aiSubtitle !== false);
  }

  function applyAuthStatus(auth, { notify = true } = {}) {
    const prevAuth = state.auth || null;
    const normalized = auth || {
      loggedIn: false,
      source: 'none',
      cookieFunctions: { highRes: true, aiSubtitle: true },
      canUseHighRes: false,
      canUseSubtitles: false,
      user: null,
    };

    const nextKey = JSON.stringify(normalized);
    const changed = nextKey !== lastAuthJson;
    lastAuthJson = nextKey;

    state.auth = normalized;
    state.siteLoggedIn = Boolean(normalized.canUseSubtitles);

    renderHeaderStatus(normalized);
    renderModalState(normalized);

    if (notify && changed) {
      onAuthChanged?.(normalized, prevAuth);
    }
  }

  async function refreshQrCode() {
    stopPolling();
    activeQrKey = '';
    showModalError('');
    setQrStatusKey('auth.qrGenerating');
    elements.authQrRefreshBtn?.classList.add('hidden');
    if (elements.authQrBox) {
      elements.authQrBox.innerHTML = '';
    }

    const gen = pollGen;
    try {
      const res = await fetch('/api/auth/qrcode', { method: 'POST' });
      const json = await readJsonResponse(res, t);
      if (gen !== pollGen || !isModalOpen()) return;
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      activeQrKey = json.qrcodeKey || '';
      if (elements.authQrBox && json.qrSvg) {
        elements.authQrBox.innerHTML = json.qrSvg;
      }
      setQrStatusKey('auth.qrWaiting');
      schedulePoll(activeQrKey, gen);
    } catch (err) {
      if (gen !== pollGen) return;
      setQrStatusKey('auth.qrLoadFailed', 'bad');
      showModalError(err.message || t('auth.qrCreateFailed'));
      elements.authQrRefreshBtn?.classList.remove('hidden');
    }
  }

  function schedulePoll(qrcodeKey, gen) {
    if (!qrcodeKey || gen !== pollGen || !isModalOpen()) return;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (gen !== pollGen || !isModalOpen() || qrcodeKey !== activeQrKey) return;
      try {
        const res = await fetch(`/api/auth/qrcode/poll?key=${encodeURIComponent(qrcodeKey)}`);
        const json = await readJsonResponse(res, t);
        if (gen !== pollGen || !isModalOpen() || qrcodeKey !== activeQrKey) return;
        if (!res.ok || !json.ok) {
          throw new Error(json.error || `HTTP ${res.status}`);
        }

        if (json.status === 'waiting') {
          setQrStatusKey('auth.qrWaiting');
          schedulePoll(qrcodeKey, gen);
          return;
        }
        if (json.status === 'scanned') {
          setQrStatusKey('auth.qrScanned', 'ok', { rawMessage: json.message || '' });
          schedulePoll(qrcodeKey, gen);
          return;
        }
        if (json.status === 'expired') {
          setQrStatusKey('auth.qrExpired', 'bad', { rawMessage: json.message || '' });
          elements.authQrRefreshBtn?.classList.remove('hidden');
          return;
        }
        if (json.status === 'confirmed') {
          manualQrMode = false;
          setQrStatusKey('auth.qrConfirmed', 'ok');
          applyAuthStatus(json.auth, { notify: true });
          closeModal();
          return;
        }
        setQrStatusKey('auth.qrAbnormal', 'bad', { rawMessage: json.message || '' });
        elements.authQrRefreshBtn?.classList.remove('hidden');
      } catch (err) {
        if (gen !== pollGen || !isModalOpen()) return;
        setQrStatusKey('auth.qrPollFailed', 'bad', { rawMessage: err.message || '' });
        elements.authQrRefreshBtn?.classList.remove('hidden');
      }
    }, 2000);
  }

  function renderBrowserList(items) {
    const list = elements.authBrowserList;
    if (!list) return;
    list.replaceChildren();
    for (const item of items) {
      list.appendChild(item);
    }
  }

  function makeBrowserNote(text, tone = '') {
    const note = document.createElement('div');
    note.className = `meta-text auth-browser-note${tone ? ` is-${tone}` : ''}`;
    note.textContent = text;
    return note;
  }

  function renderBrowserSourcesState() {
    if (!lastBrowserState) return;
    if (lastBrowserState.kind === 'scanning') {
      renderBrowserList([makeBrowserNote(t('auth.browserScanning'))]);
      return;
    }
    if (lastBrowserState.kind === 'empty') {
      renderBrowserList([makeBrowserNote(t('auth.browserNone'))]);
      return;
    }
    if (lastBrowserState.kind === 'error') {
      renderBrowserList([makeBrowserNote(lastBrowserState.message || t('auth.browserScanFailed'), 'bad')]);
      return;
    }
    if (lastBrowserState.kind === 'list') {
      renderBrowserList(lastBrowserState.sources.map((source) => {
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
        btn.addEventListener('click', () => importFromBrowser(source, btn));
        return btn;
      }));
    }
  }

  async function importFromBrowser(source, btn) {
    showModalError('');
    const buttons = elements.authBrowserList?.querySelectorAll('button') || [];
    buttons.forEach((b) => { b.disabled = true; });
    const label = btn.querySelector('.auth-browser-action');
    if (label) label.textContent = t('auth.browserImporting');
    try {
      const res = await fetch('/api/auth/browser-import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: source.id }),
      });
      const json = await readJsonResponse(res, t);
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      manualQrMode = false;
      applyAuthStatus(json.auth, { notify: true });
      closeModal();
    } catch (err) {
      showModalError(err.message || t('auth.browserImportFailed'));
      buttons.forEach((b) => { b.disabled = false; });
      if (label) label.textContent = t('auth.browserImport');
    }
  }

  async function scanBrowserSources() {
    if (!elements.authBrowserList) return;
    const gen = ++browserScanGen;
    lastBrowserState = { kind: 'scanning' };
    renderBrowserSourcesState();
    try {
      const res = await fetch('/api/auth/browser-sources');
      const json = await readJsonResponse(res, t);
      if (gen !== browserScanGen) return;
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      // Hide browsers without a Bilibili login and those whose login Bilibili rejected as expired.
      const sources = (Array.isArray(json.sources) ? json.sources : [])
        .filter((s) => s.hasBiliLogin && s.loginStatus !== 'expired');
      if (sources.length === 0) {
        lastBrowserState = { kind: 'empty' };
        renderBrowserSourcesState();
        return;
      }
      lastBrowserState = { kind: 'list', sources };
      renderBrowserSourcesState();
    } catch (err) {
      if (gen !== browserScanGen) return;
      lastBrowserState = { kind: 'error', message: err.message || '' };
      renderBrowserSourcesState();
    }
  }

  function openModal({ startQr = false } = {}) {
    if (!elements.authModal) return;
    manualQrMode = Boolean(startQr);
    showModalError('');
    elements.authModal.classList.remove('hidden');
    renderModalState(state.auth);

    if (!state.auth?.loggedIn || manualQrMode) {
      refreshQrCode();
      scanBrowserSources();
    }
  }

  function closeModal() {
    stopPolling();
    manualQrMode = false;
    if (elements.authModal) {
      const wasOpen = isModalOpen();
      elements.authModal.classList.add('hidden');
      if (wasOpen && !state.auth?.loggedIn) {
        try {
          localStorage.setItem(LOGIN_PROMPT_DISMISSED_KEY, '1');
        } catch {
          // storage unavailable
        }
      }
    }
  }

  /**
   * Opens the login dialog once for first-time visitors who are not logged in.
   * After the user closes it without logging in, it no longer opens by itself.
   */
  function maybePromptLogin() {
    if (state.auth?.loggedIn || isModalOpen()) return;
    try {
      if (localStorage.getItem(LOGIN_PROMPT_DISMISSED_KEY) === '1') return;
    } catch {
      return;
    }
    openModal();
  }

  async function toggleCookieFunction(field) {
    const current = state.auth?.cookieFunctions || { highRes: true, aiSubtitle: true };
    const payload = {
      highRes: field === 'highRes' ? !current.highRes : current.highRes,
      aiSubtitle: field === 'aiSubtitle' ? !current.aiSubtitle : current.aiSubtitle,
    };
    showModalError('');
    try {
      const res = await fetch('/api/auth/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await readJsonResponse(res, t);
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      applyAuthStatus(json.auth, { notify: true });
    } catch (err) {
      showModalError(err.message || t('auth.settingsUpdateFailed'));
    }
  }

  function refreshI18n() {
    renderHeaderStatus(state.auth);
    renderModalState(state.auth);
    if (lastQrMsg) {
      applyQrStatusText(lastQrMsg.rawMessage || t(lastQrMsg.key), lastQrMsg.tone);
    } else if (elements.authQrStatus) {
      applyQrStatusText(t('auth.qrGenerating'));
    }
    renderBrowserSourcesState();
  }

  elements.accountBtn?.addEventListener('click', () => openModal());
  elements.authModalCloseBtn?.addEventListener('click', closeModal);
  elements.authModal?.addEventListener('click', (e) => {
    if (e.target === elements.authModal) closeModal();
  });
  elements.authQrRefreshBtn?.addEventListener('click', refreshQrCode);
  elements.authSwitchQrBtn?.addEventListener('click', () => {
    manualQrMode = true;
    renderModalState(state.auth);
    refreshQrCode();
    scanBrowserSources();
  });
  elements.authBrowserRescanBtn?.addEventListener('click', scanBrowserSources);

  elements.authVerifyBtn?.addEventListener('click', async () => {
    const btn = elements.authVerifyBtn;
    btn.disabled = true;
    showModalError('');
    try {
      const res = await fetch('/api/auth/verify', { method: 'POST' });
      const json = await readJsonResponse(res, t);
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      applyAuthStatus(json.auth, { notify: true });
      if (json.expired) {
        showModalError(t('auth.verifyExpired'));
      }
    } catch (err) {
      showModalError(err.message || t('auth.verifyFailed'));
    } finally {
      btn.disabled = false;
    }
  });

  elements.authLogoutBtn?.addEventListener('click', async () => {
    const btn = elements.authLogoutBtn;
    btn.disabled = true;
    showModalError('');
    try {
      const res = await fetch('/api/auth/logout', { method: 'POST' });
      const json = await readJsonResponse(res, t);
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      manualQrMode = false;
      applyAuthStatus(json.auth, { notify: true });
      if (!json.auth?.loggedIn) {
        refreshQrCode();
        scanBrowserSources();
      }
    } catch (err) {
      showModalError(err.message || t('auth.logoutFailed'));
    } finally {
      btn.disabled = false;
    }
  });

  elements.authCookieSaveBtn?.addEventListener('click', async () => {
    const rawCookie = elements.authCookieInput?.value || '';
    const btn = elements.authCookieSaveBtn;
    btn.disabled = true;
    showModalError('');
    try {
      const res = await fetch('/api/auth/cookie', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookie: rawCookie, overrideEnabled: true, verify: true }),
      });
      const json = await readJsonResponse(res, t);
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      if (elements.authCookieInput) elements.authCookieInput.value = '';
      manualQrMode = false;
      applyAuthStatus(json.auth, { notify: true });
      closeModal();
    } catch (err) {
      showModalError(err.message || t('auth.cookieVerifyFailed'));
    } finally {
      btn.disabled = false;
    }
  });

  elements.authFuncHighResBtn?.addEventListener('click', () => toggleCookieFunction('highRes'));
  elements.authFuncSubtitleBtn?.addEventListener('click', () => toggleCookieFunction('aiSubtitle'));

  return {
    applyAuthStatus,
    openModal,
    closeModal,
    maybePromptLogin,
    isModalOpen,
    refreshI18n,
  };
}
