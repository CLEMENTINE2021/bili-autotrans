import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const APP_DIR_NAME = 'BiliAutoTrans';
// v0.1.0 was published as "PipePipeBiliWeb" and kept its data under this directory name.
export const LEGACY_APP_DIR_NAME = 'PipePipeBiliWeb';

/** Per-user directory that holds application data folders on this platform. */
export function dataParentDir() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    return process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support');
  }
  return process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
}

export function defaultDataDir(parent = dataParentDir()) {
  return path.join(parent, APP_DIR_NAME);
}

/**
 * Moves data left by v0.1.0 (models, caches, saved login) into the new directory so an upgrade
 * keeps the multi-GB model downloads. Same-parent rename: instant, no copying. Only runs when the
 * old directory exists and the new one does not, so it never overwrites anything.
 * Returns true when data was moved.
 */
export function migrateLegacyDataDir({ parent = dataParentDir(), log = console.log } = {}) {
  const legacy = path.join(parent, LEGACY_APP_DIR_NAME);
  const current = path.join(parent, APP_DIR_NAME);
  try {
    if (!fs.existsSync(legacy) || fs.existsSync(current)) return false;
    fs.renameSync(legacy, current);
    log(`Moved your data from ${legacy} to ${current}`);
    return true;
  } catch (err) {
    log(`Could not move old data from ${legacy}: ${err?.message || err}. It was left in place.`);
    return false;
  }
}
