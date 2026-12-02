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
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultDataDir, migrateLegacyDataDir } from './legacyData.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_PORT_TRIES = 20;

export function resolveLauncherHost(argv = process.argv.slice(2), env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg.startsWith('--host=')) return arg.slice('--host='.length).trim() || '127.0.0.1';
    if (arg === '--host' && argv[i + 1]) return String(argv[i + 1]).trim() || '127.0.0.1';
  }
  if (argv.some((a) => a === '--server' || a === '--lan' || a === '--share')) {
    return '0.0.0.0';
  }
  return env.HOST || '127.0.0.1';
}

export function isWildcardHost(host) {
  const h = String(host || '').trim().toLowerCase();
  return h === '0.0.0.0' || h === '::' || h === '[::]';
}

export function getLanUrls(port, interfaces = os.networkInterfaces()) {
  const urls = [];
  for (const list of Object.values(interfaces || {})) {
    for (const info of list || []) {
      if (!info || info.internal) continue;
      if (info.family === 'IPv4' || info.family === 4) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

function findBundledFfmpeg() {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidate = path.join(APP_ROOT, 'ffmpeg', exe);
  return fs.existsSync(candidate) ? candidate : '';
}

function isOurServer(connectHost, port, { headerHost = '' } = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: connectHost,
        port,
        path: '/api/status',
        method: 'GET',
        headers: headerHost ? { Host: headerHost } : undefined,
        timeout: 1500,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(false);
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(body?.ok === true && 'translator' in body && 'asr' in body);
          } catch {
            resolve(false);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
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

function printAccessUrls(bindHost, port) {
  const localHost = isWildcardHost(bindHost) ? '127.0.0.1' : bindHost;
  const localUrl = `http://${localHost}:${port}`;
  if (isWildcardHost(bindHost)) {
    console.log(`Bili AutoTrans (Server / Network Share) running at ${localUrl} (bound ${bindHost}:${port})`);
    const lanUrls = getLanUrls(port);
    for (const lanUrl of lanUrls) {
      console.log(`  LAN: ${lanUrl}`);
    }
    if (lanUrls.length === 0) {
      console.log('  LAN: check your local network adapter IP');
    }
  } else {
    console.log(`Bili AutoTrans running at ${localUrl}`);
  }
  return localUrl;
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

  const host = resolveLauncherHost();
  const probeHost = isWildcardHost(host) ? '127.0.0.1' : host;
  const headerHost = isWildcardHost(host) ? 'lan-probe.invalid' : '';
  const firstPort = Number.parseInt(process.env.PORT || '3100', 10) || 3100;
  let port = 0;
  for (let p = firstPort; p < firstPort + MAX_PORT_TRIES; p += 1) {
    if (await isOurServer(probeHost, p, { headerHost })) {
      const url = `http://${probeHost}:${p}`;
      console.log(`Bili AutoTrans is already running at ${url}`);
      if (isWildcardHost(host)) {
        for (const lanUrl of getLanUrls(p)) console.log(`  LAN: ${lanUrl}`);
      }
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
      const localUrl = printAccessUrls(h, p);
      console.log(`Data directory: ${process.env.BILI_AUTOTRANS_DATA_DIR}`);
      console.log(`ffmpeg: ${process.env.FFMPEG_BIN || 'ffmpeg from PATH (none bundled)'}`);
      console.log('Close this window or press Ctrl+C to quit.');
      openBrowser(localUrl);
    },
    onError: (err) => {
      console.error(`Failed to start server: ${err?.message || err}`);
      process.exit(1);
    },
  });
}

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isDirectEntry) {
  main().catch((err) => {
    console.error(err?.stack || err);
    process.exit(1);
  });
}
