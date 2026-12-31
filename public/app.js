import { createAuthController } from './authUi.js';
import { createCommentsController } from './commentsUi.js';
import { DanmakuRenderer } from './danmakuRenderer.js';
import {
  createI18n,
  formatCompactCount,
  formatLanguageOptionLabel,
  formatLocalizedDate,
  formatLocalizedDateTime,
} from './i18n.js';
import {
  buildBilibiliVideoUrl,
  DEFAULT_TARGET_LANG,
  getBilibiliUrlLabel,
  TARGET_LANGUAGES,
} from './langDetect.js';
import { createModelsController } from './modelsUi.js';
import { createSystemNotices } from './systemNotices.js';
import { migrateStorageKeys, STORAGE_KEYS } from './storageKeys.js';
import { createSubtitleController } from './subtitleUi.js';
import { formatDuration, isVideoInput } from './format.js';
import { createPlayerHud } from './playerHud.js';
import { createPopMenus } from './popMenus.js';
import {
  compareVideoStreams,
  isMimeSupported,
  pickDefaultAudioIndex,
  pickDefaultVideoIndex,
} from './streamSelection.js';
import { createFeedTabsUi } from './feedTabsUi.js';
import { filterItems } from './feedTabs.js';
import { createCoverOcr } from './coverOcr.js';
import { createFrameOverlay, createFrameTranslator } from './frameTranslate.js';
import {
  COVER_SETTINGS_KEY,
  createCoverTranslator,
  createVisibilityObserver,
  loadCoverSettings,
} from './coverTranslate.js';

migrateStorageKeys();
const PREFS_KEY = STORAGE_KEYS.prefs;

const $ = (id) => document.getElementById(id);

// Element ids are shared with commentsUi.js / subtitleUi.js.
const elements = {
  brandHomeBtn: $('brandHomeBtn'),
  searchForm: $('searchForm'),
  searchInput: $('searchInput'),
  searchTranslateBtn: $('searchTranslateBtn'),
  searchBtn: $('searchBtn'),
  sessionText: $('sessionText'),
  refreshSessionBtn: $('refreshSessionBtn'),
  accountBtn: $('accountBtn'),
  accountAvatar: $('accountAvatar'),
  authDot: $('authDot'),
  accountBtnText: $('accountBtnText'),
  authModal: $('authModal'),
  authModalTitle: $('authModalTitle'),
  authModalCloseBtn: $('authModalCloseBtn'),
  authModalError: $('authModalError'),
  authAccountSection: $('authAccountSection'),
  authProfileAvatar: $('authProfileAvatar'),
  authProfileName: $('authProfileName'),
  authProfileVip: $('authProfileVip'),
  authSourceTag: $('authSourceTag'),
  authAdvancedAccount: $('authAdvancedAccount'),
  authProfileMid: $('authProfileMid'),
  authMaskedCookie: $('authMaskedCookie'),
  authVerifyBtn: $('authVerifyBtn'),
  authSwitchQrBtn: $('authSwitchQrBtn'),
  authLogoutBtn: $('authLogoutBtn'),
  authQrSection: $('authQrSection'),
  authQrBox: $('authQrBox'),
  authQrStatus: $('authQrStatus'),
  authQrRefreshBtn: $('authQrRefreshBtn'),
  authBrowserList: $('authBrowserList'),
  authBrowserRescanBtn: $('authBrowserRescanBtn'),
  authCookieInput: $('authCookieInput'),
  authCookieSaveBtn: $('authCookieSaveBtn'),
  authFuncHighResBtn: $('authFuncHighResBtn'),
  authFuncSubtitleBtn: $('authFuncSubtitleBtn'),
  siteLangMenu: $('siteLangMenu'),
  siteLangBtn: $('siteLangBtn'),
  siteLangBtnText: $('siteLangBtnText'),
  siteLangList: $('siteLangList'),
  siteLangSelect: $('siteLangSelect'),
  headerPopMenus: document.querySelectorAll('.header-pop-menu'),
  translatorModelStatus: $('translatorModelStatus'),
  modelRecommend: $('modelRecommend'),
  modelManagerBtn: $('modelManagerBtn'),
  modelManagerBtnText: $('modelManagerBtnText'),
  modelModal: $('modelModal'),
  modelModalCloseBtn: $('modelModalCloseBtn'),
  modelModalError: $('modelModalError'),
  modelList: $('modelList'),

  homeView: $('homeView'),
  feedHeader: $('feedHeader'),
  feedTabs: document.querySelectorAll('.seg-tab[data-feed-kind]'),
  refreshFeedBtn: $('refreshFeedBtn'),
  customFeedTabs: $('customFeedTabs'),
  addFeedTabBtn: $('addFeedTabBtn'),
  editFeedTabBtn: $('editFeedTabBtn'),
  feedTabModal: $('feedTabModal'),
  feedTabModalTitle: $('feedTabModalTitle'),
  feedTabForm: $('feedTabForm'),
  feedTabCloseBtn: $('feedTabCloseBtn'),
  feedTabError: $('feedTabError'),
  feedTabName: $('feedTabName'),
  feedTabSource: $('feedTabSource'),
  feedTabRankingRow: $('feedTabRankingRow'),
  feedTabPartition: $('feedTabPartition'),
  feedTabSearchRow: $('feedTabSearchRow'),
  feedTabKeyword: $('feedTabKeyword'),
  feedTabOrder: $('feedTabOrder'),
  feedTabExclude: $('feedTabExclude'),
  feedTabMinDuration: $('feedTabMinDuration'),
  feedTabMaxDuration: $('feedTabMaxDuration'),
  feedTabMinViews: $('feedTabMinViews'),
  feedTabDeleteBtn: $('feedTabDeleteBtn'),
  searchHeader: $('searchHeader'),
  searchSummary: $('searchSummary'),
  clearSearchBtn: $('clearSearchBtn'),
  coverModeSelect: $('coverModeSelect'),
  frameTranslateToggle: $('frameTranslateToggle'),
  searchOrderSelect: $('searchOrderSelect'),
  searchDurationSelect: $('searchDurationSelect'),
  feedError: $('feedError'),
  feedGrid: $('feedGrid'),
  loadMoreBtn: $('loadMoreBtn'),

  playerSection: $('playerSection'),
  videoStage: $('videoStage'),
  videoPlayer: $('videoPlayer'),
  danmakuLayer: $('danmakuLayer'),
  subtitleOverlay: $('subtitleOverlay'),
  systemNotices: $('systemNotices'),
  playerOverlay: $('playerOverlay'),
  overlayMessage: $('overlayMessage'),
  playerSeekBuffered: $('playerSeekBuffered'),
  playerSeekFill: $('playerSeekFill'),
  playerSeekInput: $('playerSeekInput'),
  ambientCanvas: $('ambientCanvas'),
  playPauseBtn: $('playPauseBtn'),
  timeDisplay: $('timeDisplay'),
  muteBtn: $('muteBtn'),
  volumeRange: $('volumeRange'),
  hudDanmakuBtn: $('hudDanmakuBtn'),
  stageFullscreenBtn: $('stageFullscreenBtn'),
  hudMenus: document.querySelectorAll('.hud-menu'),
  hudSubtitleBtn: $('hudSubtitleBtn'),
  hudSpeedBtn: $('hudSpeedBtn'),
  hudQualityBtn: $('hudQualityBtn'),
  hudDanmakuHint: $('hudDanmakuHint'),
  hudCodecHint: $('hudCodecHint'),
  hudVolumeBtn: $('hudVolumeBtn'),
  volumeValue: $('volumeValue'),
  resolutionList: $('resolutionList'),
  codecList: $('codecList'),
  errorBanner: $('errorBanner'),
  videoTrackSelect: $('videoTrackSelect'),
  audioTrackSelect: $('audioTrackSelect'),
  speedSelect: $('speedSelect'),
  danmakuToggleBtn: $('danmakuToggleBtn'),
  danmakuOpacitySelect: $('danmakuOpacitySelect'),
  danmakuDensitySelect: $('danmakuDensitySelect'),
  subtitleSizeSelect: $('subtitleSizeSelect'),

  videoTitle: $('videoTitle'),
  partSubtitle: $('partSubtitle'),
  uploaderAvatar: $('uploaderAvatar'),
  uploaderName: $('uploaderName'),
  publishDate: $('publishDate'),
  bvidLink: $('bvidLink'),
  bvidText: $('bvidText'),
  statsRow: $('statsRow'),
  videoDesc: $('videoDesc'),
  sideTabs: $('sideTabs'),
  sideTabButtons: document.querySelectorAll('[data-side-tab]'),
  pagesCount: $('pagesCount'),
  pagesList: $('pagesList'),
  relatedList: $('relatedList'),

  subtitlesPanel: $('subtitlesPanel'),
  subtitlesCount: $('subtitlesCount'),
  subtitlesSummaryHint: $('subtitlesSummaryHint'),
  lmtBpCanvas: $('lmtBpCanvas'),
  lmtBpWires: $('lmtBpWires'),
  lmtWireSrcTr: $('lmtWireSrcTr'),
  lmtWireTrOut: $('lmtWireTrOut'),
  lmtStepSource: $('lmtStepSource'),
  lmtStepTranslate: $('lmtStepTranslate'),
  lmtStepOutput: $('lmtStepOutput'),
  lmtSourcePins: $('lmtSourcePins'),
  lmtTranslatePins: $('lmtTranslatePins'),
  lmtOutputPins: $('lmtOutputPins'),
  lmtPinSourceOut: $('lmtPinSourceOut'),
  lmtSourcePinText: $('lmtSourcePinText'),
  lmtPinTranslateIn: $('lmtPinTranslateIn'),
  lmtPinTranslateOut: $('lmtPinTranslateOut'),
  lmtTranslatePinText: $('lmtTranslatePinText'),
  lmtPinOutputIn: $('lmtPinOutputIn'),
  lmtOutputPinText: $('lmtOutputPinText'),
  lmtMeterTrack: $('lmtMeterTrack'),
  lmtMeterFill: $('lmtMeterFill'),
  lmtTargetLangSelect: $('lmtTargetLangSelect'),
  lmtModeNativeBtn: $('lmtModeNativeBtn'),
  lmtModeAsrBtn: $('lmtModeAsrBtn'),
  lmtNativeSection: $('lmtNativeSection'),
  lmtNativeTrackWrap: $('lmtNativeTrackWrap'),
  lmtNativeTrackMenu: $('lmtNativeTrackMenu'),
  lmtNativeTrackBtn: $('lmtNativeTrackBtn'),
  lmtNativeTrackList: $('lmtNativeTrackList'),
  lmtNativeTrackEmpty: $('lmtNativeTrackEmpty'),
  lmtAsrSection: $('lmtAsrSection'),
  lmtAsrDetailLabel: $('lmtAsrDetailLabel'),
  lmtAsrRetryBtn: $('lmtAsrRetryBtn'),
  lmtSubtitleEnableBtn: $('lmtSubtitleEnableBtn'),
  lmtTranslateToggleBtn: $('lmtTranslateToggleBtn'),
  lmtBilingualBtn: $('lmtBilingualBtn'),
  lmtSubtitleSizeButtons: document.querySelectorAll('[data-sub-size]'),
  translateAllSubtitlesBtn: $('translateAllSubtitlesBtn'),
  exportSubtitlesVttBtn: $('exportSubtitlesVttBtn'),
  subtitlesTimelineHint: $('subtitlesTimelineHint'),
  subtitlesTimelineList: $('subtitlesTimelineList'),
  subtitlesTimelineEmpty: $('subtitlesTimelineEmpty'),

  commentsTotalCount: $('commentsTotalCount'),
  commentSortTabs: document.querySelectorAll('.seg-tab[data-comment-sort]'),
  commentsError: $('commentsError'),
  commentsList: $('commentsList'),
  commentsLoadMoreBtn: $('commentsLoadMoreBtn'),
  commentsStatusText: $('commentsStatusText'),
};

const state = {
  data: null,
  dashPlayer: null,
  selectedVideoIdx: 0,
  selectedAudioIdx: 0,
  playbackRate: 1,
  siteLoggedIn: false,
  auth: null,

  // Home list: either the feed or a search result list.
  listMode: 'feed',
  listLang: null,
  feedKind: 'recommended',
  search: { query: '', page: 1, order: 'totalrank', duration: '0', hasMore: false },

  danmakuCount: 0,
  danmakuEnabled: true,
  danmakuOpacity: '0.95',
  danmakuDensity: 'balanced',
  siteLang: DEFAULT_TARGET_LANG,
  frameTranslateEnabled: true,
  subtitleEnabled: true,
  subtitleTranslateEnabled: true,
  subtitleBilingual: true,
  subtitleSize: '1',
  targetLanguages: TARGET_LANGUAGES,
  commentSort: 'top',
  commentNextOffset: '',
  commentIsEnd: false,
};

let translatorPollTimer = null;
let listRequestGeneration = 0;
let lastVisitorSession = null;
let lastTranslatorStatus = null;
let lastDanmakuStatusKey = '';
let lastFeedErrorState = null;
let lastSearchSummaryState = null;

const i18n = createI18n({ initialLocale: state.siteLang });
const t = (key, vars) => i18n.t(key, vars);
const systemNotices = createSystemNotices({ container: elements.systemNotices, t });
// Custom home tabs; paging position of the keyword-search ones ("换一批" moves to the next page).
const feedTabsUi = createFeedTabsUi({ elements, t, onSelect: (kind) => loadFeed(kind) });
const customFeedPages = new Map();

// Shared by covers, paused video frames and the search bar.
async function translateTexts(texts, targetLang, mode = 'cover', { signal, sourceLang } = {}) {
  const res = await fetch('/api/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // 'cover' asks for short headline-style text; 'subtitle' is a plain translation. Neither answers a question the way the old 'comment' prompt did.
    body: JSON.stringify({ texts, mode, targetLang, sourceLang }),
    signal,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) {
    const err = new Error(json.error || `HTTP ${res.status}`);
    err.code = json.code || '';
    err.category = json.category || 'translate';
    throw err;
  }
  if (mode !== 'danmaku' || json.translator?.state !== lastTranslatorStatus?.state) {
    updateTranslatorStatus(json.translator);
  }
  return json.translations || [];
}

const coverTranslator = createCoverTranslator({
  ocr: createCoverOcr(),
  translateTexts,
  getTargetLang: () => state.siteLang,
  onMissingModel: (category) =>
    systemNotices.show({
      id: 'cover-model',
      level: 'warn',
      text: t(category === 'translate' ? 'models.translateMissingPill' : 'coverTr.ocrMissing'),
      onClick: () => modelsUi.openModal(category),
    }),
  settings: loadCoverSettings(),
  saveSettings: (settings) => {
    try {
      localStorage.setItem(COVER_SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // storage unavailable: the choice lasts for this page load
    }
  },
  observeVisible: createVisibilityObserver,
});
elements.coverModeSelect.value = coverTranslator.getSettings().mode;
// The first page of "Other settings" shows the current cover choice next to its entry.
function syncCoverSettingsHint() {
  const hint = $('coverSettingsHint');
  const option = elements.coverModeSelect.options[elements.coverModeSelect.selectedIndex];
  if (hint && option) hint.textContent = option.textContent;
}
syncCoverSettingsHint();
elements.coverModeSelect.addEventListener('change', () => {
  coverTranslator.setSettings({ mode: elements.coverModeSelect.value });
  syncCoverSettingsHint();
});

const frameTranslator = createFrameTranslator({
  video: elements.videoPlayer,
  isEnabled: () => state.frameTranslateEnabled && Boolean(state.data),
  getTargetLang: () => state.siteLang,
  translateTexts,
  render: createFrameOverlay({
    video: elements.videoPlayer,
    layer: $('frameTranslations'),
    controls: $('playerControlsOverlay'),
    subtitles: elements.subtitleOverlay,
  }),
  setBusy: (busy) => $('frameTranslateBusy').classList.toggle('hidden', !busy),
  onError: (err) => {
    const missing = err.code === 'MODEL_NOT_INSTALLED';
    const missingKey = err.category === 'translate' ? 'models.translateMissingPill' : 'frameTr.ocrMissing';
    systemNotices.show({
      id: 'frame-translate',
      level: missing ? 'warn' : 'error',
      text: t(missing ? missingKey : 'frameTr.failed'),
      onClick: missing ? () => modelsUi.openModal(err.category) : null,
    });
  },
});

function syncFrameToggle() {
  elements.frameTranslateToggle.classList.toggle('is-checked', state.frameTranslateEnabled);
  elements.frameTranslateToggle.setAttribute('aria-checked', String(state.frameTranslateEnabled));
}
elements.frameTranslateToggle.addEventListener('click', () => {
  state.frameTranslateEnabled = !state.frameTranslateEnabled;
  syncFrameToggle();
  savePrefs();
  systemNotices.dismiss('frame-translate');
  frameTranslator.refresh();
});

const danmakuRenderer = new DanmakuRenderer(elements.danmakuLayer, elements.videoPlayer, {
  translateTexts,
  onTranslateError(err) {
    if (err.code === 'MODEL_NOT_INSTALLED') updateTranslatorStatus({ state: 'not_installed' });
  },
});
const popMenus = createPopMenus({ elements, t, getPlayback: () => state });
const { closeHeaderPopMenus, isHeaderPopMenuOpen, renderQualityMenu, refreshHudMenus } = popMenus;
// Created at boot, once the DOM wiring below has run.
let playerHud = null;

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatCount(n) {
  return formatCompactCount(n, state.siteLang);
}

function formatUnixTime(sec) {
  return formatLocalizedDateTime(sec, state.siteLang);
}

function formatDate(sec) {
  return formatLocalizedDate(sec, state.siteLang);
}

// ---------------------------------------------------------------------------
// Player overlay / errors
// ---------------------------------------------------------------------------

function showOverlay(message) {
  elements.overlayMessage.textContent = message;
  elements.playerOverlay.classList.remove('hidden');
}

function hideOverlay() {
  elements.playerOverlay.classList.add('hidden');
}

function showError(message) {
  elements.errorBanner.textContent = message;
  elements.errorBanner.classList.remove('hidden');
}

function clearError() {
  elements.errorBanner.textContent = '';
  elements.errorBanner.classList.add('hidden');
}

// ---------------------------------------------------------------------------
// Language + residual translation of titles
// ---------------------------------------------------------------------------

function syncSiteLangMenu() {
  const selectedCode = elements.siteLangSelect?.value || state.siteLang;
  const activeItem = (state.targetLanguages || []).find((item) => item.code === selectedCode);
  if (elements.siteLangBtn) {
    elements.siteLangBtnText.textContent = activeItem
      ? activeItem.nativeName || activeItem.label.split(' ')[0]
      : selectedCode;
    elements.siteLangBtn.setAttribute('aria-label', `${t('header.langMenuLabel')} · ${elements.siteLangBtnText.textContent}`);
    elements.siteLangBtn.title = selectedCode === 'zh'
      ? t('header.langBtnZhTitle')
      : t('header.langBtnTitle');
  }
  if (elements.siteLangList) {
    for (const btn of elements.siteLangList.children) {
      const isSelected = btn.dataset.value === selectedCode;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
    }
  }
}

function renderLanguageSelect() {
  const languages = state.targetLanguages;
  if (!Array.isArray(languages) || languages.length === 0) return;
  const hasSelected = languages.some((item) => item.code === state.siteLang);
  const selectedCode = hasSelected ? state.siteLang : languages[0].code;
  const getOptionLabel = (item) => {
    const base = formatLanguageOptionLabel(item, t);
    return item.code === 'zh' ? `${base} (${t('header.langOriginalTag')})` : base;
  };
  const getOptionTitle = (item) => {
    if (item.code === 'zh') return t('header.langOptionOriginalTitle');
    return item.biliLocale ? t('header.langOptionOfficialTitle') : t('header.langOptionModelTitle');
  };
  for (const select of [elements.siteLangSelect, elements.lmtTargetLangSelect]) {
    if (!select) continue;
    select.innerHTML = '';
    for (const item of languages) {
      const opt = document.createElement('option');
      opt.value = item.code;
      opt.textContent = getOptionLabel(item);
      opt.title = getOptionTitle(item);
      if (select === elements.lmtTargetLangSelect) {
        opt.dataset.shortLabel = item.nativeName || item.label.split(' ')[0];
      }
      select.appendChild(opt);
    }
    select.value = selectedCode;
  }
  if (elements.siteLangList) {
    elements.siteLangList.innerHTML = '';
    for (const item of languages) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hud-opt';
      btn.setAttribute('role', 'option');
      btn.dataset.value = item.code;
      btn.textContent = getOptionLabel(item);
      btn.title = getOptionTitle(item);
      btn.addEventListener('click', () => {
        if (elements.siteLangSelect.value !== item.code) {
          elements.siteLangSelect.value = item.code;
          elements.siteLangSelect.dispatchEvent(new Event('change'));
        }
        closeHeaderPopMenus();
      });
      elements.siteLangList.appendChild(btn);
    }
  }
  syncSiteLangMenu();
}

// ---------------------------------------------------------------------------
// Server status (session, translator model)
// ---------------------------------------------------------------------------

const announcedTranslatorProblems = new Set();

/**
 * Tells the user when translation cannot run. A missing model is mentioned once per page load (the header
 * pill keeps pointing at it afterwards); a load failure is reported once per video.
 */
function announceTranslatorProblems(tr = lastTranslatorStatus) {
  const sessionId = state.data?.sessionId;
  if (!tr || !sessionId) return;
  const key = tr.state === 'not_installed' ? 'not_installed' : `${sessionId}:${tr.state}`;
  if (announcedTranslatorProblems.has(key)) return;
  if (tr.state === 'not_installed') {
    announcedTranslatorProblems.add(key);
    systemNotices.show({
      id: 'translator-problem',
      level: 'warn',
      text: t('models.translateMissingPill'),
      onClick: () => modelsUi.openModal('translate'),
    });
  } else if (tr.state === 'error' && tr.error) {
    announcedTranslatorProblems.add(key);
    systemNotices.show({ id: 'translator-problem', level: 'error', text: t('translator.error', { error: tr.error }) });
  }
}

function updateTranslatorStatus(tr) {
  if (!tr) return;
  lastTranslatorStatus = tr;
  danmakuRenderer.setTranslateEnabled(!['not_installed', 'downloading', 'error'].includes(tr.state));
  announceTranslatorProblems(tr);
  if (Array.isArray(tr.languages) && tr.languages.length > 0) {
    state.targetLanguages = tr.languages;
    renderLanguageSelect();
  }

  const pill = elements.translatorModelStatus;
  pill.classList.remove('error');
  pill.classList.remove('is-action');
  pill.disabled = true;
  if (tr.state === 'not_installed') {
    pill.textContent = t('models.translateMissingPill');
    pill.classList.add('is-action');
    pill.disabled = false;
  } else if (tr.state === 'downloading' && tr.download?.active) {
    const dl = tr.download;
    const got = (Number(dl.receivedBytes || 0) / (1024 * 1024)).toFixed(0);
    const total = dl.totalBytes ? `/${(dl.totalBytes / (1024 * 1024)).toFixed(0)} MB` : ' MB';
    pill.textContent = t('translator.downloading', { percent: dl.percent || 0, got, total });
  } else if (tr.state === 'loading') {
    pill.textContent = t('translator.loading');
  } else if (tr.state === 'error' && tr.error) {
    pill.textContent = t('translator.error', { error: tr.error });
    pill.classList.add('error');
  } else {
    pill.textContent = '';
  }
  pill.title = pill.textContent;
  pill.classList.toggle('hidden', !pill.textContent);
}

function scheduleTranslatorStatusPoll() {
  if (translatorPollTimer !== null) return;
  translatorPollTimer = setTimeout(async () => {
    translatorPollTimer = null;
    try {
      const json = await (await fetch('/api/status')).json();
      updateTranslatorStatus(json.translator);
      if (['downloading', 'loading'].includes(json.translator?.state)) scheduleTranslatorStatusPoll();
    } catch {
      // ignore poll failure
    }
  }, 600);
}

async function warmupTranslator() {
  try {
    const json = await (await fetch('/api/translate/warmup', { method: 'POST' })).json();
    updateTranslatorStatus(json.translator);
    if (['downloading', 'loading'].includes(json.translator?.state)) scheduleTranslatorStatusPoll();
  } catch {
    // ignore warmup network error
  }
}

function updateSessionStatus(summary) {
  if (summary !== undefined) {
    lastVisitorSession = summary;
  }
  const s = lastVisitorSession;
  elements.sessionText.textContent = s?.initialized
    ? t('auth.visitorReady', { buvid3: s.buvid3 || '--' })
    : t('auth.visitorUninitialized');
}

async function fetchStatus() {
  try {
    const json = await (await fetch('/api/status')).json();
    const authStatus = json.auth || {
      loggedIn: Boolean(json.envCookieConfigured),
      source: json.envCookieConfigured ? 'env' : 'none',
      cookieFunctions: { highRes: true, aiSubtitle: true },
      canUseHighRes: Boolean(json.envCookieConfigured),
      canUseSubtitles: Boolean(json.envCookieConfigured),
      user: null,
    };
    authUi.applyAuthStatus(authStatus, { notify: false });
    updateSessionStatus(json.visitorSession);
    updateTranslatorStatus(json.translator);
    subtitleUi.setSiteLoginStatus(state.siteLoggedIn);
    return true;
  } catch {
    authUi.applyAuthStatus(null, { notify: false });
    updateSessionStatus(null);
    subtitleUi.setSiteLoginStatus(false);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Video cards (feed + search results + related)
// ---------------------------------------------------------------------------

function createThumb(thumbnailUrl, duration) {
  const wrap = document.createElement('div');
  wrap.className = 'thumb';
  const img = document.createElement('img');
  img.referrerPolicy = 'no-referrer';
  img.loading = 'lazy';
  img.alt = '';
  img.src = thumbnailUrl ? `${thumbnailUrl}@480w_270h_1c.webp` : '';
  img.onerror = () => {
    if (thumbnailUrl && img.src !== thumbnailUrl) img.src = thumbnailUrl;
  };
  const dur = document.createElement('span');
  dur.className = 'thumb-duration';
  dur.textContent = formatDuration(duration);
  wrap.append(img, dur);
  return wrap;
}

function createVideoCard(item, { compact = false } = {}) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = compact ? 'side-item video-row' : 'video-card';
  card.title = item.title;

  const body = document.createElement('div');
  body.className = 'video-card-body';
  const title = document.createElement('div');
  title.className = 'video-card-title';
  title.textContent = item.title;
  const meta = document.createElement('div');
  meta.className = 'video-card-meta';
  const datePart = !compact && item.pubdate ? ` · ${formatDate(item.pubdate)}` : '';
  meta.textContent = `${item.uploader?.name || 'BiliBili'} · ${t('home.viewsCount', { count: formatCount(item.viewCount) })}${datePart}`;
  body.append(title, meta);

  const thumb = createThumb(item.thumbnailUrl, item.duration);
  card.append(thumb, body);
  coverTranslator.attach(thumb, item.thumbnailUrl);
  card.addEventListener('click', () => openVideo(item.bvid));

  return card;
}

function renderVideoGrid(items, { append = false, emptyText = '' } = {}) {
  if (!append) elements.feedGrid.innerHTML = '';
  if (!append && (!items || items.length === 0)) {
    const empty = document.createElement('div');
    empty.className = 'empty-hint';
    empty.textContent = emptyText;
    elements.feedGrid.appendChild(empty);
    return;
  }
  for (const item of items) {
    elements.feedGrid.appendChild(createVideoCard(item));
  }
}

function renderSkeletons(count = 12) {
  elements.feedGrid.innerHTML = '';
  for (let i = 0; i < count; i++) {
    const sk = document.createElement('div');
    sk.className = 'skeleton';
    elements.feedGrid.appendChild(sk);
  }
}

// ---------------------------------------------------------------------------
// Home list: feed + search
// ---------------------------------------------------------------------------

function setListMode(mode) {
  state.listMode = mode;
  elements.feedHeader.classList.toggle('hidden', mode !== 'feed');
  elements.searchHeader.classList.toggle('hidden', mode !== 'search');
  if (mode === 'feed') elements.loadMoreBtn.classList.add('hidden');
}

function showListError(message) {
  elements.feedError.textContent = message;
  elements.feedError.classList.remove('hidden');
}

async function fetchCustomTabItems(tab, { advance }) {
  if (tab.source === 'search') {
    let page = customFeedPages.get(tab.id) || 1;
    if (advance) page += 1;
    const params = new URLSearchParams({ q: tab.keyword, page: String(page), order: tab.order,
      duration: '0',
      lang: state.siteLang,
    });
    let res = await fetch(`/api/search?${params}`);
    let json = await res.json();
    // Past the last page: start over from the first.
    if (res.ok && json.ok && page > 1 && json.items.length === 0) {
      page = 1;
      params.set('page', '1');
      res = await fetch(`/api/search?${params}`);
      json = await res.json();
    }
    if (!res.ok || !json.ok) throw new Error(json.error || t('home.feedHttpError', { status: res.status }));
    customFeedPages.set(tab.id, page);
    return json.items;
  }
  const res = await fetch(`/api/feed?kind=top100&rid=${tab.rid}&lang=${encodeURIComponent(state.siteLang)}`);
  const json = await res.json();
  if (!res.ok || !json.ok) throw new Error(json.error || t('home.feedHttpError', { status: res.status }));
  return json.items;
}

async function loadFeed(kind = state.feedKind, { refresh = false } = {}) {
  const customTab = feedTabsUi.getTab(kind);
  if (kind.startsWith('custom:') && !customTab) kind = 'recommended';
  if (customTab && !refresh) customFeedPages.delete(customTab.id);
  setListMode('feed');
  state.feedKind = kind;
  feedTabsUi.render(kind);
  state.listLang = state.siteLang;
  lastFeedErrorState = null;
  lastSearchSummaryState = null;
  const reqGen = ++listRequestGeneration;
  for (const tab of document.querySelectorAll('.seg-tab[data-feed-kind]')) {
    const active = tab.dataset.feedKind === kind;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }

  elements.feedError.classList.add('hidden');
  elements.refreshFeedBtn.disabled = true;
  renderSkeletons();

  try {
    if (customTab) {
      const items = await fetchCustomTabItems(customTab, { advance: refresh });
      if (reqGen !== listRequestGeneration) return;
      renderVideoGrid(filterItems(items, customTab.filters), {
        emptyText: items.length > 0 ? t('feedTabs.emptyAfterFilter') : t('home.emptyFeed'),
      });
      fetchStatus();
      return;
    }
    const res = await fetch(`/api/feed?kind=${encodeURIComponent(kind)}&lang=${encodeURIComponent(state.siteLang)}`);
    const json = await res.json();
    if (reqGen !== listRequestGeneration) return;
    if (!res.ok || !json.ok) throw new Error(json.error || t('home.feedHttpError', { status: res.status }));
    renderVideoGrid(json.items, { emptyText: t('home.emptyFeed') });
    fetchStatus();
  } catch (err) {
    if (reqGen !== listRequestGeneration) return;
    elements.feedGrid.innerHTML = '';
    lastFeedErrorState = err.message ? { raw: err.message } : { key: 'home.feedError' };
    showListError(err.message || t('home.feedError'));
  } finally {
    if (reqGen === listRequestGeneration) elements.refreshFeedBtn.disabled = false;
  }
}

async function runSearch({ append = false } = {}) {
  const s = state.search;
  if (!s.query) return;
  setListMode('search');
  state.listLang = state.siteLang;
  lastFeedErrorState = null;
  const reqGen = ++listRequestGeneration;
  if (!append) {
    s.page = 1;
    lastSearchSummaryState = { kind: 'searching', query: s.query };
    elements.searchSummary.textContent = t('home.searching', { query: s.query });
    renderSkeletons();
    window.scrollTo({ top: 0 });
  }
  elements.feedError.classList.add('hidden');
  elements.loadMoreBtn.disabled = true;
  elements.loadMoreBtn.textContent = t('common.loading');

  try {
    const params = new URLSearchParams({
      q: s.query,
      page: String(append ? s.page + 1 : 1),
      order: s.order,
      duration: s.duration,
      lang: state.siteLang,
    });
    const res = await fetch(`/api/search?${params}`);
    const json = await res.json();
    if (reqGen !== listRequestGeneration) return;
    if (!res.ok || !json.ok) throw new Error(json.error || t('home.searchHttpError', { status: res.status }));

    s.page = json.page;
    s.hasMore = Boolean(json.hasMore);
    if (json.numResults > 0) {
      lastSearchSummaryState = { kind: 'count', query: s.query, numResults: json.numResults };
      elements.searchSummary.textContent = t('home.searchCount', { query: s.query, count: formatCount(json.numResults) });
    } else {
      lastSearchSummaryState = { kind: 'empty', query: s.query };
      elements.searchSummary.textContent = t('home.searchEmptySummary', { query: s.query });
    }
    renderVideoGrid(json.items, { append, emptyText: t('home.searchEmptyHint') });
  } catch (err) {
    if (reqGen !== listRequestGeneration) return;
    if (!append) {
      elements.feedGrid.innerHTML = '';
      lastSearchSummaryState = { kind: 'queryOnly', query: s.query };
      elements.searchSummary.textContent = `「${s.query}」`;
    }
    showListError(err.message || t('home.searchError'));
  } finally {
    if (reqGen === listRequestGeneration) {
      elements.loadMoreBtn.disabled = false;
      elements.loadMoreBtn.textContent = t('home.loadMore');
      elements.loadMoreBtn.classList.toggle('hidden', !s.hasMore);
    }
  }
}

function startSearch(query) {
  state.search.query = query.trim();
  state.search.hasMore = false;
  elements.searchInput.value = state.search.query;
  setUrl({ q: state.search.query });
  showHomeView();
  runSearch();
}

function exitSearch() {
  state.search.query = '';
  elements.searchInput.value = '';
  setUrl({});
  loadFeed(state.feedKind);
}

// ---------------------------------------------------------------------------
// Views + URL state
// ---------------------------------------------------------------------------

function setUrl(params, { replace = false } = {}) {
  const url = new URL(window.location.href);
  url.search = new URLSearchParams(params).toString();
  if (url.toString() === window.location.href) return;
  window.history[replace ? 'replaceState' : 'pushState']({}, '', url.toString());
}

function teardownPlayer() {
  destroyDashPlayer();
  danmakuRenderer.setItems([]);
  subtitleUi.resetSubtitles();
  commentsUi.resetComments();
  state.danmakuCount = 0;
  state.data = null;
  renderQualityMenu();
  clearError();
  hideOverlay();
}

/** Shows the home list (feed or current search), reloading it if the language changed. */
function showHomeView() {
  if (!elements.playerSection.classList.contains('hidden')) teardownPlayer();
  elements.playerSection.classList.add('hidden');
  elements.homeView.classList.remove('hidden');
}

function returnToList() {
  showHomeView();
  if (state.listMode === 'search' && state.search.query) {
    setUrl({ q: state.search.query });
    if (state.listLang !== state.siteLang) runSearch();
  } else {
    setUrl({});
    if (state.listLang !== state.siteLang) loadFeed(state.feedKind);
  }
}

function goHome() {
  if (state.listMode === 'search') {
    showHomeView();
    exitSearch();
  } else {
    returnToList();
  }
}

function openVideo(input, page = null) {
  const params = { url: String(input).trim() };
  if (page) params.p = String(page);
  setUrl(params);
  loadVideo(input, page);
}

function routeFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const videoInput = params.get('url') || params.get('bvid');
  const query = params.get('q');
  if (videoInput) {
    elements.searchInput.value = '';
    const page = Number.parseInt(params.get('p') || '', 10);
    loadVideo(videoInput, Number.isFinite(page) ? page : null);
  } else if (query) {
    const sameList = state.listMode === 'search' && state.search.query === query && state.listLang === state.siteLang;
    showHomeView();
    elements.searchInput.value = query;
    if (!sameList) {
      state.search.query = query;
      runSearch();
    }
  } else {
    showHomeView();
    elements.searchInput.value = '';
    if (state.listMode !== 'feed' || state.listLang !== state.siteLang) loadFeed(state.feedKind);
  }
}

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------

function destroyDashPlayer() {
  frameTranslator.reset();
  if (state.dashPlayer) {
    try {
      state.dashPlayer.destroy();
    } catch {
      // ignore teardown errors
    }
    state.dashPlayer = null;
  }
  elements.videoPlayer.removeAttribute('src');
  elements.videoPlayer.load();
}

function startPlayback(startTimeSeconds = 0, autoPlay = true) {
  const data = state.data;
  if (!data) return;
  frameTranslator.reset();
  clearError();
  showOverlay(t('player.streamsOverlay'));

  if (data.deliveryMode === 'progressive') {
    destroyDashPlayer();
    const video = elements.videoPlayer;
    video.src = `/api/stream?session=${encodeURIComponent(data.sessionId)}&kind=d&idx=0`;
    video.currentTime = startTimeSeconds;
    video.playbackRate = state.playbackRate;
    video.oncanplay = () => hideOverlay();
    video.onerror = () => {
      hideOverlay();
      showError(t('player.streamLoadFailed'));
    };
    if (autoPlay) video.play().catch(() => hideOverlay());
    return;
  }

  const audioPart = state.selectedAudioIdx >= 0 ? `&a=${state.selectedAudioIdx}` : '&a=none';
  const mpdUrl = `/api/mpd?session=${encodeURIComponent(data.sessionId)}&v=${state.selectedVideoIdx}${audioPart}`;

  if (state.dashPlayer) {
    state.dashPlayer.attachSource(mpdUrl, startTimeSeconds);
    if (autoPlay) elements.videoPlayer.play().catch(() => {});
    return;
  }

  const { dashjs } = window;
  const player = dashjs.MediaPlayer().create();
  player.updateSettings({
    debug: { logLevel: dashjs.Debug.LOG_LEVEL_WARNING },
    streaming: { buffer: { fastSwitchEnabled: true } },
  });
  const events = dashjs.MediaPlayer.events;
  player.on(events.CAN_PLAY, () => {
    hideOverlay();
    elements.videoPlayer.playbackRate = state.playbackRate;
  });
  player.on(events.PLAYBACK_STARTED, hideOverlay);
  player.on(events.ADAPTATION_SET_REMOVED_NO_CAPABILITIES, () => {
    hideOverlay();
    showError(t('player.codecUnsupportedError'));
  });
  player.on(events.ERROR, (ev) => {
    hideOverlay();
    const { request, response } = ev?.error?.data || {};
    if (response && (request?.mediaType === 'audio' || request?.mediaType === 'video')) {
      const message = request.mediaType === 'audio' ? 'player.audioDownloadFailed' : 'player.videoDownloadFailed';
      const status = response.status >= 400 ? ` (HTTP ${response.status})` : '';
      showError(t(message) + status);
      return;
    }
    const detail = ev?.error?.message || ev?.error || t('player.playbackErrorDetail');
    showError(t('player.playbackError', { detail }));
  });
  player.initialize(elements.videoPlayer, mpdUrl, autoPlay, startTimeSeconds);
  state.dashPlayer = player;
}

function populateStreamSelectors(data) {
  const videoSelect = elements.videoTrackSelect;
  videoSelect.innerHTML = '';
  if (!data) {
    renderQualityMenu();
    return;
  }
  const unsupportedSuffix = t('common.unsupportedSuffix');
  for (const s of [...data.videoStreams].sort(compareVideoStreams)) {
    const opt = document.createElement('option');
    opt.value = String(s.index);
    const fpsPart = s.fps > 0 ? ` ${s.fps}fps` : '';
    const supportPart = isMimeSupported(s.mimeType, s.codec) ? '' : unsupportedSuffix;
    opt.textContent = `${s.resolution} · ${s.codecFamily.toUpperCase()}${fpsPart}${supportPart}`;
    opt.title = `${Math.round(s.bandwidth / 1000)} kbps · ${s.cdnHost || ''}`;
    videoSelect.appendChild(opt);
  }
  videoSelect.value = String(state.selectedVideoIdx);
  videoSelect.disabled = data.deliveryMode !== 'dash';

  const audioSelect = elements.audioTrackSelect;
  audioSelect.innerHTML = '';
  audioSelect.disabled = data.audioStreams.length === 0;
  audioSelect.classList.toggle('hidden', data.audioStreams.length === 0);
  for (const a of data.audioStreams) {
    const opt = document.createElement('option');
    opt.value = String(a.index);
    const supportPart = isMimeSupported(a.mimeType, a.codec) ? '' : unsupportedSuffix;
    opt.textContent = `${a.quality} · ${a.averageBitrate}kbps${supportPart}`;
    audioSelect.appendChild(opt);
  }
  if (data.audioStreams.length > 0) audioSelect.value = String(state.selectedAudioIdx);
  renderQualityMenu();
}

function switchStream(update) {
  const video = elements.videoPlayer;
  const currentTime = video.currentTime || 0;
  const wasPlaying = !video.paused;
  update();
  startPlayback(currentTime, wasPlaying);
}

// ---------------------------------------------------------------------------
// Video page: metadata, pages, related
// ---------------------------------------------------------------------------

function showSideTab(tab) {
  for (const btn of elements.sideTabButtons) {
    btn.classList.toggle('active', btn.dataset.sideTab === tab);
  }
  elements.pagesList.classList.toggle('hidden', tab !== 'pages');
  elements.relatedList.classList.toggle('hidden', tab !== 'related');
}

function renderPages(data) {
  const pages = data.pages || [];
  const multiPart = pages.length > 1;
  elements.sideTabs.classList.toggle('hidden', !multiPart);
  showSideTab(multiPart ? 'pages' : 'related');
  elements.pagesList.innerHTML = '';
  if (!multiPart) return;
  elements.pagesCount.textContent = String(pages.length);
  for (const p of pages) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `side-item page-row${p.page === data.pageNumber ? ' active' : ''}`;
    const label = document.createElement('span');
    label.className = 'page-row-title';
    label.textContent = `P${p.page} ${p.part}`;
    const dur = document.createElement('span');
    dur.className = 'page-row-dur';
    dur.textContent = formatDuration(p.duration);
    btn.append(label, dur);
    btn.addEventListener('click', () => {
      if (p.page !== data.pageNumber) openVideo(data.bvid, p.page);
    });
    elements.pagesList.appendChild(btn);
    if (p.page === data.pageNumber) requestAnimationFrame(() => btn.scrollIntoView({ block: 'nearest' }));
  }
}

function renderRelatedVideos(items) {
  elements.relatedList.innerHTML = '';
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-hint';
    empty.textContent = t('player.noRelated');
    elements.relatedList.appendChild(empty);
    return;
  }
  for (const item of items) {
    elements.relatedList.appendChild(createVideoCard(item, { compact: true }));
  }
}

function updateBvidLink(data) {
  if (elements.bvidText) {
    elements.bvidText.textContent = data.bvid || '';
  } else {
    elements.bvidLink.textContent = data.bvid || '';
  }
  elements.bvidLink.href = buildBilibiliVideoUrl(data.bvid, {
    aid: data.aid,
    page: data.pageNumber,
    siteLang: state.siteLang,
  });
  elements.bvidLink.title = getBilibiliUrlLabel(state.siteLang, t);
}

function renderMetadata(data) {
  updateBvidLink(data);
  elements.videoTitle.textContent = data.title;
  document.title = t('app.titlePlayer', { title: data.title });
  const partLabel = (text) => `P${data.pageNumber} · ${text}`;
  elements.partSubtitle.classList.toggle('hidden', !data.partTitle);
  if (data.partTitle) elements.partSubtitle.textContent = partLabel(data.partTitle);

  elements.uploaderAvatar.src = data.uploader.avatarUrl || '';
  elements.uploaderName.textContent = data.uploader.name;
  elements.publishDate.textContent = formatUnixTime(data.pubdate);

  const s = data.stats;
  elements.statsRow.innerHTML = '';
  for (const [label, value] of [
    [t('player.statViews'), s.view], [t('player.statDanmaku'), s.danmaku], [t('player.statLikes'), s.like],
    [t('player.statCoins'), s.coin], [t('player.statFavorites'), s.favorite], [t('player.statComments'), s.reply],
  ]) {
    const span = document.createElement('span');
    span.textContent = `${label} ${formatCount(value)}`;
    elements.statsRow.appendChild(span);
  }

  elements.videoDesc.textContent = data.description || t('player.noDesc');
}

function renderVideoTexts(data) {
  renderPages(data);
  renderRelatedVideos(data.relatedVideos || []);
  renderMetadata(data);
}

async function loadVideo(rawInput, page = null) {
  const input = String(rawInput || '').trim();
  if (!input) return;

  teardownPlayer();
  systemNotices.clear();
  elements.homeView.classList.add('hidden');
  elements.playerSection.classList.remove('hidden');
  elements.videoTitle.textContent = t('common.loading');
  elements.relatedList.innerHTML = '';
  elements.pagesList.innerHTML = '';
  elements.sideTabs.classList.add('hidden');
  showSideTab('related');
  window.scrollTo({ top: 0 });
  showOverlay(t('player.parsingOverlay'));

  try {
    const res = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: input,
        page: page ?? undefined,
        lang: state.siteLang,
      }),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || t('player.parseHttpError', { status: res.status }));

    const data = json.data;
    state.data = data;
    updateSessionStatus(data.mechanism?.visitorSession);
    state.selectedVideoIdx = pickDefaultVideoIndex(data.videoStreams);
    state.selectedAudioIdx = pickDefaultAudioIndex(data.audioStreams);

    populateStreamSelectors(data);
    renderVideoTexts(data);
    setUrl({ url: data.bvid, p: String(data.pageNumber) }, { replace: true });

    announceTranslatorProblems();
    loadVideoDanmaku(data.sessionId);
    subtitleUi.loadSubtitles(data.sessionId);
    commentsUi.loadComments(data.sessionId, { sort: state.commentSort, append: false });
    startPlayback(data.timestamp || 0, true);
  } catch (err) {
    hideOverlay();
    elements.videoTitle.textContent = '--';
    showError(err.message || t('player.parseFailed'));
  }
}

async function refreshLocalizedMetadata(sessionId) {
  try {
    const res = await fetch(
      `/api/localized-meta?session=${encodeURIComponent(sessionId)}&lang=${encodeURIComponent(state.siteLang)}`
    );
    const json = await res.json();
    if (!res.ok || !json.ok || state.data?.sessionId !== sessionId) return;
    Object.assign(state.data, {
      title: json.title,
      hasOfficialTitleTranslation: json.hasOfficialTitleTranslation,
      partTitle: json.partTitle,
      description: json.description,
      officialLang: json.officialLang,
      pages: json.pages,
      relatedVideos: json.relatedVideos,
    });
  } catch {
    // fall through: re-render current texts with local translation
  }
  if (state.data?.sessionId === sessionId) renderVideoTexts(state.data);
}

// ---------------------------------------------------------------------------
// Danmaku
// ---------------------------------------------------------------------------

function updateDanmakuControls(statusKey = '') {
  if (statusKey !== undefined) {
    lastDanmakuStatusKey = statusKey;
  }
  const activeKey = statusKey !== undefined ? statusKey : lastDanmakuStatusKey;
  const countPart = state.danmakuCount > 0 ? ` (${state.danmakuCount})` : '';
  elements.danmakuToggleBtn.textContent = activeKey
    ? t(activeKey)
    : t('danmaku.toggle', { state: state.danmakuEnabled ? t('common.on') : t('common.off'), countPart });
  elements.danmakuToggleBtn.classList.toggle('active', state.danmakuEnabled);
  elements.hudDanmakuBtn.classList.toggle('active', state.danmakuEnabled);
}

async function loadVideoDanmaku(sessionId) {
  const lang = state.siteLang;
  const isCurrent = () => state.data?.sessionId === sessionId && state.siteLang === lang;
  danmakuRenderer.setItems([]);
  state.danmakuCount = 0;
  updateDanmakuControls('danmaku.loading');
  try {
    const res = await fetch(
      `/api/danmaku?session=${encodeURIComponent(sessionId)}&lang=${encodeURIComponent(lang)}`
    );
    const json = await res.json();
    if (!isCurrent()) return;
    if (!res.ok || !json.ok) {
      updateDanmakuControls('danmaku.loadFailed');
      return;
    }
    state.danmakuCount = json.count || 0;
    danmakuRenderer.setItems(json.items || []);
    updateDanmakuControls('');
  } catch {
    if (!isCurrent()) return;
    updateDanmakuControls('danmaku.loadFailed');
  }
}

function toggleDanmaku() {
  state.danmakuEnabled = !state.danmakuEnabled;
  danmakuRenderer.setEnabled(state.danmakuEnabled);
  savePrefs();
  updateDanmakuControls();
}

// ---------------------------------------------------------------------------
// Preferences storage
// ---------------------------------------------------------------------------

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      enabled: state.danmakuEnabled,
      opacity: state.danmakuOpacity,
      density: state.danmakuDensity,
      siteLang: state.siteLang,
      frameTranslateEnabled: state.frameTranslateEnabled,
      subtitleEnabled: state.subtitleEnabled,
      subtitleTranslateEnabled: state.subtitleTranslateEnabled,
      subtitleBilingual: state.subtitleBilingual,
      subtitleSize: state.subtitleSize,
      searchOrder: state.search.order,
      searchDuration: state.search.duration,
    }));
  } catch {
    // ignore storage errors
  }
}

function loadPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    const bool = (key, target) => {
      if (typeof saved[key] === 'boolean') state[target] = saved[key];
    };
    bool('enabled', 'danmakuEnabled');
    bool('frameTranslateEnabled', 'frameTranslateEnabled');
    bool('subtitleEnabled', 'subtitleEnabled');
    bool('subtitleTranslateEnabled', 'subtitleTranslateEnabled');
    bool('subtitleBilingual', 'subtitleBilingual');
    if (saved.opacity) state.danmakuOpacity = String(saved.opacity);
    if (saved.density) state.danmakuDensity = String(saved.density);
    if (saved.subtitleSize) state.subtitleSize = String(saved.subtitleSize);
    const savedLang = saved.siteLang || saved.danmakuLang || saved.commentLang || saved.subtitleLang;
    if (savedLang) state.siteLang = String(savedLang);
    if (saved.searchOrder) state.search.order = String(saved.searchOrder);
    if (saved.searchDuration) state.search.duration = String(saved.searchDuration);
  } catch {
    // ignore corrupt prefs
  }
  danmakuRenderer.setEnabled(state.danmakuEnabled);
  danmakuRenderer.setOpacity(state.danmakuOpacity);
  danmakuRenderer.setDensity(state.danmakuDensity);
  danmakuRenderer.setTargetLang(state.siteLang);
  elements.danmakuOpacitySelect.value = state.danmakuOpacity;
  elements.danmakuDensitySelect.value = state.danmakuDensity;
  elements.subtitleSizeSelect.value = state.subtitleSize;
  state.subtitleSize = elements.subtitleSizeSelect.value || '1';
  applySubtitleSize();
  elements.searchOrderSelect.value = state.search.order;
  elements.searchDurationSelect.value = state.search.duration;
  // Fall back to defaults if a stored value is no longer a valid option.
  state.search.order = elements.searchOrderSelect.value || 'totalrank';
  state.search.duration = elements.searchDurationSelect.value || '0';
  renderLanguageSelect();
  syncFrameToggle();
  subtitleUi.syncPrefsUi();
  updateDanmakuControls();
}

// ---------------------------------------------------------------------------
// Sub-controllers
// ---------------------------------------------------------------------------

const commentsUi = createCommentsController({
  elements,
  state,
  formatCount,
  formatUnixTime,
  t,
});

const subtitleUi = createSubtitleController({
  elements,
  state,
  savePrefs,
  warmupTranslator,
  updateTranslatorTooltip: updateTranslatorStatus,
  openModelManager: (category) => modelsUi.openModal(category),
  notify: (notice) => systemNotices.show(notice),
  t,
});

const modelsUi = createModelsController({
  elements,
  t,
  onModelInstalled: (category) => {
    if (category === 'translate' || category === 'gpu') warmupTranslator();
    if (category === 'ocr' || category === 'translate') {
      coverTranslator.reset();
      frameTranslator.refresh();
    }
    subtitleUi.handleModelInstalled(category);
  },
  onModelsChanged: () => {
    fetch('/api/status')
      .then((res) => res.json())
      .then((json) => updateTranslatorStatus(json.translator))
      .catch(() => {});
  },
});
elements.translatorModelStatus.addEventListener('click', () => {
  if (lastTranslatorStatus?.state === 'not_installed') modelsUi.openModal('translate');
});

async function refreshActiveVideoOnAuthChange(nextAuth, prevAuth) {
  const activeData = state.data;
  if (!activeData?.sessionId) return;

  const highResChanged =
    Boolean(nextAuth?.canUseHighRes) !== Boolean(prevAuth?.canUseHighRes) ||
    (Boolean(nextAuth?.canUseHighRes) && nextAuth?.source !== prevAuth?.source);
  const subtitleAccessChanged =
    Boolean(nextAuth?.canUseSubtitles) !== Boolean(prevAuth?.canUseSubtitles) ||
    (Boolean(nextAuth?.canUseSubtitles) && nextAuth?.source !== prevAuth?.source);

  if (highResChanged) {
    const video = elements.videoPlayer;
    const resumeSec = Number(video?.currentTime) || 0;
    const wasPlaying = Boolean(video && !video.paused);
    const keepAsr = subtitleUi.isUsingAsr?.();
    const targetBvid = activeData.bvid;
    const targetPage = activeData.pageNumber || 1;
    try {
      const res = await fetch('/api/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targetBvid, page: targetPage, lang: state.siteLang }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok || state.data?.bvid !== targetBvid) return;
      const nextData = json.data;
      state.data = nextData;
      state.selectedVideoIdx = pickDefaultVideoIndex(nextData.videoStreams);
      state.selectedAudioIdx = pickDefaultAudioIndex(nextData.audioStreams);
      populateStreamSelectors(nextData);
      startPlayback(resumeSec, wasPlaying);
      if (!keepAsr) {
        subtitleUi.loadSubtitles(nextData.sessionId, { refresh: true });
      }
    } catch {
      // keep existing playback if re-extract fails
    }
    return;
  }

  if (subtitleAccessChanged && !subtitleUi.isUsingAsr?.()) {
    subtitleUi.loadSubtitles(activeData.sessionId, { refresh: true });
  }
}

const authUi = createAuthController({
  elements,
  state,
  t,
  onAuthChanged: (nextAuth, prevAuth) => {
    updateSessionStatus(lastVisitorSession);
    subtitleUi.setSiteLoginStatus(Boolean(nextAuth?.canUseSubtitles));
    refreshActiveVideoOnAuthChange(nextAuth, prevAuth);
  },
});

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

elements.brandHomeBtn.addEventListener('click', goHome);
for (const btn of elements.sideTabButtons) {
  btn.addEventListener('click', () => showSideTab(btn.dataset.sideTab));
}

// Turns what was typed into Chinese so a search matches Bilibili's Chinese titles; the user then presses Search.
elements.searchTranslateBtn.addEventListener('click', async () => {
  const text = elements.searchInput.value.trim();
  if (!text || isVideoInput(text)) {
    elements.searchInput.focus();
    return;
  }
  elements.searchTranslateBtn.disabled = true;
  elements.searchTranslateBtn.setAttribute('aria-busy', 'true');
  try {
    const [translated] = await translateTexts([text], 'zh', 'subtitle');
    const out = String(translated || '').trim();
    // Typing while it worked wins over the late result.
    if (out && elements.searchInput.value.trim() === text) elements.searchInput.value = out;
  } catch (err) {
    if (err?.code === 'MODEL_NOT_INSTALLED') {
      systemNotices.show({
        id: 'search-translate-model',
        level: 'warn',
        text: t('models.translateMissingPill'),
        onClick: () => modelsUi.openModal('translate'),
      });
    } else {
      systemNotices.show({
        id: 'search-translate-failed',
        level: 'warn',
        text: t('header.searchTranslateFailed', { error: err?.message || '' }),
      });
    }
  } finally {
    elements.searchTranslateBtn.disabled = false;
    elements.searchTranslateBtn.removeAttribute('aria-busy');
    elements.searchInput.focus();
  }
});

elements.searchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = elements.searchInput.value.trim();
  if (!text) return;
  elements.searchInput.blur();
  if (isVideoInput(text)) {
    elements.searchInput.value = '';
    openVideo(text);
  } else {
    startSearch(text);
  }
});

for (const tab of elements.feedTabs) {
  tab.addEventListener('click', () => loadFeed(tab.dataset.feedKind || 'recommended'));
}
elements.refreshFeedBtn.addEventListener('click', () => loadFeed(state.feedKind, { refresh: true }));
elements.clearSearchBtn.addEventListener('click', exitSearch);
elements.loadMoreBtn.addEventListener('click', () => runSearch({ append: true }));

for (const [select, key] of [
  [elements.searchOrderSelect, 'order'],
  [elements.searchDurationSelect, 'duration'],
]) {
  select.addEventListener('change', () => {
    state.search[key] = select.value;
    savePrefs();
    runSearch();
  });
}

elements.refreshSessionBtn.addEventListener('click', async () => {
  elements.refreshSessionBtn.disabled = true;
  try {
    const json = await (await fetch('/api/refresh-session', { method: 'POST' })).json();
    if (json.ok) updateSessionStatus(json.visitorSession);
    else elements.sessionText.textContent = t('auth.visitorRefreshFailed', { error: json.error || '' });
  } catch (err) {
    elements.sessionText.textContent = t('auth.visitorRefreshFailed', { error: err.message });
  } finally {
    elements.refreshSessionBtn.disabled = false;
  }
});

elements.videoTrackSelect.addEventListener('change', () => {
  const nextIdx = Number.parseInt(elements.videoTrackSelect.value, 10);
  if (!Number.isFinite(nextIdx) || nextIdx === state.selectedVideoIdx) return;
  switchStream(() => { state.selectedVideoIdx = nextIdx; });
  renderQualityMenu();
});

elements.audioTrackSelect.addEventListener('change', () => {
  const nextIdx = Number.parseInt(elements.audioTrackSelect.value, 10);
  if (!Number.isFinite(nextIdx) || nextIdx === state.selectedAudioIdx) return;
  switchStream(() => { state.selectedAudioIdx = nextIdx; });
});

elements.speedSelect.addEventListener('change', () => {
  const rate = Number.parseFloat(elements.speedSelect.value);
  if (!Number.isFinite(rate)) return;
  state.playbackRate = rate;
  elements.videoPlayer.playbackRate = rate;
});

elements.danmakuToggleBtn.addEventListener('click', toggleDanmaku);

elements.danmakuOpacitySelect.addEventListener('change', () => {
  state.danmakuOpacity = elements.danmakuOpacitySelect.value;
  danmakuRenderer.setOpacity(state.danmakuOpacity);
  savePrefs();
});

function applySubtitleSize() {
  elements.subtitleOverlay.style.setProperty('--sub-scale', state.subtitleSize);
  if (elements.subtitleSizeSelect) elements.subtitleSizeSelect.value = state.subtitleSize;
  for (const btn of elements.lmtSubtitleSizeButtons) {
    const active = btn.dataset.subSize === state.subtitleSize;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

elements.subtitleSizeSelect.addEventListener('change', () => {
  state.subtitleSize = elements.subtitleSizeSelect.value;
  applySubtitleSize();
  savePrefs();
});

for (const btn of elements.lmtSubtitleSizeButtons) {
  btn.addEventListener('click', () => {
    const size = btn.dataset.subSize;
    if (!size || size === state.subtitleSize) return;
    elements.subtitleSizeSelect.value = size;
    elements.subtitleSizeSelect.dispatchEvent(new Event('change'));
  });
}

elements.danmakuDensitySelect.addEventListener('change', () => {
  state.danmakuDensity = elements.danmakuDensitySelect.value;
  danmakuRenderer.setDensity(state.danmakuDensity);
  savePrefs();
});

elements.lmtTargetLangSelect?.addEventListener('change', () => {
  elements.siteLangSelect.value = elements.lmtTargetLangSelect.value;
  elements.siteLangSelect.dispatchEvent(new Event('change'));
});

function refreshSearchSummary() {
  if (!lastSearchSummaryState || !elements.searchSummary) return;
  const s = lastSearchSummaryState;
  if (s.kind === 'searching') {
    elements.searchSummary.textContent = t('home.searching', { query: s.query });
  } else if (s.kind === 'count') {
    elements.searchSummary.textContent = t('home.searchCount', { query: s.query, count: formatCount(s.numResults) });
  } else if (s.kind === 'empty') {
    elements.searchSummary.textContent = t('home.searchEmptySummary', { query: s.query });
  } else if (s.kind === 'queryOnly') {
    elements.searchSummary.textContent = `「${s.query}」`;
  }
}

function applyUiLanguage() {
  renderLanguageSelect();
  syncCoverSettingsHint();
  refreshSearchSummary();
  if (lastFeedErrorState?.key && !elements.feedError.classList.contains('hidden')) {
    showListError(t(lastFeedErrorState.key));
  }
  if (elements.loadMoreBtn && !elements.loadMoreBtn.disabled) {
    elements.loadMoreBtn.textContent = t('home.loadMore');
  }
  authUi.refreshI18n();
  modelsUi.refreshI18n();
  updateSessionStatus(lastVisitorSession);
  if (lastTranslatorStatus) updateTranslatorStatus(lastTranslatorStatus);
  populateStreamSelectors(state.data);
  refreshHudMenus();
  playerHud?.refresh();
  updateDanmakuControls(lastDanmakuStatusKey);
  subtitleUi.syncPrefsUi();
  commentsUi.refreshI18n();

  const onPlayer = state.data && !elements.playerSection.classList.contains('hidden');
  document.title = onPlayer
    ? t('app.titlePlayer', { title: elements.videoTitle.textContent || state.data.title })
    : t('app.titleHome');
  if (onPlayer) {
    updateBvidLink(state.data);
  }
}

elements.siteLangSelect.addEventListener('change', async () => {
  state.siteLang = elements.siteLangSelect.value;
  if (elements.lmtTargetLangSelect) elements.lmtTargetLangSelect.value = state.siteLang;
  syncSiteLangMenu();
  savePrefs();
  danmakuRenderer.setTargetLang(state.siteLang);
  coverTranslator.reset({ resetOcr: false });
  frameTranslator.refresh({ reuseOcr: true });
  await i18n.setLocale(state.siteLang);
  applyUiLanguage();
  subtitleUi.setTargetLang(state.siteLang);

  if (!elements.homeView.classList.contains('hidden')) {
    if (state.listMode === 'search') runSearch();
    else loadFeed(state.feedKind);
    return;
  }
  if (state.data?.sessionId) {
    const sid = state.data.sessionId;
    updateBvidLink(state.data);
    refreshLocalizedMetadata(sid);
    loadVideoDanmaku(sid);
    commentsUi.loadComments(sid, { sort: state.commentSort, append: false });
  }
});

window.addEventListener('popstate', routeFromUrl);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

popMenus.setup();
playerHud = createPlayerHud({
  elements,
  t,
  getDuration: () => state.data?.duration,
  menus: popMenus,
  onStageResize: () => {
    danmakuRenderer.stageWidth = elements.danmakuLayer.clientWidth || danmakuRenderer.stageWidth;
    danmakuRenderer.stageHeight = elements.danmakuLayer.clientHeight || danmakuRenderer.stageHeight;
  },
  showError,
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isHeaderPopMenuOpen()) {
    closeHeaderPopMenus();
    return;
  }
  if (e.key === 'Escape' && authUi.isModalOpen()) {
    authUi.closeModal();
    return;
  }
  if (e.key === 'Escape' && modelsUi.isModalOpen()) {
    modelsUi.closeModal();
    return;
  }
  if (elements.playerSection.classList.contains('hidden')) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  playerHud?.handleKeydown(e);
});
loadPrefs();
state.listLang = null;
state.listMode = 'none';

(async () => {
  await i18n.setLocale(state.siteLang);
  applyUiLanguage();
  fetchStatus();
  modelsUi.maybePromptInstall();
  routeFromUrl();
})();
