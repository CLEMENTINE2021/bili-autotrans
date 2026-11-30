/**
 * Imports an existing Bilibili login from local browser profiles (Firefox and Chromium family
 * across Linux, macOS, and Windows), similar to yt-dlp's `--cookies-from-browser`.
 * Only login-related cookies of bilibili.com are read.
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const BILI_AUTH_COOKIE_NAMES = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'];

// Bilibili's cross-domain login writes the same session to these sites; bilibili.com is preferred.
export const BILI_COOKIE_DOMAINS = ['bilibili.com', 'bilibili.cn', 'biligame.com'];

function hostDomain(host) {
  const h = String(host || '').replace(/^\./, '').toLowerCase();
  return BILI_COOKIE_DOMAINS.find((d) => h === d || h.endsWith(`.${d}`)) || '';
}

const HOST_WHERE = (column) => `(${BILI_COOKIE_DOMAINS.map(() => `${column} LIKE ?`).join(' OR ')})`;
const HOST_PARAMS = BILI_COOKIE_DOMAINS.map((d) => `%${d}`);

function getChromiumBrowserSpecs({ home, platform, env = process.env }) {
  if (platform === 'linux') {
    return [
      { browser: 'chromium', label: 'Chromium', dir: path.join(home, '.config/chromium'), keyringApp: 'chromium', storageName: 'Chromium' },
      { browser: 'chrome', label: 'Chrome', dir: path.join(home, '.config/google-chrome'), keyringApp: 'chrome', storageName: 'Chrome' },
      { browser: 'edge', label: 'Edge', dir: path.join(home, '.config/microsoft-edge'), keyringApp: 'microsoft-edge', storageName: 'Microsoft Edge' },
      { browser: 'brave', label: 'Brave', dir: path.join(home, '.config/BraveSoftware/Brave-Browser'), keyringApp: 'brave', storageName: 'Brave' },
    ];
  }
  if (platform === 'darwin') {
    const appSupport = path.join(home, 'Library', 'Application Support');
    return [
      { browser: 'chrome', label: 'Chrome', dir: path.join(appSupport, 'Google', 'Chrome'), keychainService: 'Chrome Safe Storage', keychainAccount: 'Chrome', storageName: 'Chrome' },
      { browser: 'chromium', label: 'Chromium', dir: path.join(appSupport, 'Chromium'), keychainService: 'Chromium Safe Storage', keychainAccount: 'Chromium', storageName: 'Chromium' },
      { browser: 'edge', label: 'Edge', dir: path.join(appSupport, 'Microsoft Edge'), keychainService: 'Microsoft Edge Safe Storage', keychainAccount: 'Microsoft Edge', storageName: 'Microsoft Edge' },
      { browser: 'brave', label: 'Brave', dir: path.join(appSupport, 'BraveSoftware', 'Brave-Browser'), keychainService: 'Brave Safe Storage', keychainAccount: 'Brave', storageName: 'Brave' },
      { browser: 'arc', label: 'Arc', dir: path.join(appSupport, 'Arc', 'User Data'), keychainService: 'Arc Safe Storage', keychainAccount: 'Arc', storageName: 'Arc' },
    ];
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      { browser: 'chrome', label: 'Chrome', dir: path.join(localAppData, 'Google', 'Chrome', 'User Data'), storageName: 'Chrome' },
      { browser: 'edge', label: 'Edge', dir: path.join(localAppData, 'Microsoft', 'Edge', 'User Data'), storageName: 'Microsoft Edge' },
      { browser: 'brave', label: 'Brave', dir: path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'), storageName: 'Brave' },
      { browser: 'chromium', label: 'Chromium', dir: path.join(localAppData, 'Chromium', 'User Data'), storageName: 'Chromium' },
    ];
  }
  return [];
}

function getFirefoxRoots({ home, platform, env = process.env }) {
  if (platform === 'linux') {
    return [
      { key: '.mozilla/firefox', root: path.join(home, '.mozilla/firefox') },
      { key: '.config/mozilla/firefox', root: path.join(home, '.config/mozilla/firefox') },
    ];
  }
  if (platform === 'darwin') {
    return [
      {
        key: 'Library/Application Support/Firefox',
        root: path.join(home, 'Library', 'Application Support', 'Firefox'),
      },
    ];
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return [
      {
        key: 'AppData/Roaming/Mozilla/Firefox',
        root: path.join(appData, 'Mozilla', 'Firefox'),
      },
    ];
  }
  return [];
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function resolveChromiumCookiesDb(profileDir, platform) {
  const candidates =
    platform === 'win32'
      ? [path.join(profileDir, 'Network', 'Cookies'), path.join(profileDir, 'Cookies')]
      : [path.join(profileDir, 'Cookies'), path.join(profileDir, 'Network', 'Cookies')];
  for (const p of candidates) {
    if (await exists(p)) return p;
  }
  return '';
}

async function loadSqlite() {
  // Loaded lazily so the experimental-module warning only appears when this feature is used.
  const { DatabaseSync } = await import('node:sqlite');
  return DatabaseSync;
}

/**
 * Copies a (possibly locked, WAL-mode) browser SQLite database into a private temp dir and runs `fn` on it.
 */
async function withDatabaseCopy(dbPath, fn, sourceLabel = '') {
  const DatabaseSync = await loadSqlite();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-cookie-import-'));
  const copyPath = path.join(tmpDir, 'cookies.db');
  try {
    try {
      await fs.copyFile(dbPath, copyPath);
    } catch (err) {
      if (err && (err.code === 'EBUSY' || err.code === 'EACCES' || err.code === 'EPERM')) {
        const who = sourceLabel || '浏览器';
        throw new Error(`读取 ${who} 失败（浏览器正在运行并锁定 Cookie 数据库），请先关闭该浏览器再试，或改用扫码登录`);
      }
      throw err;
    }
    for (const suffix of ['-wal', '-shm']) {
      await fs.copyFile(dbPath + suffix, copyPath + suffix).catch(() => {});
    }
    const db = new DatabaseSync(copyPath, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

function parseIni(text) {
  const sections = [];
  let current = null;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const header = line.match(/^\[(.+)\]$/);
    if (header) {
      current = { name: header[1], values: {} };
      sections.push(current);
      continue;
    }
    const idx = line.indexOf('=');
    if (current && idx > 0) {
      current.values[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return sections;
}

async function listFirefoxProfiles({ home, platform, env }) {
  const found = [];
  for (const { key, root } of getFirefoxRoots({ home, platform, env })) {
    let ini;
    try {
      ini = await fs.readFile(path.join(root, 'profiles.ini'), 'utf8');
    } catch {
      continue;
    }
    for (const section of parseIni(ini)) {
      if (!/^Profile\d+$/.test(section.name) || !section.values.Path) continue;
      const profileDir = section.values.IsRelative === '0'
        ? section.values.Path
        : path.join(root, section.values.Path);
      const dbPath = path.join(profileDir, 'cookies.sqlite');
      if (!(await exists(dbPath))) continue;
      const name = section.values.Name || path.basename(profileDir);
      found.push({
        id: `firefox:${key}:${section.values.Path}`,
        kind: 'firefox',
        browser: 'firefox',
        platform,
        label: `Firefox · ${name}`,
        browserLabel: 'Firefox',
        dbPath,
      });
    }
  }
  return found;
}

async function listChromiumProfiles({ home, platform, env }) {
  const found = [];
  for (const spec of getChromiumBrowserSpecs({ home, platform, env })) {
    const root = spec.dir;
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    let profileNames = {};
    try {
      const localState = JSON.parse(await fs.readFile(path.join(root, 'Local State'), 'utf8'));
      profileNames = localState?.profile?.info_cache || {};
    } catch {
      // Local State missing or unreadable: fall back to directory names
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name !== 'Default' && !/^Profile \d+$/.test(entry.name)) continue;
      const dbPath = await resolveChromiumCookiesDb(path.join(root, entry.name), platform);
      if (!dbPath) continue;
      const name = profileNames[entry.name]?.name || entry.name;
      found.push({
        id: `${spec.browser}:${entry.name}`,
        kind: 'chromium',
        browser: spec.browser,
        platform,
        label: `${spec.label} · ${name}`,
        browserLabel: spec.label,
        dbPath,
        userDataDir: root,
        keyringApp: spec.keyringApp,
        keychainService: spec.keychainService,
        keychainAccount: spec.keychainAccount,
        storageName: spec.storageName,
      });
    }
  }
  return found;
}

function queryFirefoxRows(db) {
  const placeholders = BILI_AUTH_COOKIE_NAMES.map(() => '?').join(', ');
  return db
    .prepare(
      `SELECT name, value, host, expiry FROM moz_cookies
       WHERE ${HOST_WHERE('host')} AND name IN (${placeholders})
       ORDER BY lastAccessed DESC`
    )
    .all(...HOST_PARAMS, ...BILI_AUTH_COOKIE_NAMES)
    .map((r) => ({ ...r, domain: hostDomain(r.host) }))
    .filter((r) => r.domain);
}

function queryChromiumRows(db) {
  const placeholders = BILI_AUTH_COOKIE_NAMES.map(() => '?').join(', ');
  const version = Number(db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value) || 0;
  const rows = db
    .prepare(
      `SELECT name, value, encrypted_value, host_key FROM cookies
       WHERE ${HOST_WHERE('host_key')} AND name IN (${placeholders})
       ORDER BY last_access_utc DESC`
    )
    .all(...HOST_PARAMS, ...BILI_AUTH_COOKIE_NAMES)
    .map((r) => ({ ...r, domain: hostDomain(r.host_key) }))
    .filter((r) => r.domain);
  return { version, rows };
}

/**
 * Lists browser profiles on this machine that have a cookie database, and whether each one holds a
 * Bilibili SESSDATA cookie (checked by name only, without decrypting anything).
 */
export async function listBrowserCookieSources({
  home = os.homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') return [];
  const profiles = [
    ...(await listFirefoxProfiles({ home, platform, env })),
    ...(await listChromiumProfiles({ home, platform, env })),
  ];
  const results = [];
  for (const profile of profiles) {
    let hasBiliLogin = false;
    try {
      hasBiliLogin = await withDatabaseCopy(
        profile.dbPath,
        (db) => {
          const rows = profile.kind === 'firefox' ? queryFirefoxRows(db) : queryChromiumRows(db).rows;
          return rows.some((r) => r.name === 'SESSDATA');
        },
        profile.label
      );
    } catch {
      continue;
    }
    results.push({ ...profile, hasBiliLogin });
  }
  return results;
}

function runCommand(cmd, args, { env } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000, ...(env ? { env } : {}) }, (err, stdout) => {
      resolve(err ? '' : String(stdout || '').replace(/\r?\n$/, ''));
    });
  });
}

/**
 * Looks up the Chromium Safe Storage password from the OS keyring (Linux Secret Service/KWallet or macOS Keychain).
 */
export async function lookupChromiumKeyringPassword({
  platform = process.platform,
  keyringApp,
  storageName,
  keychainService,
  keychainAccount,
}) {
  if (platform === 'darwin') {
    const service = keychainService || `${storageName} Safe Storage`;
    if (keychainAccount) {
      const withAcct = await runCommand('security', ['find-generic-password', '-w', '-s', service, '-a', keychainAccount]);
      if (withAcct) return withAcct;
    }
    return runCommand('security', ['find-generic-password', '-w', '-s', service]);
  }
  const fromSecretService = await runCommand('secret-tool', ['lookup', 'application', keyringApp]);
  if (fromSecretService) return fromSecretService;
  return runCommand('kwallet-query', ['--read-password', `${storageName} Safe Storage`, '--folder', `${storageName} Keys`, 'kdewallet']);
}

/**
 * Unprotects a Windows DPAPI CurrentUser ciphertext buffer via built-in PowerShell .NET ProtectedData.
 */
export async function unprotectWindowsDpapi(ciphertextBuf) {
  const script =
    'Add-Type -AssemblyName System.Security; ' +
    '[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect(' +
    '[Convert]::FromBase64String($env:BILI_DPAPI_B64), $null, ' +
    '[System.Security.Cryptography.DataProtectionScope]::CurrentUser))';
  const b64Out = await runCommand(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { env: { ...process.env, BILI_DPAPI_B64: Buffer.from(ciphertextBuf).toString('base64') } }
  );
  if (!b64Out) return null;
  return Buffer.from(b64Out.trim(), 'base64');
}

async function resolveWindowsMasterKey(userDataDir, dpapiUnprotect = unprotectWindowsDpapi) {
  if (!userDataDir) return null;
  let localState;
  try {
    localState = JSON.parse(await fs.readFile(path.join(userDataDir, 'Local State'), 'utf8'));
  } catch {
    return null;
  }
  const encKeyB64 = localState?.os_crypt?.encrypted_key;
  if (!encKeyB64) return null;
  const raw = Buffer.from(encKeyB64, 'base64');
  if (raw.length <= 5 || raw.subarray(0, 5).toString('latin1') !== 'DPAPI') return null;
  return dpapiUnprotect(raw.subarray(5));
}

function deriveChromiumKey(password, iterations = 1) {
  return crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), 'saltysalt', iterations, 16, 'sha1');
}

function stripAndDecodePlaintext(plain, { hostKey, dbVersion }) {
  let out = plain;
  if (dbVersion >= 24) {
    const hostHash = crypto.createHash('sha256').update(String(hostKey || '')).digest();
    if (out.length < 32 || !out.subarray(0, 32).equals(hostHash)) return null;
    out = out.subarray(32);
  }
  const text = out.toString('utf8');
  return /^[\x20-\x7e]*$/.test(text) ? text : null;
}

/**
 * Decrypts a Chromium `encrypted_value` across Linux (`v10`/`v11` AES-128-CBC 1 iter),
 * macOS (`v10` AES-128-CBC 1003 iter), and Windows (`v10`/`v11` AES-256-GCM with DPAPI master key).
 * From DB version 24 on, the plaintext starts with SHA-256(host_key), which is verified and stripped.
 */
export function decryptChromiumValue(
  encrypted,
  { hostKey, dbVersion, keyringPassword = '', platform = 'linux', masterKey = null }
) {
  const buf = Buffer.from(encrypted || []);
  if (buf.length <= 3) return null;
  const prefix = buf.subarray(0, 3).toString('latin1');

  if (platform === 'win32') {
    if ((prefix !== 'v10' && prefix !== 'v11') || !masterKey || buf.length <= 3 + 12 + 16) {
      return null;
    }
    try {
      const nonce = buf.subarray(3, 15);
      const authTag = buf.subarray(buf.length - 16);
      const ciphertext = buf.subarray(15, buf.length - 16);
      const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
      decipher.setAuthTag(authTag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return stripAndDecodePlaintext(plain, { hostKey, dbVersion });
    } catch {
      return null;
    }
  }

  const ciphertext = buf.subarray(3);
  const iterations = platform === 'darwin' ? 1003 : 1;
  let passwords;
  if (platform === 'darwin') {
    if (prefix !== 'v10') return null;
    passwords = keyringPassword ? [keyringPassword, ''] : [''];
  } else if (prefix === 'v10') {
    passwords = ['peanuts'];
  } else if (prefix === 'v11') {
    passwords = keyringPassword ? [keyringPassword, ''] : [''];
  } else {
    return null;
  }

  const iv = Buffer.alloc(16, 0x20);
  for (const password of passwords) {
    try {
      const decipher = crypto.createDecipheriv('aes-128-cbc', deriveChromiumKey(password, iterations), iv);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      const text = stripAndDecodePlaintext(plain, { hostKey, dbVersion });
      if (text !== null) return text;
    } catch {
      // wrong key -> bad padding; try the next candidate
    }
  }
  return null;
}

function buildCookieHeaders(pairs) {
  const byDomain = new Map();
  for (const { domain, name, value } of pairs) {
    if (!value) continue;
    if (!byDomain.has(domain)) byDomain.set(domain, new Map());
    const picked = byDomain.get(domain);
    if (!picked.has(name)) picked.set(name, value);
  }
  const headers = [];
  for (const domain of BILI_COOKIE_DOMAINS) {
    const picked = byDomain.get(domain);
    if (!picked?.has('SESSDATA')) continue;
    const header = BILI_AUTH_COOKIE_NAMES.filter((n) => picked.has(n))
      .map((n) => `${n}=${picked.get(n)}`)
      .join('; ');
    if (!headers.includes(header)) headers.push(header);
  }
  return headers;
}

/**
 * Reads Bilibili login cookies from a source returned by `listBrowserCookieSources`. Returns one Cookie header
 * per site that holds a session (bilibili.com first), so the caller can verify them in order.
 * Throws a user-facing error when nothing usable is found.
 */
export async function readBilibiliCookieCandidates(
  source,
  { keyringLookup = lookupChromiumKeyringPassword, dpapiUnprotect = unprotectWindowsDpapi } = {}
) {
  const platform = source.platform || 'linux';

  if (source.kind === 'firefox') {
    const nowSec = Date.now() / 1000;
    const rows = await withDatabaseCopy(source.dbPath, queryFirefoxRows, source.label);
    const pairs = rows
      .filter((r) => !r.expiry || Number(r.expiry) > nowSec || Number(r.expiry) > 1e11)
      .map((r) => ({ domain: r.domain, name: r.name, value: String(r.value || '') }));
    const headers = buildCookieHeaders(pairs);
    if (headers.length === 0) {
      throw new Error(`${source.label} 中没有有效的 B 站登录，请先在该浏览器登录 bilibili.com`);
    }
    return headers;
  }

  const { version, rows } = await withDatabaseCopy(source.dbPath, queryChromiumRows, source.label);
  if (!rows.some((r) => r.name === 'SESSDATA')) {
    throw new Error(`${source.label} 中没有 B 站登录，请先在该浏览器登录 bilibili.com`);
  }

  const prefixes = rows.map((r) => Buffer.from(r.encrypted_value || []).subarray(0, 3).toString('latin1'));
  let keyringPassword = '';
  let masterKey = null;

  if (platform === 'win32') {
    if (prefixes.some((p) => p === 'v10' || p === 'v11')) {
      masterKey = await resolveWindowsMasterKey(source.userDataDir, dpapiUnprotect);
    }
  } else {
    const needsKeyring = platform === 'darwin'
      ? prefixes.some((p) => p === 'v10')
      : prefixes.some((p) => p === 'v11');
    keyringPassword = needsKeyring ? await keyringLookup({ ...source, platform }) : '';
  }

  const pairs = rows.map((r) => ({
    domain: r.domain,
    name: r.name,
    value: r.value
      ? String(r.value)
      : decryptChromiumValue(r.encrypted_value, {
          hostKey: r.host_key,
          dbVersion: version,
          keyringPassword,
          platform,
          masterKey,
        }) || '',
  }));
  const headers = buildCookieHeaders(pairs);
  if (headers.length === 0) {
    if (platform === 'win32' && prefixes.some((p) => p === 'v20')) {
      throw new Error(`${source.label} 使用了 Chrome 127+ App-Bound 系统级加密，外部程序无法直接解密其 Cookie；可改用 Firefox 或上方扫码登录`);
    }
    const hint = platform === 'win32'
      ? '需要当前 Windows 用户的 DPAPI 授权，且部分浏览器运行期间可能锁定或加密 Cookie'
      : `需要系统钥匙串中的 “${source.storageName} Safe Storage”`;
    throw new Error(`无法解密 ${source.label} 的 Cookie（${hint}），可改用扫码登录`);
  }
  return headers;
}
