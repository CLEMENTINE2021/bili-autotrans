#!/usr/bin/env node
// Smoke-tests a packaged app directory the way a user would run it.
// Usage: node scripts/smoke-test.mjs <app dir>      e.g. an installed copy or a mounted .dmg
//        node scripts/smoke-test.mjs --bundle       the dist/<platform>-<arch> bundle from build-bundle
// Checks: bundled ffmpeg runs, native modules load under the bundled Node, and the launcher
// serves /api/status and the front end while using the bundled ffmpeg and a private data dir.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const arg = process.argv[2];
const appDir =
  arg === '--bundle'
    ? path.join(ROOT, 'dist', `${process.platform}-${process.arch}`, 'BiliAutoTrans')
    : path.resolve(arg || '');

const PORT = 3199;
const failures = [];
const ok = (msg) => console.log(`  ok   ${msg}`);
const fail = (msg) => {
  console.log(`  FAIL ${msg}`);
  failures.push(msg);
};

const nodeBin = path.join(appDir, 'runtime', isWin ? 'node.exe' : 'node');
const ffmpegBin = path.join(appDir, 'ffmpeg', isWin ? 'ffmpeg.exe' : 'ffmpeg');
console.log(`Smoke test: ${appDir}`);

for (const [label, p] of [
  ['Node runtime', nodeBin],
  ['ffmpeg', ffmpegBin],
  ['launcher', path.join(appDir, 'src', 'launcher.js')],
  ['server launcher script', path.join(appDir, isWin ? 'BiliAutoTrans-Server.cmd' : 'run-server.sh')],
  ['OCR worker thread', path.join(appDir, 'src', 'bilibili', 'ocrWorker.js')],
  ['front end', path.join(appDir, 'public', 'index.html')],
  ['dash.js', path.join(appDir, 'node_modules', 'dashjs', 'dist', 'modern', 'umd', 'dash.all.min.js')],
  ['ONNX Runtime Web (wasm)', path.join(appDir, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.wasm')],
  ['ONNX Runtime Web (loader)', path.join(appDir, 'node_modules', 'onnxruntime-web', 'dist', 'ort.wasm.bundle.min.mjs')],
]) {
  if (fs.existsSync(p)) ok(`${label} present`);
  else fail(`${label} missing: ${p}`);
}
if (failures.length) process.exit(1);

const ff = spawnSync(ffmpegBin, ['-version'], { encoding: 'utf8', timeout: 30000 });
if (ff.status === 0) ok(`ffmpeg runs (${(ff.stdout || '').split('\n')[0]})`);
else fail(`ffmpeg does not run (status ${ff.status}, ${ff.error?.message || ff.stderr?.slice(0, 200)})`);

const nat = spawnSync(nodeBin, [path.join(ROOT, 'scripts', 'native-check.mjs'), appDir], {
  encoding: 'utf8',
  timeout: 180000,
});
if (nat.status === 0) ok(`native modules load: ${nat.stdout.trim().replace(/\n/g, ' | ')}`);
else fail(`native modules failed (status ${nat.status}): ${(nat.stderr || nat.stdout || nat.error?.message || '').slice(0, 800)}`);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-smoke-'));
let output = '';
const child = spawn(nodeBin, [path.join(appDir, 'src', 'launcher.js')], {
  env: { ...process.env, BILI_AUTOTRANS_DATA_DIR: dataDir, BILI_AUTOTRANS_NO_BROWSER: '1', PORT: String(PORT), HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => (output += d));
child.stderr.on('data', (d) => (output += d));
let exited = false;
let exitInfo = '';
child.on('exit', (code, signal) => {
  exited = true;
  exitInfo = `code=${code}, signal=${signal}`;
});

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  return { res, body: await res.json().catch(() => null) };
}

let status = null;
for (let i = 0; i < 90 && !exited; i += 1) {
  try {
    const { res, body } = await getJson(`http://127.0.0.1:${PORT}/api/status`);
    if (res.ok && body?.ok) {
      status = body;
      break;
    }
  } catch {
    // not up yet
  }
  await new Promise((r) => setTimeout(r, 1000));
}

if (status) {
  ok('launcher serves /api/status');
  if (status.translator && status.asr) ok('translator and ASR services report status');
  else fail('status is missing translator/asr sections');
  for (const p of ['/', '/vendor/dash.all.min.js']) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}${p}`, { signal: AbortSignal.timeout(5000) });
      if (res.status === 200) ok(`GET ${p} -> 200`);
      else fail(`GET ${p} -> ${res.status}`);
    } catch (err) {
      fail(`GET ${p} failed: ${err.message}`);
    }
  }
  try {
    const ocrRes = await fetch(`http://127.0.0.1:${PORT}/api/ocr/recognize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://i0.hdslb.com/bfs/archive/smoke.jpg' }),
      signal: AbortSignal.timeout(5000),
    });
    const ocrBody = await ocrRes.json().catch(() => null);
    if (ocrRes.status === 409 && ocrBody?.code === 'MODEL_NOT_INSTALLED') ok('POST /api/ocr/recognize -> 409 MODEL_NOT_INSTALLED');
    else fail(`POST /api/ocr/recognize unexpected: ${ocrRes.status}`);
  } catch (err) {
    fail(`POST /api/ocr/recognize failed: ${err.message}`);
  }
  // Compare resolved real paths: e.g. macOS /tmp is a symlink to /private/tmp.
  const reported = output.match(/^ffmpeg: (.+)$/m)?.[1]?.trim();
  const realOf = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  if (reported && realOf(reported) === realOf(ffmpegBin)) ok('launcher selected the bundled ffmpeg');
  else fail(`launcher did not report the bundled ffmpeg (reported: ${reported || 'nothing'})`);
  if (output.includes(`Data directory: ${dataDir}`)) ok('data written to the private data directory');
  else fail('launcher did not use BILI_AUTOTRANS_DATA_DIR');
  if (fs.existsSync(path.join(dataDir, 'translation-cache.sqlite'))) ok('persistent translation cache created');
  else fail('translation-cache.sqlite was not created in the data directory');
} else {
  fail(`server did not become ready (exited=${exited}${exitInfo ? `, ${exitInfo}` : ''})`);
}

child.kill();
await new Promise((r) => setTimeout(r, 1000));
fs.rmSync(dataDir, { recursive: true, force: true });

if (failures.length) {
  console.log(`\nLauncher output:\n${output.slice(-2000)}`);
  console.log(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll checks passed.');
