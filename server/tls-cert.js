// The certificate and key a person provides for the HTTPS page. dtmux never
// requests a certificate. Reasons given here carry no path and no name: they
// go to the log and to the health check.
import fs from 'node:fs';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';

export const CERT_WARN_MS = 14 * 24 * 60 * 60 * 1000;

class CertProblem extends Error {}

function read(file, what) {
  try {
    if (!fs.statSync(file).isFile()) throw new CertProblem(`the ${what} is not a file`);
    return fs.readFileSync(file);
  } catch (err) {
    if (err instanceof CertProblem) throw err;
    throw new CertProblem(err?.code === 'ENOENT' ? `the ${what} file is missing` : `the ${what} file cannot be read`);
  }
}

// The pair, or an Error whose message is a short reason.
export function readCertPair(certPath, keyPath, host) {
  let mode;
  try {
    mode = fs.statSync(keyPath).mode;
  } catch {
    throw new CertProblem('the key file is missing');
  }
  if (mode & 0o077) throw new CertProblem('the key file is readable by group or others');
  const cert = read(certPath, 'certificate');
  const key = read(keyPath, 'key');
  let parsed;
  try {
    parsed = new X509Certificate(cert);
  } catch {
    throw new CertProblem('the certificate file holds no certificate');
  }
  try {
    tls.createSecureContext({ cert, key });
  } catch {
    throw new CertProblem('the certificate and the key do not match');
  }
  if (!parsed.checkHost(host)) throw new CertProblem('the certificate does not cover the configured name');
  const notBefore = new Date(parsed.validFrom);
  const notAfter = new Date(parsed.validTo);
  if (Number.isNaN(notBefore.getTime()) || Number.isNaN(notAfter.getTime())) throw new CertProblem('the certificate has no dates');
  return { cert, key, notBefore, notAfter };
}

// 'valid', 'early' (its first day is still ahead) or 'ended'.
export function certTime(pair, now = Date.now()) {
  if (now < pair.notBefore.getTime()) return 'early';
  if (now >= pair.notAfter.getTime()) return 'ended';
  return 'valid';
}

// What a person should hear about a pair that is in use, or null.
export function certWarning(pair, now = Date.now()) {
  const day = (date) => date.toISOString().slice(0, 10);
  const time = certTime(pair, now);
  if (time === 'early') return `the certificate is not valid before ${day(pair.notBefore)}`;
  if (time === 'ended') return `the certificate ended ${day(pair.notAfter)}`;
  if (pair.notAfter.getTime() - now <= CERT_WARN_MS) return `the certificate ends ${day(pair.notAfter)}`;
  return null;
}

// Changes whenever the file is replaced, rewritten, or given another mode.
export function fileStamp(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}:${st.mode}`;
  } catch {
    return '';
  }
}

// Keeps the pair for one HTTPS server up to date. `install(pair)` puts a pair
// in use. A replacement takes over only when it is valid now, or when the
// pair in use is not: a renewal staged early never displaces a working one.
export function watchCert({ cert, key, host, install, log = () => {}, everyMs = 2000, now = Date.now, read = readCertPair }) {
  const state = { pair: null, problem: null };
  let stamp = null;
  // Each trouble is said once, and so is its end.
  let said = null;
  const say = (line) => {
    if (line === said) return;
    log(line ?? 'the certificate is in use');
    said = line;
  };
  function look() {
    const seen = `${fileStamp(cert)}|${fileStamp(key)}`;
    if (seen !== stamp || state.problem) {
      stamp = seen;
      try {
        const next = read(cert, key, host);
        const nextTime = certTime(next, now());
        if (nextTime !== 'valid' && state.pair && certTime(state.pair, now()) === 'valid') {
          state.problem = nextTime === 'early' ? 'the new certificate is not valid yet, the one in use stays' : 'the new certificate has ended, the one in use stays';
        } else {
          if (!state.pair || !next.cert.equals(state.pair.cert) || !next.key.equals(state.pair.key)) install(next);
          state.pair = next;
          state.problem = null;
        }
      } catch (err) {
        state.problem = err instanceof CertProblem ? err.message : 'the certificate could not be put in use';
      }
    }
    const warning = state.pair ? certWarning(state.pair, now()) : null;
    say([state.pair ? null : 'off', state.problem, warning].filter(Boolean).join(': ') || null);
  }
  look();
  const timer = setInterval(look, everyMs);
  timer.unref();
  return {
    state,
    look,
    // True while a browser would get a certificate whose dates hold.
    usable: () => Boolean(state.pair) && certTime(state.pair, now()) === 'valid',
    warning: () => (state.pair ? certWarning(state.pair, now()) : null),
    stop: () => clearInterval(timer),
  };
}

// The https settings a daemon starts with. A config file with a mistake in
// it, on any line, must not take the HTTPS page away across a restart: then
// the settings of the last good start are used, as `keepHttps` left them.
export function lastingHttps({ load, file, log = () => {} }) {
  try {
    return { conf: load(), fromConfig: true };
  } catch {}
  try {
    const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof kept?.host === 'string' && Number.isInteger(kept.port) && typeof kept.cert === 'string' && typeof kept.key === 'string') {
      log('HTTPS: the config file has a mistake, the settings of the last start are used');
      return { conf: { host: kept.host, port: kept.port, cert: kept.cert, key: kept.key }, fromConfig: false };
    }
  } catch {}
  return { conf: null, fromConfig: false };
}

// Called once the daemon listens, with settings that came from a good config.
export function keepHttps({ conf, file, write }) {
  try {
    if (conf) write(file, JSON.stringify(conf) + '\n');
    else fs.unlinkSync(file);
  } catch {}
}
