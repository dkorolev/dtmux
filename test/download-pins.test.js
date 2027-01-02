import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALPINE_SHA256,
  GH_SHA256,
  GH_VERSION,
  NODE_SHA256,
  NODE_VERSION,
  assertSha256,
  checkContainerfile,
  installGhScript,
  nodePin,
  sha256File,
} from '../server/download-pins.js';

test('a download is accepted only when its SHA-256 matches the pin', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-pin-'));
  const file = path.join(dir, 'blob');
  try {
    fs.writeFileSync(file, 'pinned bytes');
    const sum = sha256File(file);
    assert.match(sum, /^[0-9a-f]{64}$/);
    assertSha256(file, sum);
    fs.writeFileSync(file, 'other bytes');
    assert.throws(() => assertSha256(file, sum), /expected/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Node, gh, and the check image each have a version and a SHA-256 pin', () => {
  assert.equal(NODE_VERSION, 'v25.5.0');
  assert.deepEqual(Object.keys(NODE_SHA256).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']);
  for (const sum of Object.values(NODE_SHA256)) assert.match(sum, /^[0-9a-f]{64}$/);
  assert.equal(nodePin('darwin', 'arm64').sha256, NODE_SHA256['darwin-arm64']);
  assert.equal(nodePin('win32', 'x64'), null);

  assert.equal(GH_VERSION, '2.108.0');
  assert.match(GH_SHA256.amd64, /^[0-9a-f]{64}$/);
  assert.match(GH_SHA256.arm64, /^[0-9a-f]{64}$/);
  const script = installGhScript();
  assert.match(script, /v=2\.108\.0/);
  assert.match(script, new RegExp(GH_SHA256.amd64));
  assert.match(script, new RegExp(GH_SHA256.arm64));
  assert.match(script, /sha256sum --status --check/);
  assert.equal(script.includes('releases/latest'), false);

  assert.match(ALPINE_SHA256, /^[0-9a-f]{64}$/);
  assert.equal(
    checkContainerfile(),
    `FROM alpine:3.24@sha256:${ALPINE_SHA256}\nRUN apk add --no-cache github-cli\n`,
  );
  assert.equal(checkContainerfile().includes('github-cli='), false);
});
