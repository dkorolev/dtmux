// A journal file of a test's own must not create or chmod the state directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-journal-state-'));
const state = path.join(root, 'state-must-stay-absent');
process.env.DTMUX_STATE_DIR = state;
process.env.DTMUX_DEBUG_JOURNAL = '1';
const { journal } = await import('../server/debug-journal.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('a journal written to a file of its own leaves a sibling state directory untouched, and the new file is 0600', () => {
  fs.mkdirSync(state, { mode: 0o755 });
  fs.chmodSync(state, 0o755);
  const file = path.join(root, 'elsewhere', 'custom.jsonl');
  assert.equal(journal('test.custom', { ok: true }, { file }), true);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).event, 'test.custom');
  assert.equal(fs.statSync(state).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(state), []);
});
