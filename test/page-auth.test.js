import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crockfordEncode, formatCode, normalizeCode } from '../public/page-code.js';
import {
  CODE_TTL_MS,
  claimCodeFile,
  codeFromS,
  sameSecret,
  writeCodeFile,
} from '../server/page-auth.js';

const S = Buffer.alloc(32, 7);
const S_CODE = '9ER6Z3JE79VHBMG1';
const ZERO = Buffer.alloc(32, 0);
const ZERO_CODE = 'CSM7NBFRCAYQEV4F';

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-auth-'));
  return { dir, file: path.join(dir, 'code.json') };
}

test('Crockford encoding of ten bytes matches a fixed vector', () => {
  assert.equal(crockfordEncode(Uint8Array.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99])), '008J4CT4ANK7F24S');
  assert.equal(crockfordEncode(Buffer.alloc(10, 0)), '0000000000000000');
  assert.equal(crockfordEncode(Buffer.from('0123456789', 'hex')), null);
});

test('Crockford encoding and the code from S use the first 80 bits of SHA-256', () => {
  assert.equal(crockfordEncode(Buffer.from('4bb06f8e4e3a7715d201', 'hex')), S_CODE);
  assert.equal(codeFromS(S), S_CODE);
  assert.equal(codeFromS(ZERO), ZERO_CODE);
  assert.equal(codeFromS(Buffer.alloc(31, 7)), null);
  assert.equal(formatCode(S_CODE), '9ER6-Z3JE-79VH-BMG1');
});

test('normalizeCode accepts the grouped form and the Crockford aliases', () => {
  assert.equal(normalizeCode('9er6-z3je-79vh-bmg1'), S_CODE);
  assert.equal(normalizeCode('9ER6 Z3JE 79VH BMG1'), S_CODE);
  assert.equal(normalizeCode('OOOO-IIII-LLLL-0000'), '0000111111110000');
  assert.equal(normalizeCode('9ER6-Z3JE-79VH-BMGU'), null, 'U is not a Crockford character');
  assert.equal(normalizeCode('9ER6-Z3JE-79VH'), null);
  assert.equal(normalizeCode(null), null);
});

test('a matching S claims the code once and removes the file', () => {
  const { dir, file } = tempFile();
  try {
    writeCodeFile(file, formatCode(S_CODE), 1000);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir), ['code.json']);
    assert.equal(claimCodeFile(file, S, 1001), 'ok');
    assert.equal(fs.existsSync(file), false);
    assert.equal(claimCodeFile(file, S, 1002), 'none');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a second write replaces the code file and leaves no temporary beside it', () => {
  const { dir, file } = tempFile();
  try {
    writeCodeFile(file, S_CODE, 1000);
    writeCodeFile(file, ZERO_CODE, 2000);
    assert.deepEqual(fs.readdirSync(dir), ['code.json']);
    assert.equal(claimCodeFile(file, S, 2001), 'mismatch');
    assert.equal(claimCodeFile(file, ZERO, 2002), 'ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a wrong S leaves the code file, and the right S still claims it', () => {
  const { dir, file } = tempFile();
  try {
    writeCodeFile(file, S_CODE, 1000);
    assert.equal(claimCodeFile(file, ZERO, 1001), 'mismatch');
    assert.equal(fs.existsSync(file), true);
    assert.equal(claimCodeFile(file, Buffer.alloc(16, 7), 1002), 'bad-s');
    assert.equal(fs.existsSync(file), true);
    assert.equal(claimCodeFile(file, S, 1003), 'ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a code expires at two minutes and is removed', () => {
  const { dir, file } = tempFile();
  try {
    writeCodeFile(file, S_CODE, 1000);
    assert.equal(claimCodeFile(file, S, 1000 + CODE_TTL_MS), 'expired');
    assert.equal(fs.existsSync(file), false);
    writeCodeFile(file, S_CODE, 5000);
    assert.equal(claimCodeFile(file, S, 4999), 'expired', 'a code dated in the future is refused');
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a symlink or a group-readable code file is refused and left in place', () => {
  const { dir, file } = tempFile();
  const target = path.join(dir, 'real.json');
  try {
    writeCodeFile(target, S_CODE, 1000);
    fs.symlinkSync(target, file);
    assert.equal(claimCodeFile(file, S, 1001), 'none');
    assert.equal(fs.existsSync(target), true);
    fs.unlinkSync(file);
    writeCodeFile(file, S_CODE, 1000);
    fs.chmodSync(file, 0o640);
    assert.equal(claimCodeFile(file, S, 1001), 'none');
    assert.equal(fs.existsSync(file), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a match leaves a code that replaced the one that was read', () => {
  const { dir, file } = tempFile();
  try {
    writeCodeFile(file, S_CODE, 1000);
    assert.equal(claimCodeFile(file, S, 1001, () => writeCodeFile(file, ZERO_CODE, 2000)), 'ok');
    assert.equal(fs.existsSync(file), true);
    assert.equal(claimCodeFile(file, ZERO, 2001), 'ok');
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sameSecret compares equal secrets and rejects a different length', () => {
  assert.equal(sameSecret('abc', 'abc'), true);
  assert.equal(sameSecret('abc', 'abd'), false);
  assert.equal(sameSecret('abc', 'ab'), false);
  assert.equal(sameSecret('', ''), false);
});
