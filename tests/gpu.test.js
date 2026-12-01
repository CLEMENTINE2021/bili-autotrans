import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { createGpuComponent, extractNpmTarball, vulkanPackageName } from '../src/bilibili/gpu.js';
import { createModelManager } from '../src/bilibili/models.js';

function tarHeader({ name, size = 0, type = '0', mode = 0o644 }) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write(mode.toString(8).padStart(7, '0'), 100, 8);
  h.write(size.toString(8).padStart(11, '0'), 124, 12);
  h.write(type, 156, 1);
  h.write('ustar', 257, 6);
  return h;
}

function buildTgz(entries) {
  const parts = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    parts.push(tarHeader({ ...e, size: data.length }));
    if (data.length) parts.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

const PKG = 'linux-x64-vulkan';
const VERSION = '9.9.9';
const goodEntries = [
  { name: 'package/package.json', data: JSON.stringify({ name: `@node-llama-cpp/${PKG}`, version: VERSION, type: 'module' }) },
  { name: 'package/dist/', type: '5', mode: 0o755 },
  { name: 'package/dist/index.js', data: 'export const ok = true;' },
  { name: 'package/bins/linux-x64-vulkan/llama-addon.node', data: 'binary', mode: 0o755 },
];

async function makeEnv(tgz, { integrity } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gpu-test-'));
  const appRoot = path.join(root, 'app');
  const dataDir = path.join(root, 'data');
  await fs.mkdir(appRoot, { recursive: true });
  const sri = integrity ?? `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`;
  await fs.writeFile(
    path.join(appRoot, 'package-lock.json'),
    JSON.stringify({
      packages: {
        [`node_modules/@node-llama-cpp/${PKG}`]: {
          version: VERSION,
          resolved: `https://registry.example/@node-llama-cpp/${PKG}/-/${PKG}-${VERSION}.tgz`,
          integrity: sri,
        },
      },
    })
  );
  const requested = [];
  const fetchFn = async (url) => {
    requested.push(String(url));
    return new Response(tgz, { status: 200, headers: { 'content-length': String(tgz.length) } });
  };
  return { root, appRoot, dataDir, fetchFn, requested };
}

test('vulkanPackageName only maps platforms that ship a Vulkan build', () => {
  assert.equal(vulkanPackageName('linux', 'x64'), 'linux-x64-vulkan');
  assert.equal(vulkanPackageName('win32', 'x64'), 'win-x64-vulkan');
  assert.equal(vulkanPackageName('darwin', 'arm64'), '');
  assert.equal(vulkanPackageName('linux', 'arm64'), '');
});

test('extractNpmTarball rejects path traversal, links and foreign prefixes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gpu-extract-'));
  const bad = [
    [{ name: 'package/../evil.txt', data: 'x' }],
    [{ name: 'other/file.txt', data: 'x' }],
    [{ name: 'package/link', type: '2' }],
  ];
  for (const [i, entries] of bad.entries()) {
    const tgz = path.join(dir, `bad${i}.tgz`);
    await fs.writeFile(tgz, buildTgz(entries));
    await assert.rejects(extractNpmTarball(tgz, path.join(dir, `out${i}`)));
  }
  await assert.rejects(fs.stat(path.join(dir, 'evil.txt')));
});

test('GPU component downloads, verifies, installs and uninstalls the Vulkan package', async () => {
  const env = await makeEnv(buildTgz(goodEntries));
  let reloads = 0;
  const gpu = createGpuComponent({
    dataDir: env.dataDir,
    appRoot: env.appRoot,
    platform: 'linux',
    arch: 'x64',
    fetchFn: env.fetchFn,
    registry: '',
    registerResolver: false,
    reloadRuntime: async () => {
      reloads += 1;
    },
  });

  const before = gpu.getModelInfo();
  assert.equal(before.installed, false);
  assert.equal(before.state, 'not_installed');
  assert.equal(before.category, 'gpu');

  const info = await gpu.installModel();
  assert.equal(info.installed, true);
  assert.equal(reloads, 1);
  assert.equal(env.requested[0], `https://registry.example/@node-llama-cpp/${PKG}/-/${PKG}-${VERSION}.tgz`);
  const installed = path.join(env.dataDir, 'gpu', 'node_modules', '@node-llama-cpp', PKG);
  assert.equal(await fs.readFile(path.join(installed, 'dist', 'index.js'), 'utf8'), 'export const ok = true;');
  assert.ok((await fs.stat(path.join(installed, 'bins', PKG, 'llama-addon.node'))).mode & 0o111);
  assert.deepEqual(
    (await fs.readdir(path.join(env.dataDir, 'gpu'))).filter((n) => n.startsWith('work-')),
    []
  );

  await gpu.uninstallModel();
  assert.equal(gpu.getModelInfo().installed, false);
  assert.equal(reloads, 2);
});

test('GPU component honours the mirror registry and rejects a tarball with a wrong checksum', async () => {
  const tgz = buildTgz(goodEntries);
  const env = await makeEnv(tgz, { integrity: `sha512-${Buffer.alloc(64).toString('base64')}` });
  const gpu = createGpuComponent({
    dataDir: env.dataDir,
    appRoot: env.appRoot,
    platform: 'linux',
    arch: 'x64',
    fetchFn: env.fetchFn,
    registry: 'https://mirror.example/npm/',
    registerResolver: false,
  });
  await assert.rejects(gpu.installModel(), /校验失败/);
  assert.equal(env.requested[0], `https://mirror.example/npm/@node-llama-cpp/${PKG}/-/${PKG}-${VERSION}.tgz`);
  const info = gpu.getModelInfo();
  assert.equal(info.installed, false);
  assert.match(info.error, /校验失败/);
  await assert.rejects(fs.stat(path.join(env.dataDir, 'gpu', 'node_modules')));
});

test('GPU category is left out where no Vulkan build exists and routed through the model manager otherwise', async () => {
  const stub = (id) => ({ getModelInfo: () => ({ id }), installModel: async () => {}, uninstallModel: async () => {}, cancelInstall() {} });
  const none = createGpuComponent({ platform: 'darwin', arch: 'arm64', registerResolver: false });
  assert.equal(none.getModelInfo(), null);
  const withoutGpu = createModelManager({ asrService: stub('a'), translator: stub('t'), gpuComponent: none });
  assert.deepEqual(withoutGpu.listCategories().map((c) => c.id), ['asr', 'translate']);

  const env = await makeEnv(buildTgz(goodEntries));
  const gpu = createGpuComponent({
    dataDir: env.dataDir,
    appRoot: env.appRoot,
    platform: 'linux',
    arch: 'x64',
    fetchFn: env.fetchFn,
    registerResolver: false,
  });
  const manager = createModelManager({ asrService: stub('a'), translator: stub('t'), gpuComponent: gpu });
  assert.deepEqual(manager.listCategories().map((c) => c.id), ['asr', 'translate', 'gpu']);
  await manager.uninstall('llama-vulkan').catch(() => {});
});
