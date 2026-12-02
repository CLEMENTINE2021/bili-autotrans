import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { getLanUrls, isWildcardHost, resolveLauncherHost } from '../src/launcher.js';
import { createAppServer } from '../src/server.js';

function request(port, hostHeader) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/models', method: 'GET', headers: { Host: hostHeader } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('a loopback-only server rejects requests addressed to another host name (DNS rebinding)', async () => {
  const server = createAppServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    assert.equal(await request(port, `127.0.0.1:${port}`), 200);
    assert.equal(await request(port, `localhost:${port}`), 200);
    assert.equal(await request(port, `[::1]:${port}`), 200);
    assert.equal(await request(port, `attacker.example:${port}`), 421);
    assert.equal(await request(port, 'localhost.attacker.example'), 421);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('launcher defaults to personal loopback mode and switches to 0.0.0.0 with --server', () => {
  assert.equal(resolveLauncherHost([], {}), '127.0.0.1');
  assert.equal(resolveLauncherHost([], { HOST: '192.168.1.10' }), '192.168.1.10');
  assert.equal(resolveLauncherHost(['--server'], {}), '0.0.0.0');
  assert.equal(resolveLauncherHost(['--server'], { HOST: '127.0.0.1' }), '0.0.0.0');
  assert.equal(resolveLauncherHost(['--server', '--host=10.0.0.5'], {}), '10.0.0.5');
  assert.equal(isWildcardHost('0.0.0.0'), true);
  assert.equal(isWildcardHost('127.0.0.1'), false);
  assert.deepEqual(
    getLanUrls(3100, {
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      eth0: [
        { address: '192.168.1.88', family: 'IPv4', internal: false },
        { address: 'fe80::1', family: 'IPv6', internal: false },
      ],
    }),
    ['http://192.168.1.88:3100']
  );
});
