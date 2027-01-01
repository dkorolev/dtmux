// The local models that dtmux uses, whether they are there, and getting those
// that are not. dtmux downloads a model only when somebody asks for it here:
// with a button in Settings, or with `dtmux models install`.
//
// Only the models named below can be asked for. They come from Ollama's own
// registry, through the Ollama of this computer, and nothing else is sent.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { RECAP_MODELS } from './session-recap.js';
import { DEFAULT_MODEL } from './watcher-ollama.js';
import { drafterNow } from './draft-command.js';

// `gb`: about how much is downloaded.
export const LOCAL_MODELS = [
  { tag: DEFAULT_MODEL, use: 'the summary of a tracked tab', gb: 0.8 },
  { tag: RECAP_MODELS[0], use: 'instructions and dtmux tab recap', gb: 6.6 },
  { tag: RECAP_MODELS[1], use: 'dtmux tab recap', gb: 3.3 },
];
export const OLLAMA_HELP = 'Ollama is not installed. Get it from https://ollama.com/download, or run: brew install ollama';

export const events = new EventEmitter();
const portOf = (env) => Number(env.DTMUX_OLLAMA_PORT ?? 11434);
const onPath = (env) => (env.PATH ?? '').split(path.delimiter).filter(Boolean).some((dir) => {
  try {
    return fs.statSync(path.join(dir, 'ollama')).isFile();
  } catch {
    return false;
  }
});
// A model is there when its manifest is, which needs no running Ollama.
function installed(tag, env) {
  const models = env.OLLAMA_MODELS || path.join(env.HOME || os.homedir(), '.ollama', 'models');
  const [name, version = 'latest'] = tag.split(':');
  return fs.existsSync(path.join(models, 'manifests', 'registry.ollama.ai', name.includes('/') ? name : `library/${name}`, version));
}

function get(port, route) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route, agent: false, timeout: 1500 }, (reply) => {
      reply.resume();
      reply.on('end', () => resolve(reply.statusCode));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}
const answers = (port) => get(port, '/api/version').then((status) => status === 200, () => false);

// What is being downloaded, or how the last download ended:
// { tag, state: 'downloading' | 'failed', percent, error } or null.
let pull = null;
let running = null;

// -> { ollama: 'running' | 'installed' | 'missing', models: [{ tag, use, gb,
// installed }], pull, help }.
export async function modelsStatus(env = process.env) {
  const ollama = (await answers(portOf(env))) ? 'running' : onPath(env) ? 'installed' : 'missing';
  // `writer`: the program of the user's own that writes the line for an instruction, if one is set.
  return { ollama, models: LOCAL_MODELS.map((m) => ({ ...m, installed: installed(m.tag, env) })), pull, writer: drafterNow()?.name ?? null, ...(ollama === 'missing' ? { help: OLLAMA_HELP } : {}) };
}

// One model, through the Ollama on `port`. `progress(percent)`.
function pullOne(port, tag, progress) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/api/pull', method: 'POST', agent: false, headers: { 'Content-Type': 'application/json' } }, (reply) => {
      if (reply.statusCode !== 200) {
        reply.resume();
        return reject(new Error(`Ollama answered ${reply.statusCode}.`));
      }
      let rest = '';
      let ended = null;
      reply.setEncoding('utf8');
      reply.on('data', (chunk) => {
        const lines = (rest + chunk).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          let said;
          try {
            said = JSON.parse(line);
          } catch {
            continue;
          }
          if (typeof said.error === 'string') ended = new Error(said.error.slice(0, 200));
          else if (said.status === 'success') ended = true;
          else if (said.total > 0 && said.completed >= 0) progress(Math.min(99, Math.floor((100 * said.completed) / said.total)));
        }
      });
      reply.on('end', () => (ended === true ? resolve() : reject(ended ?? new Error('The download ended early.'))));
      reply.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ model: tag, stream: true }));
  });
}

// Download the models that are not there, one after another. One run at a
// time: a second call joins the first. -> the status afterwards. `tags`: only
// some of them. `say(status)` is called as it goes, at most twice a second.
export function installModels({ env = process.env, tags = null, say = () => {} } = {}) {
  running ??= (async () => {
    const port = portOf(env);
    let told = 0;
    const tell = async (force = false) => {
      if (!force && Date.now() - told < 500) return;
      told = Date.now();
      const status = await modelsStatus(env);
      events.emit('change', status);
      say(status);
    };
    let child = null;
    try {
      pull = null;
      if (!(await answers(port))) {
        // Ours for as long as the download takes, and only on the usual port.
        if (env.DTMUX_OLLAMA_PORT !== undefined || !onPath(env)) throw new Error(onPath(env) ? `Ollama does not answer on port ${port}.` : OLLAMA_HELP);
        child = spawn('ollama', ['serve'], { stdio: 'ignore', env: { ...env, OLLAMA_HOST: `127.0.0.1:${port}` } });
        child.on('error', () => {});
        for (let tries = 0; tries < 50 && !(await answers(port)); tries++) await delay(100);
        if (!(await answers(port))) throw new Error('Ollama did not start.');
      }
      for (const { tag } of LOCAL_MODELS) {
        if ((tags && !tags.includes(tag)) || installed(tag, env)) continue;
        pull = { tag, state: 'downloading', percent: 0 };
        await tell(true);
        await pullOne(port, tag, (percent) => {
          if (percent === pull.percent) return;
          pull.percent = percent;
          void tell();
        });
      }
      pull = null;
    } catch (err) {
      pull = { tag: pull?.tag ?? null, state: 'failed', percent: pull?.percent ?? 0, error: String(err.message).slice(0, 300) };
    } finally {
      child?.kill();
      running = null;
    }
    await tell(true);
    return modelsStatus(env);
  })();
  return running;
}

// The status as lines for a terminal.
export function showModels(status) {
  const lines = [{ running: 'Ollama is running.', installed: 'Ollama is installed and not running. dtmux starts it when it is needed.', missing: OLLAMA_HELP }[status.ollama]];
  for (const m of status.models) lines.push(`  ${m.installed ? 'installed' : 'missing  '}  ${m.tag.padEnd(12)}  ${String(m.gb).padStart(3)} GB  ${m.use}`);
  if (status.pull?.state === 'failed') lines.push(`The download${status.pull.tag ? ` of ${status.pull.tag}` : ''} failed: ${status.pull.error}`);
  else if (status.models.some((m) => !m.installed) && status.ollama !== 'missing') lines.push('Get what is missing with: dtmux models install');
  return lines.join('\n');
}
