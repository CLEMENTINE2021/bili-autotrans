import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Read-only application root (source tree, or the unpacked app directory when packaged). */
export const APP_ROOT = path.resolve(__dirname, '..');

/**
 * Writable data root: downloaded models, translation/ASR caches and the saved login.
 *
 * Running from source keeps the historical `<project>/.cache` location. Packaged builds set
 * BILI_AUTOTRANS_DATA_DIR to a per-user directory, because the install directory is usually read-only.
 * The variable is read once when this module is first imported, so it must be set before that.
 */
export const DATA_DIR = process.env.BILI_AUTOTRANS_DATA_DIR
  ? path.resolve(process.env.BILI_AUTOTRANS_DATA_DIR)
  : path.join(APP_ROOT, '.cache');
