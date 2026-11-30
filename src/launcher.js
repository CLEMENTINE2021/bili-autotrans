#!/usr/bin/env node
// Entry point for packaged builds (and `npm run app`): prepares per-user data directories,
// locates the bundled ffmpeg, picks a free port, starts the server and opens the browser.
//
// Environment overrides:
//   BILI_AUTOTRANS_DATA_DIR     where models, caches and the saved login live
//   BILI_AUTOTRANS_NO_BROWSER=1 do not open the browser (useful for tests and headless runs)
//   PORT / HOST           listen address (defaults to 127.0.0.1:3100)
//   FFMPEG_BIN            use this ffmpeg instead of the bundled one
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultDataDir, migrateLegacyDataDir } from './legacyData.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_PORT_TRIES = 20;

function findBundledFfmpeg() {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidate = path.join(APP_ROOT, 'ffmpeg', exe);
  return fs.existsSync(candidate) ? candidate : '';
}

async function isOurServer(host, port) {
  try {
    const res = await fetch(`http://${host}:${port}/api/status`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    const body = await res.json();
    return body?.ok === true && 'translator' in body && 'asr' in body;
  } catch {
    return false;
  }
}

function isPortFree(host, port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

function openBrowser(url) {
  if (process.env.BILI_AUTOTRANS_NO_BROWSER === '1') return;
  let cmd;
  let args;
  if (process.platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', url];
  } else if (process.platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => console.log(`Open ${url} in your browser.`));
    child.unref();
  } catch {
    console.log(`Open ${url} in your browser.`);
  }
}

async function main() {
  if (!process.env.BILI_AUTOTRANS_DATA_DIR) {
    migrateLegacyDataDir();
    process.env.BILI_AUTOTRANS_DATA_DIR = defaultDataDir();
  }
  fs.mkdirSync(process.env.BILI_AUTOTRANS_DATA_DIR, { recursive: true });

  if (!process.env.FFMPEG_BIN) {
    const bundled = findBundledFfmpeg();
    if (bundled) process.env.FFMPEG_BIN = bundled;
  }

  const host = process.env.HOST || '127.0.0.1';
  const firstPort = Number.parseInt(process.env.PORT || '3100', 10) || 3100;
  let port = 0;
  for (let p = firstPort; p < firstPort + MAX_PORT_TRIES; p += 1) {
    if (await isOurServer(host, p)) {
      const url = `http://${host}:${p}`;
      console.log(`Bili AutoTrans is already running at ${url}`);
      openBrowser(url);
      return;
    }
    if (await isPortFree(host, p)) {
      port = p;
      break;
    }
  }
  if (!port) {
    console.error(`No free port found in ${firstPort}-${firstPort + MAX_PORT_TRIES - 1}.`);
    process.exitCode = 1;
    return;
  }

  // Imported only now so that BILI_AUTOTRANS_DATA_DIR / FFMPEG_BIN are in place first.
  const { startServer } = await import('./server.js');
  startServer({
    host,
    port,
    onListening: ({ host: h, port: p }) => {
      const url = `http://${h}:${p}`;
      console.log(`Bili AutoTrans running at ${url}`);
      console.log(`Data directory: ${process.env.BILI_AUTOTRANS_DATA_DIR}`);
      console.log(`ffmpeg: ${process.env.FFMPEG_BIN || 'ffmpeg from PATH (none bundled)'}`);
      console.log('Close this window or press Ctrl+C to quit.');
      openBrowser(url);
    },
    onError: (err) => {
      console.error(`Failed to start server: ${err?.message || err}`);
      process.exit(1);
    },
  });
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
