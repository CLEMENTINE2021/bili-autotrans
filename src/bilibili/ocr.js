/**
 * Cover-text OCR model (PaddleOCR PP-OCRv5 mobile, ONNX): downloaded on demand into the user data directory
 * and served to the page, where a worker runs it. Nothing is downloaded implicitly.
 *
 * The two official model archives are fetched from the PaddleOCR model host, checked against pinned SHA-256
 * values, and only `inference.onnx` (and the recognizer's character list) are kept.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline as streamPipeline } from 'node:stream/promises';

import { DATA_DIR } from '../paths.js';
import { ByteQueue, headerString } from './gpu.js';
import { ModelNotInstalledError } from './models.js';
import { downloadFileWithProgress } from './translator.js';

export const OCR_MODEL_ID = 'ppocr-v5-mobile';
export const OCR_FILE_NAMES = ['det.onnx', 'rec.onnx', 'dict.txt'];
const DEFAULT_BASE_URL = 'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0';

const PARTS = [
  {
    key: 'det',
    archive: 'PP-OCRv5_mobile_det_onnx_infer.tar',
    sha256: '781056046c9ed77a15c94681605db6a0f62317c2e9cce6931c71da2478d4bc30',
    bytes: 4843520,
  },
  {
    key: 'rec',
    archive: 'PP-OCRv5_mobile_rec_onnx_infer.tar',
    sha256: 'f7e792bc836f36e7ef895ad47c426d75b0b75b1650caa6d63fe9418441ffba8c',
    bytes: 16701440,
  },
];
const TOTAL_BYTES = PARTS.reduce((sum, p) => sum + p.bytes, 0);

export function ocrComponentDir(dataDir = DATA_DIR) {
  return path.join(dataDir, 'ocr', 'ppocr-v5-mobile');
}

/** Reads the `character_dict` list of a PaddleOCR `inference.yml` (a block list of YAML scalars). */
export function parseCharacterDict(yamlText) {
  const lines = String(yamlText).split('\n');
  const start = lines.findIndex((l) => /^\s*character_dict:\s*$/.test(l));
  if (start === -1) throw new Error('inference.yml has no character_dict');
  const indent = /^(\s*)/.exec(lines[start])[1].length;
  const itemPrefix = `${' '.repeat(indent)}- `;
  const chars = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const raw = lines[i].replace(/\r$/, '');
    if (!raw.startsWith(itemPrefix)) {
      if (raw.trim() === '' && i === lines.length - 1) break;
      break;
    }
    chars.push(parseYamlScalar(raw.slice(itemPrefix.length)));
  }
  if (chars.length === 0) throw new Error('character_dict is empty');
  return chars;
}

function parseYamlScalar(value) {
  if (value.startsWith("'")) {
    const end = value.lastIndexOf("'");
    return value.slice(1, end).replace(/''/g, "'");
  }
  if (value.startsWith('"')) {
    const end = value.lastIndexOf('"');
    return JSON.parse(`"${value.slice(1, end).replace(/\\x([0-9a-fA-F]{2})/g, '\\u00$1').replace(/\\U([0-9a-fA-F]{8})/g, (_m, h) => String.fromCodePoint(Number.parseInt(h, 16)))}"`);
  }
  // Plain scalar: only ASCII blanks are insignificant (U+3000 is a real, listed character).
  return value.replace(/[ \t]+$/, '');
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await streamPipeline(fsSync.createReadStream(filePath), hash);
  return hash.digest('hex');
}

/** Calls onFile(name, data) for each regular file of an uncompressed tar archive. */
async function readTar(tarPath, onFile, { signal } = {}) {
  const queue = new ByteQueue();
  let current = null;
  let longName = '';
  for await (const chunk of fsSync.createReadStream(tarPath)) {
    if (signal?.aborted) throw new DOMException('Install cancelled', 'AbortError');
    queue.push(chunk);
    for (;;) {
      if (!current) {
        if (queue.length < 512) break;
        const header = queue.take(512);
        if (header.every((b) => b === 0)) continue;
        const prefix = headerString(header, 345, 155);
        const name = headerString(header, 0, 100);
        const size = Number.parseInt(headerString(header, 124, 12).trim() || '0', 8);
        if (!Number.isFinite(size) || size < 0) throw new Error('Corrupt model archive');
        current = {
          name: prefix ? `${prefix}/${name}` : name,
          size,
          padded: Math.ceil(size / 512) * 512,
          type: String.fromCharCode(header[156] || 0x30),
        };
      }
      if (queue.length < current.padded) break;
      const data = queue.take(current.padded).subarray(0, current.size);
      const entry = current;
      current = null;
      if (entry.type === 'L') {
        longName = headerString(data, 0, data.length);
      } else if (entry.type === '0' || entry.type === '\0') {
        const name = longName || entry.name;
        longName = '';
        await onFile(name, data);
      } else {
        longName = '';
      }
    }
  }
}

/**
 * @param {object} [options]
 * @param {string} [options.baseUrl] Where the two archives live (mirror override: BILI_AUTOTRANS_OCR_BASE_URL).
 */
export function createOcrComponent({
  dataDir = DATA_DIR,
  fetchFn = fetch,
  baseUrl = process.env.BILI_AUTOTRANS_OCR_BASE_URL || DEFAULT_BASE_URL,
  parts = PARTS,
} = {}) {
  const root = ocrComponentDir(dataDir);
  const totalBytes = parts.reduce((sum, p) => sum + p.bytes, 0) || TOTAL_BYTES;
  const downloadState = { active: false, file: null, receivedBytes: 0, totalBytes: 0, percent: 0 };
  let installPromise = null;
  let installAbort = null;
  let installError = null;

  function resetDownloadState() {
    Object.assign(downloadState, { active: false, file: null, receivedBytes: 0, totalBytes: 0, percent: 0 });
  }

  function isInstalled() {
    return OCR_FILE_NAMES.every((name) => {
      try {
        return fsSync.statSync(path.join(root, name)).size > 0;
      } catch {
        return false;
      }
    });
  }

  function getModelInfo() {
    const installed = isInstalled();
    return {
      id: OCR_MODEL_ID,
      category: 'ocr',
      name: 'PaddleOCR PP-OCRv5 mobile',
      managed: true,
      installed,
      state: installPromise ? 'downloading' : installed ? 'installed' : 'not_installed',
      sizeBytes: totalBytes,
      download: installPromise ? { ...downloadState } : null,
      error: installError,
    };
  }

  /** Absolute path of a model file for the page to fetch; throws ModelNotInstalledError when missing. */
  function fileFor(name) {
    if (!OCR_FILE_NAMES.includes(name)) {
      const err = new Error('未知的文件');
      err.statusCode = 404;
      throw err;
    }
    if (!isInstalled()) {
      throw new ModelNotInstalledError('ocr', '封面文字识别模型尚未下载');
    }
    return path.join(root, name);
  }

  async function install() {
    const info = getModelInfo();
    if (info.installed) return info;
    if (installPromise) return installPromise;

    installAbort = new AbortController();
    const { signal } = installAbort;
    installError = null;
    downloadState.active = true;
    downloadState.totalBytes = totalBytes;
    const workDir = path.join(path.dirname(root), `work-${crypto.randomBytes(4).toString('hex')}`);

    installPromise = (async () => {
      await fs.mkdir(workDir, { recursive: true });
      const staged = path.join(workDir, 'staged');
      await fs.mkdir(staged, { recursive: true });
      let doneBytes = 0;
      for (const part of parts) {
        const archivePath = path.join(workDir, part.archive);
        await downloadFileWithProgress({
          url: `${String(baseUrl).replace(/\/+$/, '')}/${part.archive}`,
          destPath: archivePath,
          fetchFn,
          signal,
          onProgress: ({ receivedBytes }) => {
            const received = doneBytes + receivedBytes;
            Object.assign(downloadState, {
              active: true,
              file: part.archive,
              receivedBytes: received,
              totalBytes,
              percent: Math.min(99, Math.floor((received / totalBytes) * 100)),
            });
          },
        });
        if ((await sha256File(archivePath)) !== part.sha256) {
          throw new Error('OCR 模型校验失败（SHA-256 不一致），已丢弃下载内容');
        }
        doneBytes += part.bytes;

        let sawModel = false;
        await readTar(
          archivePath,
          async (name, data) => {
            const base = path.posix.basename(name);
            if (name.includes('/.cache/')) return;
            if (base === 'inference.onnx') {
              await fs.writeFile(path.join(staged, `${part.key}.onnx`), data);
              sawModel = true;
            } else if (base === 'inference.yml' && part.key === 'rec') {
              const dict = parseCharacterDict(data.toString('utf8'));
              await fs.writeFile(path.join(staged, 'dict.txt'), `${dict.join('\n')}\n`);
            }
          },
          { signal }
        );
        if (!sawModel) throw new Error('OCR 模型压缩包里没有 inference.onnx');
        await fs.rm(archivePath, { force: true });
      }
      if (!OCR_FILE_NAMES.every((n) => fsSync.existsSync(path.join(staged, n)))) {
        throw new Error('OCR 模型文件不完整');
      }
      await fs.rm(root, { recursive: true, force: true });
      await fs.mkdir(path.dirname(root), { recursive: true });
      await fs.rename(staged, root);
      return getModelInfo();
    })()
      .catch((err) => {
        const aborted = signal.aborted || err?.name === 'AbortError';
        installError = aborted ? null : err?.message || String(err);
        throw err;
      })
      .finally(async () => {
        resetDownloadState();
        installPromise = null;
        installAbort = null;
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      });
    return installPromise;
  }

  function cancelInstall() {
    installAbort?.abort();
  }

  async function uninstall() {
    if (installPromise) {
      cancelInstall();
      await installPromise.catch(() => {});
    }
    installError = null;
    await fs.rm(root, { recursive: true, force: true });
  }

  return {
    getModelInfo,
    installModel: install,
    cancelInstall,
    uninstallModel: uninstall,
    fileFor,
    isInstalled,
  };
}
