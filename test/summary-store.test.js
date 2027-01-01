// Every summary of a tracked tab is kept, in order, through crashes and full disks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SummaryLog, readTail } from '../server/summary-store.js';

const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-summaries-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const entry = (i, more = {}) => ({ at: Date.UTC(2026, 0, 1) + i * 1000, state: 'working', summary: `Step ${i}`, model: 'rules', rec: '1-1', ...more });

test('summaries are appended in order, private, and after half a line from a crash', async (t) => {
  const root = temp(t);
  const log = new SummaryLog(root);
  for (let i = 0; i < 100; i++) log.append('tab', entry(i));
  await log.flush();
  const file = path.join(root, 'tab', 'summaries.jsonl');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  fs.appendFileSync(file, '{"at":1,"summ');
  log.append('tab', entry(100));
  log.append('../out', entry(1));
  await log.flush();
  assert.deepEqual(readTail(root, 'tab', 1000).map((e) => e.summary), Array.from({ length: 101 }, (_, i) => `Step ${i}`));
  assert.deepEqual(fs.readdirSync(root), ['tab']);
});

test('what cannot be written is reported once, kept, and written later', async (t) => {
  const root = temp(t);
  const told = [];
  const log = new SummaryLog(root, (id, message) => told.push([id, message]));
  fs.writeFileSync(path.join(root, 'tab'), 'in the way');
  log.append('tab', entry(1));
  await log.flush();
  log.append('tab', entry(2));
  await log.flush();
  assert.equal(told.length, 1);
  assert.ok(told[0][1] && log.busy && log.errorOf('tab'));
  fs.rmSync(path.join(root, 'tab'));
  await log.flush();
  assert.deepEqual(told.at(-1), ['tab', null]);
  assert.equal(log.busy, false);
  assert.deepEqual(readTail(root, 'tab', 9).map((e) => e.summary), ['Step 1', 'Step 2']);
});

test('only an outage limits what waits, and what is lost then is reported', async (t) => {
  const root = temp(t);
  const told = [];
  const log = new SummaryLog(root, (id, message) => told.push(message));
  for (let i = 0; i < 10_050; i++) log.append('tab', entry(i));
  await log.flush();
  const count = () => fs.readFileSync(path.join(root, 'tab', 'summaries.jsonl'), 'utf8').trim().split('\n').length;
  assert.equal(count(), 10_050);
  assert.deepEqual(told, []);
  fs.renameSync(path.join(root, 'tab'), path.join(root, 'aside'));
  fs.writeFileSync(path.join(root, 'tab'), '');
  log.append('tab', entry(0));
  await log.flush();
  for (let i = 1; i < 10_003; i++) log.append('tab', entry(i));
  fs.rmSync(path.join(root, 'tab'));
  await log.flush();
  assert.equal(count(), 10_000);
  assert.match(told.at(-1), /^3 were lost/);
});

test('after a failed sync or a partial write the same lines are written once, and synced', async (t) => {
  const root = temp(t);
  const told = [];
  const log = new SummaryLog(root, (id, message) => told.push(message));
  log.append('tab', entry(0));
  await log.flush();
  const { open } = fs.promises;
  t.after(() => (fs.promises.open = open));
  let failing = 'sync';
  let synced = 0;
  fs.promises.open = async (...args) => {
    const fh = await open(...args);
    const { sync, write } = fh;
    fh.sync = async () => {
      if (failing === 'sync') throw new Error('EIO');
      synced++;
      return sync.call(fh);
    };
    let writes = 0;
    fh.write = async (data, from, length) => {
      if (failing !== 'write') return write.call(fh, data, from, length);
      if (writes++) throw new Error('ENOSPC');
      return write.call(fh, data, from, 20);
    };
    return fh;
  };
  const stored = () => fs.readFileSync(path.join(root, 'tab', 'summaries.jsonl'), 'utf8');
  for (const how of ['sync', 'write']) {
    failing = how;
    synced = 0;
    log.append('tab', entry(1, { how }));
    await log.flush();
    await log.flush();
    log.append('tab', entry(2, { how }));
    assert.ok(log.errorOf('tab'));
    assert.equal(synced, 0);
    const seen = stored(); // by a reader, meanwhile
    failing = '';
    await log.flush();
    assert.ok(synced > 0);
    assert.equal(told.at(-1), null);
    assert.ok(seen.length > 0 && stored().startsWith(seen));
  }
  assert.deepEqual(stored().trim().split('\n').map((l) => JSON.parse(l)).map((e) => [e.summary, e.how]), [['Step 0', undefined], ['Step 1', 'sync'], ['Step 2', 'sync'], ['Step 1', 'write'], ['Step 2', 'write']]);
});
