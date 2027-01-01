import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { GAP, SummaryLog, readPage, readTail, writeTab } from '../server/summary-store.js';

const CLI = fileURLToPath(new URL('../bin/dtmux.js', import.meta.url));
const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const entry = (i, more = {}) => ({ at: Date.UTC(2026, 0, 1) + i * 1000, state: 'working', summary: `Step ${i}`, model: 'rules', rec: '1-1', ...more });
const seed = (root, id, entries) => {
  fs.mkdirSync(path.join(root, id), { recursive: true });
  fs.writeFileSync(path.join(root, id, 'summaries.jsonl'), entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e)) + '\n').join(''));
};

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

test('a long history is paged both ways without gaps, repeats or reading all of it', async (t) => {
  const root = temp(t);
  const all = Array.from({ length: 5000 }, (_, i) => entry(i, { summary: `Step ${i} ${'é'.repeat(i % 90)}` }));
  seed(root, 'tab', [...all.slice(0, 2500), 'x'.repeat(1_300_000), '{"broken', ...all.slice(2500)]);
  for (const start of [null, 'newer-0']) {
    const got = [];
    let cursor = start;
    do {
      const page = await readPage(root, 'tab', { cursor, limit: 333 });
      assert.ok(page.entries.length <= 333);
      got.push(...page.entries);
      cursor = page.next;
    } while (cursor);
    assert.deepEqual(got.map((e) => e.at), (start ? all : [...all].reverse()).map((e) => e.at));
  }
  // What comes in between two pages neither moves the older ones nor is lost.
  const first = await readPage(root, 'tab', { limit: 10 });
  const log = new SummaryLog(root);
  log.append('tab', entry(5000));
  await log.flush();
  assert.equal((await readPage(root, 'tab', { cursor: first.next, limit: 1 })).entries[0].at, all[4989].at);
  const since = await readPage(root, 'tab', { cursor: first.newer });
  assert.deepEqual(since.entries.map((e) => e.summary), ['Step 5000']);
  assert.deepEqual((await readPage(root, 'tab', { cursor: since.newer })).entries, []);
  const rare = await readPage(root, 'tab', { match: (e) => e.at === all[0].at, maxBytes: 100_000 });
  assert.deepEqual([rare.entries.length, rare.limited], [0, true]);
  assert.ok(rare.next);
  for (const cursor of ['older-3', 'newer-999999999', 'x', '']) await assert.rejects(readPage(root, 'tab', { cursor }), /Unknown cursor/);
});

// A client of `dtmux mcp`, with no daemon and no tmux server.
function client(t, state, env = {}) {
  const child = spawn(process.execPath, [CLI, 'mcp'], {
    env: { ...process.env, DTMUX_STATE_DIR: state, DTMUX_TMUX_SOCKET: `dtmux-test-mcp-${process.pid}`, DTMUX_TMUX_BIN: 'tmux', ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const raw = async (text) => (child.stdin.write(text + '\n'), JSON.parse((await lines.next()).value));
  let id = 0;
  const request = (method, params) => raw(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
  const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const call = async (name, args = {}) => (await request('tools/call', { name, arguments: args, _meta })).result;
  return { child, raw, request, call, _meta };
}

test('dtmux mcp speaks the current and the earlier protocol, and leaves nothing behind', async (t) => {
  const state = path.join(temp(t), 'none');
  const c = client(t, state);
  assert.equal((await c.request('tools/list')).error.code, -32602);
  const { result } = await c.request('server/discover', { _meta: c._meta });
  assert.deepEqual([result.resultType, result.supportedVersions, result._meta['io.modelcontextprotocol/serverInfo'].name], ['complete', ['2026-07-28'], 'dtmux']);
  const refused = await c.request('server/discover', { _meta: { ...c._meta, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
  assert.deepEqual([refused.error.code, refused.error.data.supported], [-32022, ['2026-07-28']]);
  assert.equal((await c.request('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } })).error.code, -32602);
  const { tools } = (await c.request('tools/list', { _meta: c._meta })).result;
  assert.deepEqual(tools.map((x) => [x.name, x.annotations.readOnlyHint]), [['list_tabs', true], ['get_summaries', true]]);
  assert.deepEqual((await c.call('list_tabs')).structuredContent, { tabs: [], next_cursor: null });
  // Without --control there is nothing to type or press with.
  for (const name of ['read_screen', 'preview_instruction', 'preview_input', 'execute_action']) assert.equal((await c.request('tools/call', { name, arguments: {}, _meta: c._meta })).error.code, -32602, name);

  const hello = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(hello.result.protocolVersion, '2025-06-18');
  c.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.deepEqual((await c.request('ping')).result, {});
  const listed = (await c.request('tools/list')).result;
  assert.deepEqual(Object.keys(listed), ['tools']);
  assert.equal((await c.request('resources/list')).error.code, -32601);
  assert.equal((await c.request('tools/call', { name: 'send_keys' })).error.code, -32602);
  assert.equal((await c.raw('{nope')).error.code, -32700);
  assert.equal((await c.raw('[]')).error.code, -32600);
  assert.equal((await c.raw('x'.repeat(1_200_000))).error.code, -32700);
  assert.deepEqual((await c.request('ping')).result, {});
  assert.equal(fs.existsSync(state), false);
  c.child.stdin.end();
  assert.equal(await new Promise((r) => c.child.once('exit', r)), 0);
});

test('tabs, closed ones included, are found and their summaries filtered', async (t) => {
  const state = temp(t);
  const root = path.join(state, 'recordings');
  const old = { at: Date.UTC(2025, 0, 1), state: 'done', summary: 'From an earlier version', model: null };
  seed(root, 'closed-tab', [old, ...Array.from({ length: 30 }, (_, i) => entry(i)), entry(30, { state: 'error', summary: 'Build FAILED', model: 'gemma3:1b' })]);
  writeTab(root, { id: 'closed-tab', name: 'Invoices', cwd: '/work/shop', session: 'main', at: 1 });
  const report = { agent: 'Codex', model: 'gpt-9 demo', quota: [{ window: 'Weekly', text: '83% left' }], decisions: ['I kept CSV because of Excel.'], other: 'hidden' };
  seed(root, 'saved-tab', [entry(1, { report })]);
  fs.writeFileSync(path.join(state, 'saved-windows.json'), JSON.stringify({ sessions: { main: [{ id: 'saved-tab', name: 'Docs', dir: '/work/docs' }] } }));
  writeTab(root, { id: 'no-summaries', name: 'Empty', cwd: '/', session: 'main', at: 1 });
  seed(root, 'only-damage', ['{"broken']);
  fs.symlinkSync(path.join(root, 'closed-tab'), path.join(root, 'linked-dir'));
  fs.mkdirSync(path.join(root, 'linked-file'));
  fs.symlinkSync(path.join(root, 'closed-tab', 'summaries.jsonl'), path.join(root, 'linked-file', 'summaries.jsonl'));
  fs.utimesSync(path.join(root, 'saved-tab', 'summaries.jsonl'), 1000, 1000);
  const c = client(t, state);
  const { structuredContent: list, content } = await c.call('list_tabs');
  assert.deepEqual(JSON.parse(content[0].text), list);
  assert.deepEqual(list.tabs.map((x) => [x.id, x.name, x.directory, x.status]), [['closed-tab', 'Invoices', '/work/shop', 'closed'], ['saved-tab', 'Docs', '/work/docs', 'saved']]);
  assert.deepEqual([list.tabs[0].first_summary_at, list.tabs[0].latest.summary, list.tabs[0].latest.source], ['2025-01-01T00:00:00.000Z', 'Build FAILED', 'gemma3:1b']);
  assert.ok(!JSON.stringify(list).includes(state)); // no paths of recordings
  const one = (await c.call('list_tabs', { limit: 1 })).structuredContent;
  assert.deepEqual((await c.call('list_tabs', { limit: 1, cursor: one.next_cursor })).structuredContent.tabs.map((x) => x.id), ['saved-tab']);
  assert.deepEqual((await c.call('list_tabs', { query: 'SHOP' })).structuredContent.tabs.map((x) => x.id), ['closed-tab']);

  const get = async (args) => (await c.call('get_summaries', { tab_id: 'closed-tab', ...args })).structuredContent;
  assert.equal((await get({ limit: 1 })).summaries[0].summary, 'Build FAILED');
  assert.equal((await get({ limit: 1, order: 'oldest_first' })).summaries[0].summary, old.summary);
  assert.deepEqual((await get({ text: 'failed' })).summaries.map((x) => x.state), ['error']);
  assert.deepEqual((await get({ source: 'gemma3:1b' })).summaries.length, 1);
  assert.deepEqual((await get({ since: '2026-01-01T00:00:05Z', until: '2026-01-01T00:00:07Z', order: 'oldest_first' })).summaries.map((x) => x.summary), ['Step 5', 'Step 6']);
  assert.deepEqual((await get({ states: ['done', 'error'], order: 'oldest_first' })).summaries.length, 2);
  const shown = { agent: 'Codex', agent_model: 'gpt-9 demo', quota: report.quota, context: null, done: [], decisions: report.decisions, open: [], next: [] };
  assert.deepEqual(list.tabs[1].latest.report, shown);
  const [found] = (await get({ tab_id: 'saved-tab', text: 'csv because' })).summaries;
  assert.deepEqual([found.report, found.source], [shown, 'rules']);
  assert.equal('report' in list.tabs[0].latest, false);
  // A gap in a recording does not say how the tab is.
  seed(root, 'gap-tab', [entry(1, { state: 'waiting', summary: 'It asks: Go on?' }), entry(2, { state: 'unavailable', summary: GAP })]);
  assert.equal((await c.call('list_tabs', { query: 'gap-tab' })).structuredContent.tabs[0].latest.state, 'waiting');
  for (const args of [{ tab_id: '../closed-tab' }, { tab_id: 'linked-dir' }, { tab_id: 'linked-file' }, { tab_id: 'missing' }, { limit: 0 }, { since: '2026-02-30' }, { since: 'yesterday' }, { since: '0' }, { cursor: 'older-1' }, { path: '/etc/passwd' }]) {
    const bad = await c.call('get_summaries', { tab_id: 'closed-tab', ...args });
    assert.equal(bad.isError, true, JSON.stringify(args));
    assert.ok(!bad.content[0].text.includes(state));
    assert.doesNotMatch(bad.content[0].text, args.since ? /damaged/ : /^$/);
  }
});

test('by ID, every tab is listed once although summaries come in between the pages', async (t) => {
  const state = temp(t);
  const root = path.join(state, 'recordings');
  const ids = ['B-2', '_x', 'a', 'a-1', 'b', 'c9', 'zz'];
  ids.forEach((id, i) => {
    seed(root, id, [entry(i)]);
    fs.utimesSync(path.join(root, id, 'summaries.jsonl'), 1000 + i, 1000 + i);
  });
  const c = client(t, state);
  const log = new SummaryLog(root);
  const walk = async (args) => {
    const got = [];
    let cursor;
    do {
      const { tabs, next_cursor } = (await c.call('list_tabs', { limit: 2, ...(cursor ? { cursor } : args) })).structuredContent;
      got.push(...tabs.map((x) => x.id));
      cursor = next_cursor;
      // Tabs seen and not seen yet become the most recent.
      for (const id of ['a', 'zz', 'B-2']) log.append(id, entry(100 + got.length));
      await log.flush();
    } while (cursor);
    return got;
  };
  assert.deepEqual(await walk({ order: 'tab_id' }), ids);
  // The default order is by time, and its cursors are as before.
  ids.forEach((id, i) => fs.utimesSync(path.join(root, id, 'summaries.jsonl'), 1000 + i, 1000 + i));
  const recent = (await c.call('list_tabs', { limit: 2 })).structuredContent;
  assert.deepEqual([recent.tabs.map((x) => x.id), recent.next_cursor], [['zz', 'c9'], '1005000-c9']);
  assert.deepEqual((await c.call('list_tabs', { limit: 2, cursor: '1005000-c9' })).structuredContent.tabs.map((x) => x.id), ['b', 'a-1']);
  for (const args of [{ order: 'name' }, { cursor: 'after:' }, { cursor: 'after:../a' }, { cursor: 'a' }]) assert.equal((await c.call('list_tabs', args)).isError, true);
});
