import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { handleStreamProxy } from '../src/web/streamProxy.js';

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, upstream, paths = ['/primary']) {
  const requests = [];
  const cdn = await listen(t, (req, res) => {
    requests.push([req.url, req.headers.range, req.headers['if-range']]);
    upstream(req, res, requests.length);
  });
  const stream = { candidateUrls: paths.map(path => cdn + path) };
  const session = { audioStreams: [stream] };
  const url = await listen(t, (req, res) => {
    handleStreamProxy(req, res, session, 'a', 0).catch(() => res.destroy());
  });
  return { url, requests };
}

function segment(res, start, body, etag = '"audio"') {
  res.writeHead(206, {
    'Content-Range': `bytes ${start}-9/12`,
    'Content-Length': 10 - start,
    'Connection': 'close',
    ETag: etag,
  });
  res.end(body);
}

const headers = { Range: 'bytes=2-9' };

test('a broken audio response resumes from the first missing byte and retains the original range', async t => {
  const { url, requests } = await setup(t, (_req, res, call) => {
    if (call === 1) segment(res, 2, '23');
    else if (call === 2) segment(res, 4, '456', '"after-prefix"');
    else segment(res, 7, '789', '"after-prefix"');
  });
  const response = await fetch(url, { headers });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), 'bytes 2-9/12');
  assert.equal(response.headers.get('content-length'), '8');
  assert.equal(await response.text(), '23456789');
  assert.deepEqual(requests, [
    ['/primary', 'bytes=2-9', undefined],
    ['/primary', 'bytes=4-9', undefined],
    ['/primary', 'bytes=7-9', undefined],
  ]);
});

test('a caller-provided If-Range still requires the original ETag when resuming', async t => {
  const { url, requests } = await setup(t, (req, res, call) => {
    if (call === 1) segment(res, 2, '234');
    else if (req.url === '/primary') segment(res, 5, 'wrong', '"changed"');
    else segment(res, 5, '56789');
  }, ['/primary', '/mirror']);
  const response = await fetch(url, { headers: { ...headers, 'If-Range': '"audio"' } });
  assert.equal(await response.text(), '23456789');
  assert.equal(requests.length, 3);
  for (const [, , tag] of requests) assert.equal(tag, '"audio"');
});

test('continuation rejects full, overlapping and changed responses before using a matching mirror', async t => {
  const { url, requests } = await setup(t, (req, res, call) => {
    if (call === 1) segment(res, 2, '234');
    else if (req.url === '/primary') res.end('0123456789ab');
    else if (req.url === '/overlap') segment(res, 4, '456789');
    else if (req.url === '/changed') segment(res, 5, 'wrong', '"other"');
    else segment(res, 5, '56789');
  }, ['/primary', '/overlap', '/changed', '/mirror']);
  const response = await fetch(url, { headers });
  assert.equal(await response.text(), '23456789');
  assert.equal(requests.length, 5);
  for (const [, range] of requests.slice(1)) assert.equal(range, 'bytes=5-9');
});

test('a repeatedly truncated stream fails after bounded retries without claiming success', async t => {
  const { url, requests } = await setup(t, (_req, res, call) => segment(res, call + 1, 'x'));
  await assert.rejects(async () => (await fetch(url, { headers })).text());
  assert.equal(requests.length, 4);
});

test('HEAD and uninterrupted GET requests do not trigger extra downloads', async t => {
  const { url, requests } = await setup(t, (_req, res) => segment(res, 2, '23456789'));
  const head = await fetch(url, { method: 'HEAD', headers });
  assert.equal(head.status, 206);
  assert.equal(await head.text(), '');
  assert.equal(await (await fetch(url, { headers })).text(), '23456789');
  assert.equal(requests.length, 2);
});

test('seeking away aborts the ongoing upstream download without requesting a continuation', { timeout: 3000 }, async t => {
  let closed;
  const disconnected = new Promise(resolve => { closed = resolve; });
  const { url, requests } = await setup(t, (_req, res) => {
    res.on('close', closed);
    res.writeHead(206, { 'Content-Range': 'bytes 2-9/12', 'Content-Length': 8 });
    res.write('23');
  });
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  await response.body.getReader().read();
  controller.abort();
  await disconnected;
  assert.equal(requests.length, 1);
});
