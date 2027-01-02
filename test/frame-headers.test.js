import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HEALTH_PATH, startServer } from '../server/app.js';

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
  });
}

function assertFrameHeaders(headers, where) {
  assert.equal(headers['x-frame-options'], 'DENY', where);
  assert.equal(headers['content-security-policy'], "frame-ancestors 'none'", where);
}

test('every HTTP reply refuses to be framed: the page, an asset, health, a missing file, and a bad Host', async (t) => {
  const { server, wss } = await startServer({ port: 0 });
  t.after(async () => {
    wss.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();

  const page = await get(port, '/');
  assert.equal(page.status, 200);
  assertFrameHeaders(page.headers, 'page');

  const asset = await get(port, '/favicon.svg');
  assert.equal(asset.status, 200);
  assertFrameHeaders(asset.headers, 'asset');

  const health = await get(port, HEALTH_PATH);
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.body).app, 'dtmux');
  assertFrameHeaders(health.headers, 'health');

  const missing = await get(port, '/no-such-file');
  assert.equal(missing.status, 404);
  assertFrameHeaders(missing.headers, 'missing');

  const rebound = await get(port, '/', { Host: 'evil.example.com' });
  assert.equal(rebound.status, 403);
  assertFrameHeaders(rebound.headers, 'forbidden');
});
