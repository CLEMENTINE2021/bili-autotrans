import { DEFAULT_TARGET_LANG, resolveTargetLanguage, TARGET_LANGUAGES } from './langDetect.js?v=4';
import zhMessages from './locales/zh.js?v=2';

export const SOURCE_LOCALE = 'zh';
export const FALLBACK_LOCALE = 'en';

const LOCALE_MODULE_VERSION = '2';
const SUPPORTED_CODES = new Set(TARGET_LANGUAGES.map((item) => item.code));

export function interpolate(template, vars = null) {
  const str = String(template ?? '');
  if (!vars || typeof vars !== 'object') return str;
  return str.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key) => (
    Object.hasOwn(vars, key) && vars[key] !== undefined && vars[key] !== null
      ? String(vars[key])
      : match
  ));
}

export function normalizeLocaleCode(code) {
  const raw = String(code || '').trim().toLowerCase();
  if (SUPPORTED_CODES.has(raw)) return raw;
  return resolveTargetLanguage(raw || DEFAULT_TARGET_LANG).code;
}

export function createI18n({
  initialLocale = SOURCE_LOCALE,
  loadLocaleModule = null,
  onChange = null,
} = {}) {
  const cache = new Map([[SOURCE_LOCALE, zhMessages]]);
  const pending = new Map();
  let currentLocale = normalizeLocaleCode(initialLocale);
  let loadGeneration = 0;

  const defaultLoader = async (code) => {
    const mod = await import(`./locales/${encodeURIComponent(code)}.js?v=${LOCALE_MODULE_VERSION}`);
    return mod?.default || mod;
  };
  const loader = typeof loadLocaleModule === 'function' ? loadLocaleModule : defaultLoader;

  async function ensureLocaleLoaded(code) {
    const normalized = normalizeLocaleCode(code);
    if (cache.has(normalized)) return cache.get(normalized);
    if (pending.has(normalized)) return pending.get(normalized);

    const promise = (async () => {
      try {
        const dict = await loader(normalized);
        if (dict && typeof dict === 'object') {
          cache.set(normalized, dict);
          return dict;
        }
      } catch {
        // Fallback chain handles missing or failed locale loads gracefully.
      } finally {
        pending.delete(normalized);
      }
      return null;
    })();
    pending.set(normalized, promise);
    return promise;
  }

  function resolveRaw(key) {
    const active = cache.get(currentLocale);
    if (active && Object.hasOwn(active, key) && typeof active[key] === 'string') {
      return active[key];
    }
    const en = cache.get(FALLBACK_LOCALE);
    if (en && Object.hasOwn(en, key) && typeof en[key] === 'string') {
      return en[key];
    }
    if (Object.hasOwn(zhMessages, key) && typeof zhMessages[key] === 'string') {
      return zhMessages[key];
    }
    return key;
  }

  function t(key, vars = null) {
    return interpolate(resolveRaw(key), vars);
  }

  function getLocaleMeta(code = currentLocale) {
    return resolveTargetLanguage(code);
  }

  function applyDocumentAttributes(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc?.documentElement) return;
    const meta = getLocaleMeta(currentLocale);
    doc.documentElement.lang = meta.htmlLang || meta.code || 'en';
    doc.documentElement.dir = meta.rtl ? 'rtl' : 'ltr';
  }

  function applyDom(root = typeof document !== 'undefined' ? document : null) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    for (const el of root.querySelectorAll('[data-i18n]')) {
      el.textContent = t(el.dataset.i18n);
    }
    for (const el of root.querySelectorAll('[data-i18n-label]')) {
      const target = el.querySelector('.bp-toggle-label');
      if (target) target.textContent = t(el.dataset.i18nLabel);
    }
    for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
      el.placeholder = t(el.dataset.i18nPlaceholder);
    }
    for (const el of root.querySelectorAll('[data-i18n-title]')) {
      el.title = t(el.dataset.i18nTitle);
    }
    for (const el of root.querySelectorAll('[data-i18n-aria-label]')) {
      el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel));
    }
  }

  async function setLocale(code, { root = typeof document !== 'undefined' ? document : null } = {}) {
    const next = normalizeLocaleCode(code);
    const gen = ++loadGeneration;
    currentLocale = next;

    await Promise.all([
      ensureLocaleLoaded(next),
      next !== SOURCE_LOCALE && next !== FALLBACK_LOCALE ? ensureLocaleLoaded(FALLBACK_LOCALE) : null,
    ]);
    if (gen !== loadGeneration) return currentLocale;

    applyDocumentAttributes(root?.ownerDocument || root);
    applyDom(root);
    onChange?.(currentLocale, getLocaleMeta(currentLocale));
    return currentLocale;
  }

  function registerLocale(code, dict) {
    if (dict && typeof dict === 'object') {
      cache.set(normalizeLocaleCode(code), dict);
    }
  }

  function getLocale() {
    return currentLocale;
  }

  return {
    t,
    setLocale,
    getLocale,
    getLocaleMeta,
    registerLocale,
    applyDocumentAttributes,
    applyDom,
  };
}

export function defaultTranslate(key, vars = null) {
  const raw = typeof zhMessages[key] === 'string' ? zhMessages[key] : key;
  return interpolate(raw, vars);
}

export function formatLanguageOptionLabel(item, t = defaultTranslate) {
  if (!item) return '';
  const nativeName = item.nativeName || item.label || item.code;
  const localized = t(`lang.${item.code}`);
  if (!localized || localized === `lang.${item.code}` || localized === nativeName) {
    return nativeName;
  }
  return `${nativeName} · ${localized}`;
}

export function formatCompactCount(n, localeCode = SOURCE_LOCALE) {
  const num = Number(n) || 0;
  const meta = resolveTargetLanguage(localeCode);
  const intlLocale = meta.intlLocale || 'en';
  try {
    return new Intl.NumberFormat(intlLocale, {
      notation: 'compact',
      maximumFractionDigits: 1,
    }).format(num);
  } catch {
    if (num >= 100_000_000) return `${(num / 100_000_000).toFixed(1)}亿`;
    if (num >= 10000) return `${(num / 10000).toFixed(1)}万`;
    return String(num);
  }
}

export function formatLocalizedDateTime(sec, localeCode = SOURCE_LOCALE) {
  if (!sec) return '';
  const meta = resolveTargetLanguage(localeCode);
  const intlLocale = meta.intlLocale || 'en';
  try {
    return new Date(sec * 1000).toLocaleString(intlLocale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(sec * 1000).toLocaleString();
  }
}

export function formatLocalizedDate(sec, localeCode = SOURCE_LOCALE) {
  if (!sec) return '';
  const meta = resolveTargetLanguage(localeCode);
  const intlLocale = meta.intlLocale || 'en';
  try {
    return new Date(sec * 1000).toLocaleDateString(intlLocale);
  } catch {
    return new Date(sec * 1000).toLocaleDateString();
  }
}
