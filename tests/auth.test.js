import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';

import {
  createAuthManager,
  extractAuthCookiesFromResponse,
  hasSessdataCookie,
  maskCookieSummary,
} from '../src/bilibili/auth.js';
import { encodeQrMatrix, renderQrSvg } from '../src/bilibili/qrcode.js';
import { decryptChromiumValue, listBrowserCookieSources, readBilibiliCookieCandidates } from '../src/bilibili/browserCookies.js';

test('QR encoder generates valid matrix and crisp SVG for Bilibili login URLs', () => {
  const url =
    'https://account.bilibili.com/h5/account-h5/auth/scan-web?navhide=1&callback=close&qrcode_key=c939119f9e49825454152b619f0e7cfe&from=';
  const matrix = encodeQrMatrix(url);
  assert.equal(matrix.length, matrix[0].length);
  assert.ok(matrix.length >= 41);
  // Top-left 7x7 finder outer corners are dark, center 3x3 is dark
  assert.equal(matrix[0][0], true);
  assert.equal(matrix[0][6], true);
  assert.equal(matrix[6][0], true);
  assert.equal(matrix[1][1], false);
  assert.equal(matrix[3][3], true);

  const svg = renderQrSvg(url);
  assert.match(svg, /^<svg[^>]+viewBox="0 0 \d+ \d+"/);
  assert.match(svg, /<path fill="#0b0d14" d="/);
});

test('auth manager implements PipePipe QR login, cookie override, access control, expiry threshold, and persistence', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipepipe-auth-'));
  const persistPath = path.join(tmpDir, 'auth.json');

  let pollStage = 'waiting';
  let navValid = true;
  const mockFetcher = async (url) => {
    const u = String(url);
    if (u.includes('finger/spi')) {
      return new Response(JSON.stringify({ code: 0, data: { b_3: 'b3', b_4: 'b4' } }), { status: 200 });
    }
    if (u.includes('GenWebTicket')) {
      return new Response(
        JSON.stringify({ code: 0, data: { ticket: 't1', created_at: Math.floor(Date.now() / 1000), ttl: 3600 } }),
        { status: 200 }
      );
    }
    if (u.includes('qrcode/generate')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            url: 'https://account.bilibili.com/h5/account-h5/auth/scan-web?qrcode_key=qr123',
            qrcode_key: 'qr123',
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes('qrcode/poll')) {
      if (pollStage === 'waiting') {
        return new Response(JSON.stringify({ code: 0, data: { code: 86101, message: '未扫码' } }), { status: 200 });
      }
      if (pollStage === 'scanned') {
        return new Response(JSON.stringify({ code: 0, data: { code: 86090, message: '已扫码' } }), { status: 200 });
      }
      if (pollStage === 'expired') {
        return new Response(JSON.stringify({ code: 0, data: { code: 86038, message: '已失效' } }), { status: 200 });
      }
      const headers = new Headers();
      headers.append('set-cookie', 'SESSDATA=secret_sess_token_123456; Path=/; HttpOnly');
      headers.append('set-cookie', 'bili_jct=csrf_token_999; Path=/');
      headers.append('set-cookie', 'DedeUserID=424242; Path=/');
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            code: 0,
            refresh_token: 'ref_abc',
            url: 'https://passport.biligame.com/crossDomain?SESSDATA=secret_sess_token_123456&DedeUserID=424242',
          },
        }),
        { status: 200, headers }
      );
    }
    if (u.includes('/x/web-interface/nav')) {
      if (!navValid) {
        return new Response(JSON.stringify({ code: -101, data: { isLogin: false } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            isLogin: true,
            mid: 424242,
            uname: 'TestUp',
            face: 'http://i0.hdslb.com/bfs/face/test.jpg',
            vipStatus: 1,
            vipType: 2,
            vip_label: { text: '年度大会员' },
          },
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const parsedFromHeaders = extractAuthCookiesFromResponse(
      { headers: { getSetCookie: () => ['SESSDATA=tok1; HttpOnly', 'DedeUserID=7; Path=/'] } },
      'https://example.com/?bili_jct=jct1'
    );
    assert.equal(hasSessdataCookie(parsedFromHeaders), true);
    assert.match(parsedFromHeaders, /bili_jct=jct1/);
    assert.doesNotMatch(maskCookieSummary(parsedFromHeaders), /tok1/);

    const auth = createAuthManager({
      persistPath,
      envCookieFn: () => '',
      fetcher: mockFetcher,
    });
    await auth.load();
    assert.equal(auth.getPublicStatus().loggedIn, false);

    const qr = await auth.generateQrLogin();
    assert.equal(qr.qrcodeKey, 'qr123');
    assert.match(qr.qrSvg, /<svg/);

    assert.equal((await auth.completeQrLogin('qr123')).status, 'waiting');
    pollStage = 'scanned';
    assert.equal((await auth.completeQrLogin('qr123')).status, 'scanned');
    pollStage = 'expired';
    assert.equal((await auth.completeQrLogin('qr123')).status, 'expired');

    pollStage = 'confirmed';
    const confirmed = await auth.completeQrLogin('qr123');
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.auth.loggedIn, true);
    assert.equal(confirmed.auth.source, 'qr');
    assert.equal(confirmed.auth.user.uname, 'TestUp');
    assert.equal(confirmed.auth.user.face, 'https://i0.hdslb.com/bfs/face/test.jpg');
    assert.equal(confirmed.auth.user.vipLabel, '年度大会员');
    assert.doesNotMatch(JSON.stringify(confirmed.auth), /secret_sess_token_123456/);

    // Cookie functions isolate high_res and ai_subtitle independently
    await auth.updateSettings({ highRes: false, aiSubtitle: true });
    assert.equal(auth.getEffectiveCookie('high_res'), '');
    assert.match(auth.getEffectiveCookie('ai_subtitle'), /SESSDATA=secret_sess_token_123456/);

    // Persistence reloads credentials and toggles on new manager instance
    const reloaded = createAuthManager({ persistPath, envCookieFn: () => '', fetcher: mockFetcher });
    await reloaded.load();
    assert.equal(reloaded.getPublicStatus().loggedIn, true);
    assert.equal(reloaded.getPublicStatus().cookieFunctions.highRes, false);
    assert.equal(reloaded.getPublicStatus().cookieFunctions.aiSubtitle, true);

    // Manual override validation & PipePipe EXPIRY_THRESHOLD = 2 on soft verify
    await assert.rejects(
      () => reloaded.setManualCookie('bili_jct=only_csrf'),
      /缺少有效 SESSDATA/
    );
    await reloaded.setManualCookie('SESSDATA=manual_tok_789', { overrideEnabled: true, verify: true });
    assert.equal(reloaded.getPublicStatus().source, 'override');
    assert.match(reloaded.getEffectiveCookie('ai_subtitle'), /SESSDATA=manual_tok_789/);

    navValid = false;
    const miss1 = await reloaded.verifySession({ force: false });
    assert.equal(miss1.verified, false);
    assert.equal(miss1.expired, false);
    assert.equal(reloaded.getPublicStatus().loggedIn, true);

    const miss2 = await reloaded.verifySession({ force: false });
    assert.equal(miss2.verified, false);
    assert.equal(miss2.expired, true);
    assert.equal(reloaded.getPublicStatus().loggedIn, true); // falls back from cleared override to QR cookie

    const forced = await reloaded.verifySession({ force: true });
    assert.equal(forced.expired, true);
    assert.equal(reloaded.getPublicStatus().loggedIn, false);

    // Logout clears state
    navValid = true;
    await reloaded.setManualCookie('SESSDATA=tok_abc', { overrideEnabled: false, verify: true });
    assert.equal(reloaded.getPublicStatus().loggedIn, true);
    await reloaded.logout();
    assert.equal(reloaded.getPublicStatus().loggedIn, false);
    assert.equal(reloaded.getEffectiveCookie('ai_subtitle'), '');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

function encryptChromiumForTest(
  plain,
  { hostKey, password = 'peanuts', prefix = 'v10', iterations = 1, masterKey = null }
) {
  const hostHash = crypto.createHash('sha256').update(hostKey).digest();
  const payload = Buffer.concat([hostHash, Buffer.from(plain)]);
  if (masterKey) {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, nonce);
    const enc = Buffer.concat([cipher.update(payload), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from(prefix), nonce, enc, tag]);
  }
  const key = crypto.pbkdf2Sync(password, 'saltysalt', iterations, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  const body = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([Buffer.from(prefix), body]);
}


test('decryptChromiumValue handles v10/v11 across Linux, macOS (1003 iter), and Windows (AES-GCM)', () => {
  const v10 = encryptChromiumForTest('sess-value', { hostKey: '.bilibili.com' });
  assert.equal(decryptChromiumValue(v10, { hostKey: '.bilibili.com', dbVersion: 24 }), 'sess-value');
  assert.equal(decryptChromiumValue(v10, { hostKey: '.example.com', dbVersion: 24 }), null);

  const v11 = encryptChromiumForTest('jct-value', { hostKey: '.bilibili.com', password: 'keyring-secret', prefix: 'v11' });
  assert.equal(decryptChromiumValue(v11, { hostKey: '.bilibili.com', dbVersion: 24, keyringPassword: 'keyring-secret' }), 'jct-value');
  assert.equal(decryptChromiumValue(v11, { hostKey: '.bilibili.com', dbVersion: 24, keyringPassword: 'wrong' }), null);

  const macV10 = encryptChromiumForTest('mac-sess', { hostKey: '.bilibili.com', password: 'mac-keychain-pass', prefix: 'v10', iterations: 1003 });
  assert.equal(
    decryptChromiumValue(macV10, { hostKey: '.bilibili.com', dbVersion: 24, keyringPassword: 'mac-keychain-pass', platform: 'darwin' }),
    'mac-sess'
  );
  assert.equal(
    decryptChromiumValue(macV10, { hostKey: '.bilibili.com', dbVersion: 24, keyringPassword: 'wrong', platform: 'darwin' }),
    null
  );

  const winKey = crypto.randomBytes(32);
  const winV10 = encryptChromiumForTest('win-sess', { hostKey: '.bilibili.com', prefix: 'v10', masterKey: winKey });
  assert.equal(
    decryptChromiumValue(winV10, { hostKey: '.bilibili.com', dbVersion: 24, platform: 'win32', masterKey: winKey }),
    'win-sess'
  );
  assert.equal(
    decryptChromiumValue(Buffer.from('v20xxxxxxxxxxxxxxx'), { hostKey: '.bilibili.com', dbVersion: 24, platform: 'win32', masterKey: winKey }),
    null
  );
});

test('browser cookie import reads only Bilibili login cookies from Firefox and Chromium profiles', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-browser-home-'));
  try {
    const ffRoot = path.join(home, '.config/mozilla/firefox');
    await fs.mkdir(path.join(ffRoot, 'abc.default-release'), { recursive: true });
    await fs.writeFile(path.join(ffRoot, 'profiles.ini'), '[Profile0]\nName=default-release\nIsRelative=1\nPath=abc.default-release\n');
    const ff = new DatabaseSync(path.join(ffRoot, 'abc.default-release', 'cookies.sqlite'));
    ff.exec('CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, expiry INTEGER, lastAccessed INTEGER)');
    const future = Math.floor(Date.now() / 1000) + 86400;
    const ins = ff.prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?, ?)');
    ins.run('SESSDATA', 'ff-sess', '.bilibili.com', future, 2);
    ins.run('bili_jct', 'ff-jct', '.bilibili.com', future, 2);
    ins.run('DedeUserID', '42', '.bilibili.com', future, 2);
    ins.run('SESSDATA', 'other-site', '.example.com', future, 3);
    ins.run('buvid3', 'not-auth', '.bilibili.com', future, 2);
    ff.close();

    const crDir = path.join(home, '.config/chromium/Default');
    await fs.mkdir(crDir, { recursive: true });
    const cr = new DatabaseSync(path.join(crDir, 'Cookies'));
    cr.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');");
    cr.exec('CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, expires_utc INTEGER, last_access_utc INTEGER)');
    const crIns = cr.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)');
    crIns.run('SESSDATA', '', encryptChromiumForTest('cr-sess', { hostKey: '.bilibili.com' }), '.bilibili.com', 13456060814355779n, 13406060814355779n);
    crIns.run('bili_jct', '', encryptChromiumForTest('cr-jct', { hostKey: '.bilibili.com', password: 'kr', prefix: 'v11' }), '.bilibili.com', 0, 1);
    crIns.run('SESSDATA', '', encryptChromiumForTest('cn-sess', { hostKey: '.bilibili.cn' }), '.bilibili.cn', 0, 1);
    crIns.run('SESSDATA', '', encryptChromiumForTest('fake', { hostKey: '.notbilibili.cn.evil' }), '.notbilibili.cn.evil', 0, 1);
    cr.close();

    // Chrome-like profile: the session only exists under .bilibili.cn / .biligame.com, not .bilibili.com
    const chDir = path.join(home, '.config/google-chrome/Default');
    await fs.mkdir(chDir, { recursive: true });
    const ch = new DatabaseSync(path.join(chDir, 'Cookies'));
    ch.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');");
    ch.exec('CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, expires_utc INTEGER, last_access_utc INTEGER)');
    const chIns = ch.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)');
    chIns.run('SESSDATA', '', encryptChromiumForTest('game-sess', { hostKey: '.biligame.com' }), '.biligame.com', 0, 1);
    chIns.run('SESSDATA', '', encryptChromiumForTest('cn-only', { hostKey: '.bilibili.cn' }), '.bilibili.cn', 0, 1);
    ch.close();

    const sources = await listBrowserCookieSources({ home, platform: 'linux' });
    assert.deepEqual(sources.map((s) => [s.browser, s.hasBiliLogin]), [['firefox', true], ['chromium', true], ['chrome', true]]);
    assert.deepEqual(await readBilibiliCookieCandidates(sources[2]), ['SESSDATA=cn-only', 'SESSDATA=game-sess']);

    assert.deepEqual(await readBilibiliCookieCandidates(sources[0]), ['SESSDATA=ff-sess; bili_jct=ff-jct; DedeUserID=42']);
    assert.deepEqual(
      await readBilibiliCookieCandidates(sources[1], { keyringLookup: async () => 'kr' }),
      ['SESSDATA=cr-sess; bili_jct=cr-jct', 'SESSDATA=cn-sess']
    );
    // macOS fixtures: Firefox + Chrome (v10, 1003 iterations via Keychain)
    const macFfRoot = path.join(home, 'Library/Application Support/Firefox');
    await fs.mkdir(path.join(macFfRoot, 'mac.default'), { recursive: true });
    await fs.writeFile(path.join(macFfRoot, 'profiles.ini'), '[Profile0]\nName=mac-ff\nIsRelative=1\nPath=mac.default\n');
    const macFf = new DatabaseSync(path.join(macFfRoot, 'mac.default', 'cookies.sqlite'));
    macFf.exec('CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, expiry INTEGER, lastAccessed INTEGER)');
    macFf.prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?, ?)').run('SESSDATA', 'mac-ff-sess', '.bilibili.com', future, 2);
    macFf.close();

    const macChromeDir = path.join(home, 'Library/Application Support/Google/Chrome/Default');
    await fs.mkdir(macChromeDir, { recursive: true });
    const macChrome = new DatabaseSync(path.join(macChromeDir, 'Cookies'));
    macChrome.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');");
    macChrome.exec('CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, expires_utc INTEGER, last_access_utc INTEGER)');
    macChrome.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)').run(
      'SESSDATA',
      '',
      encryptChromiumForTest('mac-cr-sess', { hostKey: '.bilibili.com', password: 'mac-kr', prefix: 'v10', iterations: 1003 }),
      '.bilibili.com',
      0,
      1
    );
    macChrome.close();

    const macSources = await listBrowserCookieSources({ home, platform: 'darwin' });
    assert.deepEqual(macSources.map((s) => [s.browser, s.hasBiliLogin]), [['firefox', true], ['chrome', true]]);
    assert.deepEqual(await readBilibiliCookieCandidates(macSources[0]), ['SESSDATA=mac-ff-sess']);
    assert.deepEqual(
      await readBilibiliCookieCandidates(macSources[1], { keyringLookup: async () => 'mac-kr' }),
      ['SESSDATA=mac-cr-sess']
    );

    // Windows fixtures: Firefox + Edge (Network/Cookies AES-GCM + Local State DPAPI) + Chrome v20 App-Bound error
    const winEnv = {
      APPDATA: path.join(home, 'AppData/Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData/Local'),
    };
    const winFfRoot = path.join(winEnv.APPDATA, 'Mozilla/Firefox');
    await fs.mkdir(path.join(winFfRoot, 'win.default'), { recursive: true });
    await fs.writeFile(path.join(winFfRoot, 'profiles.ini'), '[Profile0]\nName=win-ff\nIsRelative=1\nPath=win.default\n');
    const winFf = new DatabaseSync(path.join(winFfRoot, 'win.default', 'cookies.sqlite'));
    winFf.exec('CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, expiry INTEGER, lastAccessed INTEGER)');
    winFf.prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?, ?)').run('SESSDATA', 'win-ff-sess', '.bilibili.com', future, 2);
    winFf.close();

    const winMasterKey = crypto.randomBytes(32);
    const wrappedDpapiBlob = Buffer.from('wrapped-win-key');
    const winEdgeRoot = path.join(winEnv.LOCALAPPDATA, 'Microsoft/Edge/User Data');
    await fs.mkdir(path.join(winEdgeRoot, 'Default/Network'), { recursive: true });
    await fs.writeFile(
      path.join(winEdgeRoot, 'Local State'),
      JSON.stringify({ os_crypt: { encrypted_key: Buffer.concat([Buffer.from('DPAPI'), wrappedDpapiBlob]).toString('base64') } })
    );
    const winEdge = new DatabaseSync(path.join(winEdgeRoot, 'Default/Network/Cookies'));
    winEdge.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');");
    winEdge.exec('CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, expires_utc INTEGER, last_access_utc INTEGER)');
    winEdge.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)').run(
      'SESSDATA',
      '',
      encryptChromiumForTest('win-edge-sess', { hostKey: '.bilibili.com', prefix: 'v10', masterKey: winMasterKey }),
      '.bilibili.com',
      0,
      1
    );
    winEdge.close();

    const winChromeRoot = path.join(winEnv.LOCALAPPDATA, 'Google/Chrome/User Data');
    await fs.mkdir(path.join(winChromeRoot, 'Default/Network'), { recursive: true });
    const winChrome = new DatabaseSync(path.join(winChromeRoot, 'Default/Network/Cookies'));
    winChrome.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');");
    winChrome.exec('CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, expires_utc INTEGER, last_access_utc INTEGER)');
    winChrome.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?)').run(
      'SESSDATA',
      '',
      Buffer.from('v20' + 'x'.repeat(40)),
      '.bilibili.com',
      0,
      1
    );
    winChrome.close();

    const winSources = await listBrowserCookieSources({ home, platform: 'win32', env: winEnv });
    assert.deepEqual(winSources.map((s) => [s.browser, s.hasBiliLogin]), [['firefox', true], ['chrome', true], ['edge', true]]);
    assert.deepEqual(await readBilibiliCookieCandidates(winSources[0]), ['SESSDATA=win-ff-sess']);
    assert.deepEqual(
      await readBilibiliCookieCandidates(winSources[2], {
        dpapiUnprotect: async (buf) => (buf.equals(wrappedDpapiBlob) ? winMasterKey : null),
      }),
      ['SESSDATA=win-edge-sess']
    );
    await assert.rejects(
      () => readBilibiliCookieCandidates(winSources[1]),
      /App-Bound/
    );
    assert.deepEqual(await listBrowserCookieSources({ home, platform: 'freebsd' }), []);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
