/**
 * localStorage keys used by the app. All keys share the `biliAutoTrans.` prefix; older releases used
 * other names, which `migrateStorageKeys` moves over once so saved settings survive the rename.
 */
export const STORAGE_KEYS = {
  prefs: 'biliAutoTrans.prefs',
  loginPromptDismissed: 'biliAutoTrans.loginPromptDismissed',
  coverTranslate: 'biliAutoTrans.coverTranslate',
  feedTabs: 'biliAutoTrans.feedTabs',
};

const LEGACY_KEYS = {
  pipepipe_bili_danmaku_v1: STORAGE_KEYS.prefs,
  'biliweb.loginPromptDismissed': STORAGE_KEYS.loginPromptDismissed,
};

export function migrateStorageKeys(storage = globalThis.localStorage) {
  try {
    for (const [oldKey, newKey] of Object.entries(LEGACY_KEYS)) {
      const value = storage.getItem(oldKey);
      if (value === null) continue;
      if (storage.getItem(newKey) === null) storage.setItem(newKey, value);
      storage.removeItem(oldKey);
    }
  } catch {
    // storage unavailable (private mode, quota): nothing to migrate
  }
}
