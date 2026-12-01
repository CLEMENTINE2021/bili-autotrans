/**
 * Optional GPU acceleration component (llama.cpp Vulkan build for node-llama-cpp).
 *
 * Packaged builds ship CPU-only to keep the installer small. This module downloads the matching
 * `@node-llama-cpp/<platform>-x64-vulkan` npm tarball on demand into the user data directory,
 * verifies it against the sha512 integrity recorded in package-lock.json, extracts it safely, and
 * registers a module-resolution fallback so node-llama-cpp can find the package there.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

import { APP_ROOT, DATA_DIR } from '../paths.js';
import { downloadFileWithProgress } from './translator.js';

export const GPU_COMPONENT_ID = 'llama-vulkan';
const SCOPE = '@node-llama-cpp';
const APPROX_UNPACKED_BYTES = 73 * 1024 * 1024;
const PENDING_REMOVE_MARKER = 'remove-pending';

export function gpuComponentDir(dataDir = DATA_DIR) {
  return path.join(dataDir, 'gpu');
}

/** Name of the Vulkan prebuilt package for this platform, or '' when none exists. */
export function vulkanPackageName(platform = process.platform, arch = process.arch) {
  if (arch !== 'x64') return '';
  if (platform === 'linux') return 'linux-x64-vulkan';
  if (platform === 'win32') return 'win-x64-vulkan';
  return '';
}

function readLockEntry(appRoot, packageName) {
  try {
    const lock = JSON.parse(fsSync.readFileSync(path.join(appRoot, 'package-lock.json'), 'utf8'));
    const entry = lock?.packages?.[`node_modules/${SCOPE}/${packageName}`];
    if (entry?.version && entry?.integrity) return entry;
  } catch {
    // lock file missing or unreadable
  }
  return null;
}

function readInstalledVersion(packageDir) {
  try {
    return JSON.parse(fsSync.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version || '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------------------------
// Module resolution fallback
// ---------------------------------------------------------------------------------------------

let resolverDir = '';
let hookRegistered = false;
const SPECIFIER_PATTERN = /^@node-llama-cpp\/[a-z0-9][a-z0-9-]*$/;

function resolveFromGpuDir(specifier) {
  const pkgDir = path.join(resolverDir, 'node_modules', ...specifier.split('/'));
  const pkg = JSON.parse(fsSync.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const entry = pkg.exports?.['.'];
  let rel = typeof entry === 'string' ? entry : entry?.import || entry?.node || entry?.default || pkg.main;
  if (typeof rel !== 'string') rel = 'index.js';
  const file = path.resolve(pkgDir, rel);
  if (!file.startsWith(path.resolve(pkgDir) + path.sep)) throw new Error('Invalid package entry');
  return { url: pathToFileURL(file).href, shortCircuit: true, format: pkg.type === 'module' ? 'module' : undefined };
}

/**
 * Lets `@node-llama-cpp/*` imports fall back to `<dataDir>/gpu/node_modules`. The fallback only runs when the
 * normal lookup fails, so packages that ship inside the app (development checkouts) are unaffected.
 * Returns false when this Node.js has no registerHooks().
 */
export function installGpuResolver(gpuDir) {
  resolverDir = gpuDir;
  applyPendingRemoval(gpuDir);
  if (hookRegistered) return true;
  if (typeof registerHooks !== 'function') return false;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (!resolverDir || !SPECIFIER_PATTERN.test(specifier)) throw err;
        try {
          return resolveFromGpuDir(specifier);
        } catch {
          throw err;
        }
      }
    },
  });
  hookRegistered = true;
  return true;
}

/** An uninstall that failed because files were locked (Windows) is finished on the next start. */
function applyPendingRemoval(gpuDir) {
  const marker = path.join(gpuDir, PENDING_REMOVE_MARKER);
  if (!fsSync.existsSync(marker)) return;
  try {
    fsSync.rmSync(path.join(gpuDir, 'node_modules'), { recursive: true, force: true });
    fsSync.rmSync(marker, { force: true });
  } catch {
    // still locked; try again next start
  }
}

// ---------------------------------------------------------------------------------------------
// Tarball handling
// ---------------------------------------------------------------------------------------------

/** FIFO of byte chunks; take(n) copies once instead of re-concatenating the whole buffer. */
export class ByteQueue {
  constructor() {
    this.chunks = [];
    this.length = 0;
  }

  push(chunk) {
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  take(n) {
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    while (filled < n) {
      const head = this.chunks[0];
      const need = n - filled;
      if (head.length <= need) {
        head.copy(out, filled);
        filled += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, filled, 0, need);
        this.chunks[0] = head.subarray(need);
        filled += need;
      }
    }
    this.length -= n;
    return out;
  }
}

export function headerString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? len : end).toString('utf8');
}

function parsePaxPath(data) {
  const text = data.toString('utf8');
  const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(text);
  return match ? match[1] : '';
}

function safeRelativePath(rawName) {
  const name = String(rawName).replace(/\/+$/, '');
  if (!name.startsWith('package/') && name !== 'package') {
    throw new Error(`Unexpected path in package archive: ${rawName}`);
  }
  const rel = path.posix.normalize(name.slice('package'.length).replace(/^\/+/, ''));
  if (rel === '.' || rel === '') return '';
  if (rel.startsWith('..') || path.posix.isAbsolute(rel) || rel.includes('\0') || rel.includes('\\')) {
    throw new Error(`Unsafe path in package archive: ${rawName}`);
  }
  return rel;
}

/**
 * Extracts an npm `.tgz` (files under `package/`) into destDir. Only regular files and directories
 * are accepted; links, device nodes and any path escaping destDir abort the extraction.
 */
export async function extractNpmTarball(tgzPath, destDir, { signal } = {}) {
  const root = path.resolve(destDir);
  await fs.mkdir(root, { recursive: true });
  const queue = new ByteQueue();
  let current = null;
  let nextName = '';

  async function handleEntry(entry, data) {
    if (entry.type === 'x') {
      nextName = parsePaxPath(data) || nextName;
      return;
    }
    if (entry.type === 'g') return;
    if (entry.type === 'L') {
      nextName = headerString(data, 0, data.length);
      return;
    }
    const rawName = nextName || entry.name;
    nextName = '';
    if (entry.type === '5') {
      const rel = safeRelativePath(rawName);
      if (rel) await fs.mkdir(path.join(root, rel), { recursive: true });
      return;
    }
    if (entry.type !== '0' && entry.type !== '\0') {
      throw new Error(`Unsupported entry type "${entry.type}" in package archive: ${rawName}`);
    }
    const rel = safeRelativePath(rawName);
    if (!rel) throw new Error(`Unexpected file entry: ${rawName}`);
    const target = path.resolve(root, rel);
    if (!target.startsWith(root + path.sep)) throw new Error(`Unsafe path in package archive: ${rawName}`);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data, { mode: entry.mode & 0o111 ? 0o755 : 0o644 });
  }

  const input = fsSync.createReadStream(tgzPath).pipe(zlib.createGunzip());
  for await (const chunk of input) {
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
        if (!Number.isFinite(size) || size < 0) throw new Error('Corrupt package archive');
        current = {
          name: prefix ? `${prefix}/${name}` : name,
          size,
          padded: Math.ceil(size / 512) * 512,
          type: String.fromCharCode(header[156] || 0x30),
          mode: Number.parseInt(headerString(header, 100, 8).trim() || '0', 8) || 0,
        };
      }
      if (queue.length < current.padded) break;
      const data = queue.take(current.padded).subarray(0, current.size);
      const entry = current;
      current = null;
      await handleEntry(entry, data);
    }
  }
}

async function sha512Base64(filePath) {
  const hash = crypto.createHash('sha512');
  await streamPipeline(fsSync.createReadStream(filePath), hash);
  return hash.digest('base64');
}

function tarballUrl({ packageName, version, resolved, registry }) {
  if (!registry) return resolved;
  const base = String(registry).replace(/\/+$/, '');
  return `${base}/${SCOPE}/${packageName}/-/${packageName}-${version}.tgz`;
}

// ---------------------------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------------------------

/**
 * @param {object} [options]
 * @param {() => Promise<void>} [options.reloadRuntime] Called after an install and before an uninstall so the
 *   translator drops its loaded model; the next load then picks up (or releases) the GPU backend.
 */
export function createGpuComponent({
  dataDir = DATA_DIR,
  appRoot = APP_ROOT,
  platform = process.platform,
  arch = process.arch,
  fetchFn = fetch,
  registry = process.env.BILI_AUTOTRANS_NPM_REGISTRY || '',
  reloadRuntime,
  registerResolver = true,
} = {}) {
  const packageName = vulkanPackageName(platform, arch);
  const lockEntry = packageName ? readLockEntry(appRoot, packageName) : null;
  const gpuDir = gpuComponentDir(dataDir);
  const installDir = path.join(gpuDir, 'node_modules', SCOPE, packageName || 'none');
  const bundledDir = path.join(appRoot, 'node_modules', SCOPE, packageName || 'none');
  const supported = Boolean(lockEntry);
  const resolverReady = supported && registerResolver ? installGpuResolver(gpuDir) : false;

  const downloadState = { active: false, file: null, receivedBytes: 0, totalBytes: 0, percent: 0 };
  let installPromise = null;
  let installAbort = null;
  let installError = null;

  function resetDownloadState() {
    Object.assign(downloadState, { active: false, file: null, receivedBytes: 0, totalBytes: 0, percent: 0 });
  }

  function isBundled() {
    return supported && readInstalledVersion(bundledDir) === lockEntry.version;
  }

  function isInstalled() {
    return supported && readInstalledVersion(installDir) === lockEntry.version;
  }

  function getModelInfo() {
    if (!supported) return null;
    const bundled = isBundled();
    const installed = bundled || isInstalled();
    return {
      id: GPU_COMPONENT_ID,
      category: 'gpu',
      name: 'Vulkan (NVIDIA / AMD / Intel)',
      managed: !bundled && (resolverReady || !registerResolver),
      external: bundled,
      installed,
      state: installPromise ? 'downloading' : installed ? 'installed' : 'not_installed',
      sizeBytes: APPROX_UNPACKED_BYTES,
      download: installPromise ? { ...downloadState } : null,
      error: installError,
    };
  }

  async function install() {
    const info = getModelInfo();
    if (!info) throw new Error('当前平台没有可用的 GPU 加速组件');
    if (!info.managed) throw new Error('当前环境已自带 GPU 组件，或此 Node.js 版本不支持按需加载');
    if (info.installed) return info;
    if (installPromise) return installPromise;

    installAbort = new AbortController();
    const { signal } = installAbort;
    installError = null;
    downloadState.active = true;
    const tgzName = `${packageName}-${lockEntry.version}.tgz`;
    const workDir = path.join(gpuDir, `work-${crypto.randomBytes(4).toString('hex')}`);
    const tgzPath = path.join(workDir, tgzName);

    installPromise = (async () => {
      await fs.mkdir(workDir, { recursive: true });
      await downloadFileWithProgress({
        url: tarballUrl({ packageName, version: lockEntry.version, resolved: lockEntry.resolved, registry }),
        destPath: tgzPath,
        fetchFn,
        signal,
        onProgress: ({ receivedBytes, totalBytes, percent }) => {
          Object.assign(downloadState, { active: true, file: tgzName, receivedBytes, totalBytes, percent });
        },
      });
      const expected = String(lockEntry.integrity);
      if (!expected.startsWith('sha512-') || (await sha512Base64(tgzPath)) !== expected.slice('sha512-'.length)) {
        throw new Error('GPU 组件校验失败（sha512 与 package-lock.json 不一致），已丢弃下载内容');
      }
      const staged = path.join(workDir, 'extracted');
      await extractNpmTarball(tgzPath, staged, { signal });
      if (readInstalledVersion(staged) !== lockEntry.version) {
        throw new Error('GPU 组件内容与预期版本不符');
      }
      await fs.rm(installDir, { recursive: true, force: true });
      await fs.mkdir(path.dirname(installDir), { recursive: true });
      await fs.rename(staged, installDir);
      await fs.rm(path.join(gpuDir, PENDING_REMOVE_MARKER), { force: true });
      await reloadRuntime?.();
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
    const info = getModelInfo();
    if (!info?.managed) throw new Error('此 GPU 组件由应用自带，无法在这里卸载');
    if (installPromise) {
      cancelInstall();
      await installPromise.catch(() => {});
    }
    // Release the loaded backend first: Windows refuses to delete a DLL that is still mapped.
    await reloadRuntime?.();
    installError = null;
    try {
      await fs.rm(installDir, { recursive: true, force: true });
    } catch (err) {
      await fs.writeFile(path.join(gpuDir, PENDING_REMOVE_MARKER), '1').catch(() => {});
      throw new Error(`文件正被占用，重启应用后会自动完成卸载（${err?.code || err?.message}）`);
    }
  }

  return {
    getModelInfo,
    installModel: install,
    cancelInstall,
    uninstallModel: uninstall,
  };
}
