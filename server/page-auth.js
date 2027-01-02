// The browser page's sign-in: a code the page shows, and the claim that
// trades the page's secret value for the daemon's long-lived secret.
//
// The page makes a random 32-byte value S and shows the first 16 Crockford
// characters of SHA-256(S), grouped ABCD-EFGH-IJKL-MNOP. `dtmux allow` reads
// that code from the terminal and writes it, with the time, to a file only
// the owner can read. The page then sends S. This module checks S against
// that file. The code itself is not enough: redeeming needs S.
//
// The alphabet, the encoding and the grouping live in public/page-code.js,
// which the page imports too.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { CODE_CHARS, crockfordEncode, normalizeCode } from '../public/page-code.js';
import { STATE_DIR, ensureStateDir } from './paths.js';

export { CODE_CHARS, crockfordEncode, formatCode, normalizeCode } from '../public/page-code.js';

export const S_BYTES = 32;
export const CODE_TTL_MS = 120_000;
export const SECRET_HEX = /^[0-9a-f]{64}$/;
const CLAIM_BODY_MS = 2000;

export const secretFile = () => path.join(STATE_DIR, 'page-secret');
export const codeFile = () => path.join(STATE_DIR, 'page-code');

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0 } = fs.constants;
const CODE_FILE_MAX = 256;

// The code for a 32-byte S, as 16 Crockford characters, or null.
export function codeFromS(s) {
  if (!Buffer.isBuffer(s) || s.length !== S_BYTES) return null;
  return crockfordEncode(createHash('sha256').update(s).digest().subarray(0, 10));
}

// Constant-time equality for two secrets of the same length. A length
// mismatch is false and does not call timingSafeEqual.
export function sameSecret(a, b) {
  const left = Buffer.isBuffer(a) ? a : Buffer.from(String(a));
  const right = Buffer.isBuffer(b) ? b : Buffer.from(String(b));
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function sameCode(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === CODE_CHARS && right.length === CODE_CHARS && timingSafeEqual(left, right);
}

// The body `dtmux allow` writes: the canonical code and the time it was typed.
export function codeFileBody(code, at) {
  const raw = normalizeCode(code);
  if (!raw || !Number.isInteger(at)) return null;
  return `${JSON.stringify({ code: raw, at })}\n`;
}

// Write beside the target, then rename over it, so a reader sees either the
// previous file or the new one, never half of a replacement.
function writePrivateAtomic(file, body) {
  if (path.dirname(file) === STATE_DIR) ensureStateDir();
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(8).toString('hex')}`);
  const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(fd, body);
    fs.fchmodSync(fd, 0o600);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

export function writeCodeFile(file, code, at = Date.now()) {
  const body = codeFileBody(code, at);
  if (!body) throw new Error('invalid code file');
  writePrivateAtomic(file, body);
}

function readCodeFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    if (st.mode & 0o077) return null;
    if (st.size <= 0 || st.size > CODE_FILE_MAX) return null;
    const buf = Buffer.alloc(st.size);
    fs.readSync(fd, buf, 0, st.size, 0);
    return buf.toString('utf8');
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function parseCodeFile(text) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const code = normalizeCode(obj.code);
  if (!code || !Number.isInteger(obj.at)) return null;
  return { code, at: obj.at };
}

function forgetCodeFile(file) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

// Checks S against the pending code file.
//   ok        S matches. The file is removed only if it still holds that
//             code and that time; a newer code written meanwhile stays.
//   mismatch  a pending code is there, and S does not match it; the file stays
//   expired   the file was too old, or dated in the future, and is gone
//   bad-s     S is not 32 bytes; the file stays
//   none      no usable pending code
// Only `mismatch` is a guess against a pending code.
// `afterRead` is a test seam: it runs after a match and before the unlink.
export function claimCodeFile(file, s, now = Date.now(), afterRead = null) {
  const text = readCodeFile(file);
  if (text == null) return 'none';
  const rec = parseCodeFile(text);
  if (!rec) return 'none';
  if (rec.at > now || now - rec.at >= CODE_TTL_MS) {
    forgetCodeFile(file);
    return 'expired';
  }
  if (!Buffer.isBuffer(s) || s.length !== S_BYTES) return 'bad-s';
  const got = codeFromS(s);
  if (!sameCode(got, rec.code)) return 'mismatch';
  if (typeof afterRead === 'function') afterRead();
  const again = readCodeFile(file);
  const next = again == null ? null : parseCodeFile(again);
  if (next && sameCode(next.code, rec.code) && next.at === rec.at) {
    return forgetCodeFile(file) ? 'ok' : 'none';
  }
  return 'ok';
}

function readPrivateText(file, max) {
  let fd;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    if (st.mode & 0o077) return null;
    if (st.size <= 0 || st.size > max) return null;
    const buf = Buffer.alloc(st.size);
    fs.readSync(fd, buf, 0, st.size, 0);
    return buf.toString('utf8');
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

// The long-lived page secret, or null if the file is missing or unusable.
export function readSecret() {
  const text = readPrivateText(secretFile(), 80);
  if (text == null) return null;
  const secret = text.trim();
  return SECRET_HEX.test(secret) ? secret : null;
}

// The page secret is kept at 0600. A file of ours that is merely too open is
// put back to that mode. Anything else unusable is replaced.
function adoptSecretMode() {
  const file = secretFile();
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return;
  }
  if (!st.isFile()) return;
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return;
  if ((st.mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
}

// Create the secret once. A later start reads the same file, so a browser
// that already has it stays signed in across restarts. An unusable file is
// replaced, and every browser then signs in again.
export function loadOrCreateSecret() {
  ensureStateDir();
  adoptSecretMode();
  const existing = readSecret();
  if (existing) return existing;
  let present = false;
  try {
    fs.lstatSync(secretFile());
    present = true;
  } catch {}
  const secret = randomBytes(32).toString('hex');
  writePrivateAtomic(secretFile(), `${secret}\n`);
  if (present) console.log(`replaced unusable page secret ${secretFile()}`);
  return secret;
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => {
        req.destroy();
        reject(new Error('timeout'));
      });
    }, CLAIM_BODY_MS);
    req.on('data', (chunk) => {
      n += chunk.length;
      if (n > max) {
        finish(() => {
          req.destroy();
          reject(new Error('too big'));
        });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(() => resolve(Buffer.concat(chunks))));
    req.on('error', (err) => finish(() => reject(err)));
  });
}

function refuseClaim(res) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(403, { 'Cache-Control': 'no-store' }).end('no');
}

// The page posts S here. A match returns the long-lived secret. Every other
// outcome is the same refusal, so a caller learns nothing from the answer.
export async function answerClaim(req, res, secret) {
  try {
    let s = Buffer.alloc(0);
    try {
      const obj = JSON.parse((await readBody(req, 1024)).toString('utf8'));
      if (typeof obj?.s === 'string') s = Buffer.from(obj.s, 'base64');
    } catch {}
    const result = claimCodeFile(codeFile(), s);
    if (result === 'ok') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ secret }));
      return;
    }
    refuseClaim(res);
  } catch {
    refuseClaim(res);
  }
}
