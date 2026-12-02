#!/usr/bin/env node
// Assembles a self-contained app directory for the CURRENT platform and architecture:
//   dist/<platform>-<arch>/BiliAutoTrans/
//     runtime/node        the Node.js binary that runs this build script
//     src/ public/        application code and front end
//     node_modules/       production dependencies (CPU-only llama.cpp, no GPU variants)
//     ffmpeg/ffmpeg       bundled ffmpeg (from the ffmpeg-static package)
//     BiliAutoTrans.cmd | run.sh   launcher scripts
//
// Native addons are platform-specific, so run this on each target OS (CI does that).
// Flags: --no-ffmpeg  skip bundling ffmpeg (faster local checks)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_NAME = 'BiliAutoTrans';
const platformTag = `${process.platform}-${process.arch}`;
const isWin = process.platform === 'win32';
const skipFfmpeg = process.argv.includes('--no-ffmpeg');

const outRoot = path.join(ROOT, 'dist', platformTag);
const appDir = path.join(outRoot, APP_NAME);
const npmBin = isWin ? 'npm.cmd' : 'npm';

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', shell: isWin, ...opts });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed with status ${res.status}`);
  }
}

function step(msg) {
  console.log(`\n==> ${msg}`);
}

function copyIfExists(from, to) {
  if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true });
}

step(`Preparing ${path.relative(ROOT, appDir)}`);
fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(appDir, { recursive: true });

step('Copying application files');
for (const name of ['src', 'public']) {
  fs.cpSync(path.join(ROOT, name), path.join(appDir, name), { recursive: true });
}
for (const name of ['package.json', 'package-lock.json', 'README.md', 'LICENSE']) {
  copyIfExists(path.join(ROOT, name), path.join(appDir, name));
}

step('Installing production dependencies');
run(npmBin, ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: appDir });

step('Removing GPU-only llama.cpp variants (CPU build)');
const llamaScope = path.join(appDir, 'node_modules', '@node-llama-cpp');
if (fs.existsSync(llamaScope)) {
  for (const entry of fs.readdirSync(llamaScope)) {
    if (/(vulkan|cuda)/i.test(entry)) {
      fs.rmSync(path.join(llamaScope, entry), { recursive: true, force: true });
      console.log(`  removed @node-llama-cpp/${entry}`);
    }
  }
}

step('Removing llama.cpp binaries for other platforms');
if (fs.existsSync(llamaScope)) {
  const prefix = { linux: 'linux', win32: 'win', darwin: 'mac' }[process.platform] || process.platform;
  const own = `${prefix}-${process.arch}`;
  for (const entry of fs.readdirSync(llamaScope)) {
    if (entry === own || entry.startsWith(`${own}-`)) continue;
    fs.rmSync(path.join(llamaScope, entry), { recursive: true, force: true });
    console.log(`  removed @node-llama-cpp/${entry}`);
  }
}

step('Removing files that are only needed to build llama.cpp from source');
// The app never compiles llama.cpp (getLlama uses build: "never"); this is a 36 MB git bundle of its sources.
const llamaSource = path.join(appDir, 'node_modules', 'node-llama-cpp', 'llama', 'gitRelease.bundle');
if (fs.existsSync(llamaSource)) {
  fs.rmSync(llamaSource, { force: true });
  console.log('  removed node-llama-cpp/llama/gitRelease.bundle');
}

step('Trimming dash.js to the single file the server serves');
// src/server.js serves only dist/modern/umd/dash.all.min.js; the rest of the package is ~130 MB of other builds and maps.
const dashDir = path.join(appDir, 'node_modules', 'dashjs');
const dashKeep = path.join('dist', 'modern', 'umd', 'dash.all.min.js');
if (fs.existsSync(path.join(dashDir, dashKeep))) {
  const kept = fs.readFileSync(path.join(dashDir, dashKeep));
  for (const name of fs.readdirSync(dashDir)) {
    if (!/^(package\.json|LICENSE.*)$/i.test(name)) fs.rmSync(path.join(dashDir, name), { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(path.join(dashDir, dashKeep)), { recursive: true });
  fs.writeFileSync(path.join(dashDir, dashKeep), kept);
  console.log('  kept dashjs/' + dashKeep.replace(/\\/g, '/'));
}

step('Trimming ONNX Runtime Web to the server WASM files');
// src/bilibili/ocr.js loads only these three from node_modules/onnxruntime-web/dist (the single-threaded WASM backend);
// the package also carries WebGPU / WebGL / threaded builds and source maps, well over 100 MB.
const ortDir = path.join(appDir, 'node_modules', 'onnxruntime-web');
const ortKeep = ['ort.wasm.bundle.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'];
if (fs.existsSync(path.join(ortDir, 'dist', ortKeep[0]))) {
  const kept = ortKeep.map((name) => [name, fs.readFileSync(path.join(ortDir, 'dist', name))]);
  for (const name of fs.readdirSync(ortDir)) {
    if (!/^(package\.json|LICENSE.*)$/i.test(name)) fs.rmSync(path.join(ortDir, name), { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(ortDir, 'dist'), { recursive: true });
  for (const [name, data] of kept) fs.writeFileSync(path.join(ortDir, 'dist', name), data);
  console.log('  kept onnxruntime-web/dist/{' + ortKeep.join(', ') + '}');
}

step('Bundling Node.js runtime');
const runtimeDir = path.join(appDir, 'runtime');
fs.mkdirSync(runtimeDir, { recursive: true });
const nodeTarget = path.join(runtimeDir, isWin ? 'node.exe' : 'node');
fs.copyFileSync(process.execPath, nodeTarget);
fs.chmodSync(nodeTarget, 0o755);
console.log(`  ${process.version} (${platformTag})`);

if (skipFfmpeg) {
  console.log('\n==> Skipping ffmpeg (--no-ffmpeg)');
} else {
  step('Bundling ffmpeg');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-ffmpeg-'));
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'ffmpeg-fetch', private: true }));
    run(npmBin, ['install', 'ffmpeg-static@5', '--no-audit', '--no-fund'], { cwd: tmp });
    const ffmpegSrc = createRequire(path.join(tmp, 'x.js'))('ffmpeg-static');
    if (!ffmpegSrc || !fs.existsSync(ffmpegSrc)) throw new Error('ffmpeg-static did not provide a binary');
    const ffDir = path.join(appDir, 'ffmpeg');
    fs.mkdirSync(ffDir, { recursive: true });
    const ffTarget = path.join(ffDir, isWin ? 'ffmpeg.exe' : 'ffmpeg');
    fs.copyFileSync(ffmpegSrc, ffTarget);
    fs.chmodSync(ffTarget, 0o755);
    const pkgDir = path.dirname(require_resolve(tmp));
    for (const f of fs.readdirSync(pkgDir)) {
      if (/^ffmpeg\.(LICENSE|README)$/i.test(f)) fs.copyFileSync(path.join(pkgDir, f), path.join(ffDir, f));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function require_resolve(dir) {
  return createRequire(path.join(dir, 'x.js')).resolve('ffmpeg-static/package.json');
}

step('Writing launcher scripts');
if (isWin) {
  fs.writeFileSync(
    path.join(appDir, `${APP_NAME}.cmd`),
    `@echo off\r\ntitle ${APP_NAME}\r\n"%~dp0runtime\\node.exe" "%~dp0src\\launcher.js" %*\r\nif errorlevel 1 pause\r\n`
  );
  fs.writeFileSync(
    path.join(appDir, `${APP_NAME}-Server.cmd`),
    `@echo off\r\ntitle ${APP_NAME} (Server Mode)\r\n"%~dp0runtime\\node.exe" "%~dp0src\\launcher.js" --server %*\r\nif errorlevel 1 pause\r\n`
  );
} else {
  const sh = path.join(appDir, 'run.sh');
  fs.writeFileSync(
    sh,
    // readlink -f lets the script be started through a symlink such as /usr/bin/bili-autotrans.
    `#!/bin/sh\nSELF="$(readlink -f "$0" 2>/dev/null || echo "$0")"\nDIR="$(cd "$(dirname "$SELF")" && pwd)"\nexec "$DIR/runtime/node" "$DIR/src/launcher.js" "$@"\n`
  );
  fs.chmodSync(sh, 0o755);

  const shServer = path.join(appDir, 'run-server.sh');
  fs.writeFileSync(
    shServer,
    `#!/bin/sh\nSELF="$(readlink -f "$0" 2>/dev/null || echo "$0")"\nDIR="$(cd "$(dirname "$SELF")" && pwd)"\nexec "$DIR/runtime/node" "$DIR/src/launcher.js" --server "$@"\n`
  );
  fs.chmodSync(shServer, 0o755);
}

const sizeMb = (() => {
  let total = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) total += fs.statSync(p).size;
    }
  };
  walk(appDir);
  return (total / 1024 / 1024).toFixed(0);
})();
console.log(`\nDone: ${appDir} (${sizeMb} MB unpacked)`);
