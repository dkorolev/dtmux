// The program that writes the line for an instruction, as Settings saves it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A file of its own, which no other test reads.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-instructions-'));
process.env.DTMUX_CONFIG = path.join(dir, 'dtmux.yaml');
const { CONFIG_PATH } = await import('../server/config.js');
const { readInstructions, saveInstructions } = await import('../server/settings.js');
const { drafterNow } = await import('../server/draft-command.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('the setting is saved into the file, with the rest of it kept, and taken away again', () => {
  assert.equal(CONFIG_PATH, process.env.DTMUX_CONFIG);
  fs.writeFileSync(CONFIG_PATH, '# mine\nport: 7800 # kept\n');
  assert.equal(readInstructions(), null);
  assert.deepEqual(saveInstructions({ command: ' my-model --quiet ', name: 'mine' }), { ok: true, problems: null });
  assert.deepEqual(readInstructions(), { command: 'my-model --quiet', name: 'mine' });
  assert.deepEqual(drafterNow(), { command: 'my-model --quiet', name: 'mine' });
  assert.equal(fs.readFileSync(CONFIG_PATH, 'utf8'), '# mine\nport: 7800 # kept\ninstructions:\n  command: my-model --quiet\n  name: mine\n');
  assert.equal(saveInstructions({ command: 'a\nb' }).ok, false);
  assert.deepEqual(readInstructions(), { command: 'my-model --quiet', name: 'mine' }, 'what is wrong is not written');
  assert.equal(saveInstructions({ command: '' }).ok, true);
  assert.deepEqual([readInstructions(), drafterNow()], [null, null]);
  assert.equal(fs.readFileSync(CONFIG_PATH, 'utf8'), '# mine\nport: 7800 # kept\n');
  assert.equal(saveInstructions({ command: 7 }).ok, false);
  // What another version of dtmux wrote into the file does not take the setting away.
  fs.writeFileSync(CONFIG_PATH, 'port: 7800\nsomethingNewer: true\n');
  assert.equal(saveInstructions({ command: 'my-model', name: '' }).ok, true);
  assert.deepEqual(drafterNow(), { command: 'my-model', name: 'your own program' });
  assert.match(fs.readFileSync(CONFIG_PATH, 'utf8'), /^port: 7800\nsomethingNewer: true\ninstructions:\n  command: my-model\n$/);
  fs.writeFileSync(CONFIG_PATH, 'instructions:\n  program: x\n');
  assert.equal(drafterNow(), null, 'one that is wrong itself is none');
});
