// Signs a sandbox's coding agents in as us (see sandbox.js): what to write
// there, taken from this computer. Whoever works in the sandbox can read it.
//
// Codex and Grok renew a login with a refresh token that works once. Were a
// copy to use it, this computer would be signed out. So it stays here: what is
// sent works until it runs out, hours or days later, and cannot be renewed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const problem = (text) => new Error(text);
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

// Unix ms at which a JWT ends, or null.
export function jwtEnd(token) {
  try {
    const { exp } = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

// `file` or `file:NAME`: the whole file, or the value of NAME= in it.
export function readToken(where, home = os.homedir()) {
  const m = /^(.*?)(?::([A-Za-z_]\w*))?$/.exec(where);
  const file = m[1].startsWith('~/') ? path.join(home, m[1].slice(2)) : m[1];
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw problem(`Claude: cannot read ${m[1]}.`);
  }
  if (!m[2]) return text.trim();
  const line = text.split('\n').map((l) => l.trim().replace(/^export\s+/, '')).filter((l) => l.startsWith(`${m[2]}=`)).pop();
  if (!line) throw problem(`Claude: there is no ${m[2]} in ${m[1]}.`);
  return line.slice(m[2].length + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
}

function claude(remote, { home }) {
  if (!remote.claudeToken) throw problem('Claude: make a token for sandboxes with `claude setup-token`, and name its file as claudeToken in ~/.dtmux.yaml.');
  const token = readToken(remote.claudeToken, home);
  if (!/^sk-ant-[\w-]+$/.test(token)) throw problem(`Claude: what ${remote.claudeToken} has is not a token (sk-ant-…).`);
  return {
    env: { [token.startsWith('sk-ant-oat') ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'ANTHROPIC_API_KEY']: token },
    files: { '.claude.json': JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark' }) },
  };
}

function codex(remote, { home, now, ends }) {
  const auth = readJson(path.join(home, '.codex/auth.json'));
  if (!auth) throw problem('Codex: this computer is not signed in. Run `codex login` first.');
  if (auth.OPENAI_API_KEY && !auth.tokens) return { files: { '.codex/auth.json': JSON.stringify({ OPENAI_API_KEY: auth.OPENAI_API_KEY }) } };
  const end = jwtEnd(auth.tokens?.access_token);
  if (!end || end < ends) throw problem(`Codex: its login on this computer ${end && end > now ? 'runs out before the sandbox does' : 'has run out'}. Use codex here once, which renews it, then try again.`);
  return { files: { '.codex/auth.json': JSON.stringify({ ...auth, tokens: { ...auth.tokens, refresh_token: '' }, last_refresh: new Date(now).toISOString() }) } };
}

// Grok Build since 2.0 signs in with the account it has in common with Cursor,
// and takes no login of the Grok before it, which may be in the same file.
const GROK = 'cursor::session';
async function grok(remote, { home, now, ends, renew }) {
  const read = () => readJson(path.join(home, '.grok/auth.json'))?.[GROK];
  if (!read()) throw problem('Grok Build: this computer is not signed in to Grok Build 2. Run `grok login` with that version first.');
  if (!(Date.parse(read().expires_at) >= ends)) await renew(); // grok itself renews it here, when it is asked something
  const { refresh_token: _, ...login } = read() ?? {};
  const end = Date.parse(login.expires_at);
  if (!(end > now)) throw problem('Grok Build: its login on this computer has run out. Run `grok login`, then try again.');
  return { files: { '.grok/auth.json': JSON.stringify({ [GROK]: login }) }, until: end < ends ? end : null };
}

const renewGrok = (home) =>
  new Promise((resolve) => {
    const own = path.join(home, '.grok/bin/grok');
    execFile(fs.existsSync(own) ? own : 'grok', ['models'], { timeout: 30000 }, () => resolve());
  });

export const SIGNINS = { claude: { label: 'Claude', load: claude }, codex: { label: 'Codex', load: codex }, grok: { label: 'Grok Build', load: grok } };

// What signs these in: { files: { path: text }, env, until: [sentences] }.
export async function signinsFor(names, remote, ends, { home = os.homedir(), now = Date.now(), renew = () => renewGrok(home) } = {}) {
  const all = { files: {}, env: {}, until: [] };
  for (const name of names) {
    const { files, env, until } = await SIGNINS[name].load(remote, { home, now, ends, renew });
    Object.assign(all.files, files);
    Object.assign(all.env, env);
    if (until) all.until.push(`${SIGNINS[name].label} is signed in for ${Math.round((until - now) / 60000)} minutes only: its login cannot be renewed there.`);
  }
  return all;
}

// Run there with that as JSON on stdin.
export const WRITE_SIGNINS = `python3 -c '
import json, os, sys
d = json.load(sys.stdin)
os.umask(0o077)
if d["env"]:
    d["files"][".sandbox/env"] = "".join("export %s=%s\\n" % e for e in d["env"].items())
    with open(os.path.expanduser("~/.bashrc"), "a") as f:
        f.write("\\n[ -f ~/.sandbox/env ] && . ~/.sandbox/env\\n")
for name, text in d["files"].items():
    path = os.path.join(os.path.expanduser("~"), name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)
'`;
