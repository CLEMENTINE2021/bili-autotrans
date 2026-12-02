import { createBrowserImportPanel } from './authBrowserImport.js';
import { defaultTranslate } from './i18n.js';
import { STORAGE_KEYS } from './storageKeys.js';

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

/** Calls an /api/auth endpoint and returns its JSON; a non-2xx status or `ok: false` throws its error. */
async function requestJson(url, { method = 'GET', body, t = defaultTranslate } = {}) {
  const init = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const json = await readJsonResponse(res, t);
  if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

const LOGIN_PROMPT_DISMISSED_KEY = STORAGE_KEYS.loginPromptDismissed;

export function createAuthController({ elements, state, onAuthChanged, t = defaultTranslate }) {
  let pollTimer = null;
  let pollGen = 0;
  let activeQrKey = '';
  let manualQrMode = false;
  let lastAuthJson = '';
  let lastQrMsg = null;
  const api = (url, options = {}) => requestJson(url, { ...options, t });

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

  const browserImport = createBrowserImportPanel({
    elements,
    t,
    requestJson: api,
    showModalError,
    onImported: (auth) => {
      manualQrMode = false;
      applyAuthStatus(auth, { notify: true });
      closeModal();
    },
  });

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
      const json = await api('/api/auth/qrcode', { method: 'POST' });
      if (gen !== pollGen || !isModalOpen()) return;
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
        const json = await api(`/api/auth/qrcode/poll?key=${encodeURIComponent(qrcodeKey)}`);
        if (gen !== pollGen || !isModalOpen() || qrcodeKey !== activeQrKey) return;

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

  function openModal({ startQr = false } = {}) {
    if (!elements.authModal) return;
    manualQrMode = Boolean(startQr);
    showModalError('');
    elements.authModal.classList.remove('hidden');
    renderModalState(state.auth);

    if (!state.auth?.loggedIn || manualQrMode) {
      refreshQrCode();
      browserImport.scan();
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
      const json = await api('/api/auth/settings', { method: 'POST', body: payload });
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
    browserImport.refreshI18n();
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
    browserImport.scan();
  });

  elements.authVerifyBtn?.addEventListener('click', async () => {
    const btn = elements.authVerifyBtn;
    btn.disabled = true;
    showModalError('');
    try {
      const json = await api('/api/auth/verify', { method: 'POST' });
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
      const json = await api('/api/auth/logout', { method: 'POST' });
      manualQrMode = false;
      applyAuthStatus(json.auth, { notify: true });
      if (!json.auth?.loggedIn) {
        refreshQrCode();
        browserImport.scan();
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
      const json = await api('/api/auth/cookie', {
        method: 'POST',
        body: { cookie: rawCookie, overrideEnabled: true, verify: true },
      });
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
