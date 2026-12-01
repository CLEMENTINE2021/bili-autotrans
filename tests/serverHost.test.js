import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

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
