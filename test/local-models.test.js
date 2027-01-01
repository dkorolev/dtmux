// Which local models are there, and getting those that are not, with an Ollama
// that is made up here. Nothing is downloaded.
import './temp-state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LOCAL_MODELS, OLLAMA_HELP, installModels, modelsStatus, showModels } from '../server/local-models.js';
import { modelsView } from '../public/panels.js';

const CLI = fileURLToPath(new URL('../bin/dtmux.js', import.meta.url));
const TAGS = LOCAL_MODELS.map((m) => m.tag);

// A folder for the models, and an Ollama that "downloads" into it.
// `fail`: the tag whose download ends with an error.
async function setup(t, { have = [], fail = null, serve = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-models-'));
  const manifest = (tag) => path.join(dir, 'manifests', 'registry.ollama.ai', 'library', ...tag.split(':'));
  const put = (tag) => (fs.mkdirSync(path.dirname(manifest(tag)), { recursive: true }), fs.writeFileSync(manifest(tag), '{}'));
  have.forEach(put);
  const pulled = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/api/version') return res.writeHead(200).end('{"version":"0"}');
    let body = '';
    req.on('data', (c) => (body += c)).on('end', () => {
      const { model } = JSON.parse(body);
      pulled.push(model);
      res.writeHead(200);
      res.write('{"status":"pulling manifest"}\n{"status":"pulling","total":200,"comple');
      res.write('ted":50}\n{"status":"pulling","total":200,"completed":200}\n');
      if (model === fail) return res.end('{"error":"no space left on device"}\n');
      put(model);
      res.end('{"status":"success"}\n');
    });
  });
  if (serve) await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { OLLAMA_MODELS: dir, PATH: '', DTMUX_OLLAMA_PORT: String(serve ? server.address().port : 1) };
  return { env, pulled, dir };
}

test('it is said whether Ollama is there, and which models are', async (t) => {
  const s = await setup(t, { have: [TAGS[0]], serve: false });
  const none = await modelsStatus(s.env);
  assert.deepEqual([none.ollama, none.help, none.pull], ['missing', OLLAMA_HELP, null]);
  assert.deepEqual(none.models.map((m) => [m.tag, m.installed]), [[TAGS[0], true], [TAGS[1], false], [TAGS[2], false]]);
  fs.writeFileSync(path.join(s.dir, 'ollama'), '');
  assert.equal((await modelsStatus({ ...s.env, PATH: s.dir })).ollama, 'installed');
  const up = await setup(t, { have: TAGS });
  const all = await modelsStatus(up.env);
  assert.deepEqual([all.ollama, all.models.every((m) => m.installed), all.help], ['running', true, undefined]);
  assert.match(showModels(none), /^Ollama is not installed\..*\n  installed  gemma3:1b .*\n  missing    gemma4:e4b/);
  assert.match(showModels(all), /^Ollama is running\.\n(?:  installed .*\n?){3}$/);
});

test('the missing models are downloaded, one after another, and the rest is left alone', async (t) => {
  const s = await setup(t, { have: [TAGS[1]] });
  const said = [];
  const after = await installModels({ env: s.env, say: (status) => said.push(status.pull && `${status.pull.tag} ${status.pull.state} ${status.pull.percent}`) });
  assert.deepEqual(s.pulled, [TAGS[0], TAGS[2]]);
  assert.deepEqual([after.models.every((m) => m.installed), after.pull], [true, null]);
  assert.equal(said[0], `${TAGS[0]} downloading 0`);
  assert.equal(said.at(-1), null);
  assert.deepEqual((await installModels({ env: s.env })).pull, null);
  assert.equal(s.pulled.length, 2, 'nothing is downloaded twice');
});

test('a download that fails says why, and the next try starts anew', async (t) => {
  const s = await setup(t, { fail: TAGS[1] });
  const after = await installModels({ env: s.env });
  assert.deepEqual(after.pull, { tag: TAGS[1], state: 'failed', percent: 99, error: 'no space left on device' });
  assert.deepEqual(after.models.map((m) => m.installed), [true, false, false]);
  assert.match(showModels(after), /The download of gemma4:e4b failed: no space left on device$/);
  const down = await setup(t, { serve: false });
  assert.equal((await installModels({ env: down.env })).pull.error, OLLAMA_HELP);
  fs.writeFileSync(path.join(down.dir, 'ollama'), '');
  assert.match((await installModels({ env: { ...down.env, PATH: down.dir } })).pull.error, /does not answer on port 1/);
  const only = await setup(t);
  await installModels({ env: only.env, tags: [TAGS[2]] });
  assert.deepEqual(only.pulled, [TAGS[2]]);
});

test('Settings says the same, with one button for all that is missing', () => {
  const models = (...installed) => LOCAL_MODELS.map((m, i) => ({ ...m, installed: installed[i] }));
  assert.deepEqual(modelsView(null), { line: 'looking…', bad: false, rows: [], button: null, busy: false, writer: '' });
  const two = modelsView({ ollama: 'installed', models: models(true, false, false), pull: null });
  assert.deepEqual([two.line, two.button, two.busy, two.bad], ['Ollama is installed. 2 models are missing.', 'Download all 2 (9.9 GB)', false, false]);
  assert.deepEqual(two.rows.map((r) => [r.name, r.ok, r.why]), [['gemma3:1b', true, 'installed · the summary of a tracked tab'], ['gemma4:e4b', false, 'missing · 6.6 GB · instructions and dtmux tab recap'], ['qwen3.5:4b', false, 'missing · 3.3 GB · dtmux tab recap']]);
  const going = modelsView({ ollama: 'running', models: models(true, false, false), pull: { tag: 'gemma4:e4b', state: 'downloading', percent: 41 } });
  assert.deepEqual([going.line, going.button, going.busy, going.rows[1].why], ['Downloading gemma4:e4b.', 'Downloading…', true, 'downloading, 41% of 6.6 GB']);
  const failed = modelsView({ ollama: 'running', models: models(true, true, false), pull: { tag: 'qwen3.5:4b', state: 'failed', percent: 3, error: 'no space left on device' } });
  assert.deepEqual([failed.line, failed.bad, failed.button], ['The download of qwen3.5:4b failed: no space left on device', true, 'Download it (3.3 GB)']);
  assert.deepEqual([modelsView({ ollama: 'running', models: models(true, true, true), pull: null }).button, modelsView({ ollama: 'missing', help: OLLAMA_HELP, models: models(false, false, false), pull: null }).button], [null, null]);
  assert.equal(modelsView({ ollama: 'missing', help: OLLAMA_HELP, models: models(false, false, false), pull: null }).line, OLLAMA_HELP);
});

test('dtmux models lists them, and dtmux models install gets them', async (t) => {
  const s = await setup(t, { have: [TAGS[0], TAGS[1]] });
  const run = (...args) => new Promise((done) => execFile(process.execPath, [CLI, 'models', ...args], { env: { ...process.env, ...s.env }, timeout: 20_000 }, (err, out, stderr) => done([err?.code ?? 0, out.trimEnd(), stderr])));
  const [code, out] = await run();
  assert.equal(code, 0);
  assert.match(out, /^Ollama is running\.\n  installed  gemma3:1b .*\n  installed  gemma4:e4b .*\n  missing    qwen3\.5:4b +3\.3 GB  dtmux tab recap\nGet what is missing with: dtmux models install$/);
  const [got, text] = await run('install');
  assert.equal(got, 0);
  assert.match(text, /^qwen3\.5:4b \d+%\n[^]*  installed  qwen3\.5:4b/);
  assert.deepEqual(s.pulled, [TAGS[2]]);
  assert.equal((await run('nonsense'))[0], 2);
});
