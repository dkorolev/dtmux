import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import WebSocket from 'ws';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-proto-state-'));
const socketName = `dtmux-test-proto-${process.pid}`;
process.env.DTMUX_STATE_DIR = stateDir;
process.env.DTMUX_TMUX_SOCKET = socketName;
process.env.DTMUX_TMUX_BIN = 'tmux';
process.env.DTMUX_DEBUG_JOURNAL = '1';

const { TmuxControl, quote } = await import('../server/tmux-control.js');
const { paneInputCommand } = await import('../server/tmux-session.js');
const { startServer } = await import('../server/app.js');
const { sendAuth } = await import('./ws-auth.js');
const { DEBUG_JOURNAL_FILE } = await import('../server/paths.js');
const { DEBUG_JOURNAL_DEFAULT, isDebugJournalEnabled, journal } = await import('../server/debug-journal.js');
const { parseLayout } = await import('../public/tmux-util.js');

const hasTmux = spawnSync('tmux', ['-V']).status === 0;

function killTestTmux() {
  spawnSync('tmux', ['-L', socketName, 'kill-server']);
}

function readJournal(file = DEBUG_JOURNAL_FILE) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test.after(() => {
  killTestTmux();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('parseLayout returns [] instead of throwing on missing or malformed layout', () => {
  assert.deepEqual(parseLayout(undefined), []);
  assert.deepEqual(parseLayout(null), []);
  assert.deepEqual(parseLayout(''), []);
  assert.deepEqual(parseLayout('not-a-layout'), []);
});

test('debug journal is off by default, writes JSONL when enabled, respects env override, and rotates', () => {
  assert.equal(DEBUG_JOURNAL_DEFAULT, false);
  const prevDefault = process.env.DTMUX_DEBUG_JOURNAL;
  delete process.env.DTMUX_DEBUG_JOURNAL;
  assert.equal(isDebugJournalEnabled(), false);
  process.env.DTMUX_DEBUG_JOURNAL = prevDefault ?? '1';
  assert.equal(isDebugJournalEnabled(), true);
  const customFile = path.join(stateDir, 'custom-journal.jsonl');
  assert.equal(journal('test.event', { hello: 'world' }, { file: customFile }), true);
  const rows = readJournal(customFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'test.event');
  assert.equal(rows[0].hello, 'world');
  assert.equal(rows[0].pid, process.pid);
  assert.ok(rows[0].ts);

  // Rotation when file exceeds maxBytes.
  assert.equal(journal('test.rotate', { payload: 'x'.repeat(200) }, { file: customFile, maxBytes: 10, forceRotateCheck: true }), true);
  const rotated = path.join(stateDir, 'custom-journal.1.jsonl');
  assert.ok(fs.existsSync(rotated), 'rotated backup file exists');
  assert.equal(readJournal(rotated)[0].event, 'test.event');
  assert.equal(readJournal(customFile)[0].event, 'test.rotate');

  // Env toggle disables journaling cleanly.
  const prev = process.env.DTMUX_DEBUG_JOURNAL;
  process.env.DTMUX_DEBUG_JOURNAL = '0';
  try {
    assert.equal(isDebugJournalEnabled(), false);
    assert.equal(journal('test.disabled', {}, { file: customFile }), false);
    assert.equal(readJournal(customFile).length, 1);
  } finally {
    if (prev === undefined) delete process.env.DTMUX_DEBUG_JOURNAL;
    else process.env.DTMUX_DEBUG_JOURNAL = prev;
  }
});

test('TmuxControl stays synchronized across pipelined if-shell keystrokes and refreshes', { skip: !hasTmux }, async () => {
  killTestTmux();
  const session = 'sync-if-shell';
  const tmux = new TmuxControl({ session, cols: 80, rows: 24, cwd: os.tmpdir() });
  try {
    await tmux.command('new-window -c ' + quote(os.tmpdir()));
    const paneLines = await tmux.command('list-panes -s -F "#{pane_id}\t#{window_id}"');
    const [pane0, win0] = paneLines[0].split('\t');
    const [pane1, win1] = paneLines[1].split('\t');
    assert.match(pane0, /^%\d+$/);
    assert.match(win0, /^@\d+$/);
    assert.match(pane1, /^%\d+$/);
    assert.match(win1, /^@\d+$/);

    // Ctrl+C ends a shell that is still starting, and its window with it, so
    // these panes run something that ignores Ctrl+C, and say when they do.
    for (const pane of [pane0, pane1]) {
      await tmux.command(`respawn-pane -k -t ${pane} ${quote("trap '' INT; echo ready; exec cat")}`);
      for (const end = Date.now() + 10000; !(await tmux.command(`capture-pane -p -t ${pane}`)).includes('ready'); ) {
        assert.ok(Date.now() < end, 'the pane is ready');
        await new Promise((r) => setTimeout(r, 20));
      }
    }

    // Mark win1 as a watch window so pane1's if-shell evaluates FALSE (1 block)
    // while pane0's if-shell evaluates TRUE (2 blocks).
    await tmux.command(`set-option -w -t ${win1} @dtmux_watch "host/sess"`);

    const checks = [];
    for (let i = 0; i < 20; i++) {
      // Test both runLine (used by sendBytes) and run (auto-delegated for if-shell).
      const cmd0 = paneInputCommand(pane0, Buffer.from('a'));
      const cmd0CtrlC = paneInputCommand(pane0, Buffer.from([3]));
      const cmd1 = paneInputCommand(pane1, Buffer.from('b'));
      if (i % 2 === 0) {
        tmux.runLine(cmd0);
        tmux.runLine(cmd0CtrlC);
        tmux.runLine(cmd1);
      } else {
        tmux.run(cmd0);
        tmux.run(cmd1);
      }
      const targetWin = i % 2 === 0 ? win0 : win1;
      tmux.run(`select-window -t ${targetWin}`);
      checks.push(
        new Promise((resolve, reject) => {
          tmux.runList(
            [`list-windows -F ${quote('#{window_id}\t#{window_active}')}`, `list-panes -s -F ${quote('#{pane_id}\t#{window_id}')}`],
            ([w, p]) => {
              if (w.err || p.err) return reject(w.err || p.err);
              resolve({ targetWin, wLines: w.lines.filter(Boolean), pLines: p.lines.filter(Boolean) });
            },
          );
        }),
      );
    }

    const results = await Promise.all(checks);
    for (const { targetWin, wLines, pLines } of results) {
      assert.equal(wLines.length, 2, `expected 2 windows, got ${JSON.stringify(wLines)}`);
      for (const l of wLines) assert.match(l, /^@\d+\t[01]$/);
      const active = wLines.find((l) => l.endsWith('\t1'))?.split('\t')[0] ?? null;
      assert.equal(active, targetWin, 'active window matches selected window without reply shift');
      assert.equal(pLines.length, 2, `expected 2 panes, got ${JSON.stringify(pLines)}`);
      for (const l of pLines) assert.match(l, /^%\d+\t@\d+$/);
    }
    assert.equal(tmux.pendingCommands, 0);

    const unexpected = readJournal().filter((e) => e.event === 'tmux.unexpected-reply' && e.session === session);
    assert.deepEqual(unexpected, [], 'no unexpected/shifted tmux replies');
  } finally {
    tmux.close();
    killTestTmux();
  }
});

test('TmuxControl.runList recovers cleanly when tmux aborts a command list on error', { skip: !hasTmux }, async () => {
  killTestTmux();
  const session = 'sync-runlist-error';
  const tmux = new TmuxControl({ session, cols: 80, rows: 24, cwd: os.tmpdir() });
  try {
    // 1. Runtime error mid-list (same 5-command shape as snapshot() on a pane that just closed).
    const snapPromise = new Promise((resolve) => {
      tmux.runList(
        [
          'refresh-client -A "%9999:off"',
          'display -p -t %9999 "#{pane_id}"',
          'capture-pane -p -t %9999',
          'capture-pane -a -p -q -t %9999',
          'refresh-client -A "%9999:on"',
        ],
        resolve,
      );
    });
    // 2. Parse error in first command of a list.
    const syntaxPromise = new Promise((resolve) => {
      tmux.runList(['not-a-real-tmux-cmd', 'display -p "SHOULD_NOT_RUN"'], resolve);
    });
    // 3. Immediately following valid list-windows + list-panes must get its own exact replies.
    const refreshPromise = new Promise((resolve) => {
      tmux.runList(
        [`list-windows -F ${quote('#{window_id}\t#{window_active}')}`, `list-panes -s -F ${quote('#{pane_id}\t#{window_id}')}`],
        resolve,
      );
    });

    const [snapRes, syntaxRes, [w, p]] = await Promise.all([snapPromise, syntaxPromise, refreshPromise]);
    assert.equal(snapRes.length, 5);
    assert.ok(snapRes[2].err, 'capture-pane errored on missing pane');
    assert.ok(snapRes[3].err, 'aborted trailing command settled with error');
    assert.ok(snapRes[4].err, 'aborted trailing command settled with error');

    assert.equal(syntaxRes.length, 2);
    assert.ok(syntaxRes[0].err);
    assert.ok(syntaxRes[1].err);

    assert.equal(w.err, null);
    assert.equal(p.err, null);
    assert.equal(w.lines.filter(Boolean).length, 1);
    assert.match(w.lines[0], /^@\d+\t1$/);
    assert.equal(p.lines.filter(Boolean).length, 1);
    assert.match(p.lines[0], /^%\d+\t@\d+$/);
    assert.equal(tmux.pendingCommands, 0);

    const errors = readJournal().filter((e) => e.event === 'tmux.command-error' && e.session === session);
    assert.ok(errors.some((e) => e.mode === 'runList' && e.abortedCount === 2), 'aborted commands are journaled');
  } finally {
    tmux.close();
    killTestTmux();
  }
});

test('reconnecting initializes the active pane first and every other pane once', { skip: !hasTmux }, async () => {
  killTestTmux();
  const session = 'reconnect-priority';
  const args = ['-L', socketName, '-f', '/dev/null', 'new-session', '-d', '-s', session, 'cat'];
  for (let i = 1; i < 6; i++) args.push(';', 'new-window', '-t', `${session}:`, 'cat');
  execFileSync('tmux', args);
  const { server, wss } = await startServer({ port: 0 });
  const { port } = server.address();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?session=${session}&cols=80&rows=24`, {
    headers: { Origin: `http://127.0.0.1:${port}` },
  });
  sendAuth(ws);
  try {
    const initialized = [];
    let initial;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for pane histories')), 15000);
      ws.once('error', reject);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.t === 'state') initial ??= msg;
        if (msg.t === 'init') initialized.push(msg.p);
        if (initialized.length === 6) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const active = initial.windows.find((w) => w.active);
    const pane = initial.panes.find((p) => p.window === active.id && p.active);
    assert.notEqual(pane.id, initial.panes[0].id);
    assert.equal(initialized[0], pane.id);
    assert.deepEqual(initialized.sort(), initial.panes.map((p) => p.id).sort());
  } finally {
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    killTestTmux();
  }
});

test('one tab can have a size of its own, which the others and the next connection do not', { skip: !hasTmux }, async () => {
  killTestTmux();
  const session = 'split-size';
  execFileSync('tmux', ['-L', socketName, '-f', '/dev/null', 'new-session', '-d', '-s', session, 'cat', ';', 'new-window', '-t', `${session}:`, 'cat']);
  const sizes = () => execFileSync('tmux', ['-L', socketName, 'list-windows', '-t', session, '-F', '#{window_width}x#{window_height}'], { encoding: 'utf8' }).trim().split('\n').join(' ');
  const until = async (want) => {
    for (let i = 0; i < 100 && sizes() !== want; i++) await new Promise((r) => setTimeout(r, 30));
    assert.equal(sizes(), want);
  };
  const { server, wss } = await startServer({ port: 0 });
  const { port } = server.address();
  const open = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?session=${session}&cols=120&rows=40`, { headers: { Origin: `http://127.0.0.1:${port}` } });
    sendAuth(ws);
    const state = await new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (raw) => JSON.parse(raw).t === 'state' && resolve(JSON.parse(raw)));
    });
    return { ws, w: state.windows[0].id, send: (msg) => ws.send(JSON.stringify(msg)) };
  };
  try {
    let page = await open();
    await until('120x40 120x40');
    page.send({ t: 'window-size', w: page.w, cols: 60, rows: 30 });
    await until('60x30 120x40');
    page.send({ t: 'size', cols: 130, rows: 41 });
    await until('60x30 130x41');
    for (const bad of [{ w: '@99', cols: 50, rows: 20 }, { w: `${page.w}; kill-server`, cols: 50, rows: 20 }, { w: page.w, cols: 1, rows: 20 }, { w: page.w, cols: 'x', rows: 20 }]) page.send({ t: 'window-size', ...bad });
    page.send({ t: 'size', cols: 131, rows: 41 });
    await until('60x30 131x41');
    page.send({ t: 'window-size', w: page.w });
    await until('131x41 131x41');
    page.send({ t: 'window-size', w: page.w, cols: 60, rows: 30 });
    await until('60x30 131x41');
    page = await open();
    await until('120x40 120x40');
  } finally {
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    killTestTmux();
  }
});

test('the view of a tab is kept in tmux, and the page and a terminal can both change it', { skip: !hasTmux }, async () => {
  killTestTmux();
  const session = 'views';
  const tmux = (...args) => execFileSync('tmux', ['-L', socketName, ...args], { encoding: 'utf8' }).trim();
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', session, 'cat', ';', 'new-window', '-t', `${session}:`, 'cat', ';', 'new-window', '-t', `${session}:`, 'cat');
  const ids = tmux('list-windows', '-t', session, '-F', '#{window_id}').split('\n');
  ids.forEach((w, i) => tmux('set', '-w', '-t', w, '@dtmux_id', `tab-${i}`));
  for (const w of ids.slice(0, 2)) tmux('set', '-w', '-t', w, '@dtmux_tracked', '1');
  const has = (w) => tmux('display', '-p', '-t', w, '#{@dtmux_view}');
  tmux('set', '-w', '-t', ids[1], '@dtmux_view', 'split'); // with no page open
  const { server, wss } = await startServer({ port: 0 });
  const { port } = server.address();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?session=${session}&cols=80&rows=24`, { headers: { Origin: `http://127.0.0.1:${port}` } });
  sendAuth(ws);
  let state;
  const acks = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.t === 'state') state = msg;
    if (msg.t === 'tab-view') acks.push(msg.id);
  });
  const until = async (ok, what) => {
    for (let i = 0; i < 250 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(ok(), what);
  };
  const ask = async (msg) => {
    ws.send(JSON.stringify({ t: 'tab-view', ...msg }));
    await until(() => acks.includes(msg.id), 'an answer');
  };
  try {
    await until(() => state?.windows[1].view?.view === 'split', 'chosen before');
    const front = state.windows.find((w) => w.active).id;
    assert.equal(front, ids[2]);
    // From a terminal, for a tab that is not in front.
    tmux('set', '-w', '-t', ids[0], '@dtmux_view', 'summary'); // as it was stored once
    await until(() => state.windows[0].view?.view === 'split', 'told of it, as the split view that it is now');
    // From the page. The overview of before is kept for the header.
    await ask({ id: 1, w: ids[1], uid: 'tab-1', view: 'terminal' });
    await until(() => state.windows[1].view.view === 'terminal', 'as the page asked');
    assert.deepEqual([state.windows[1].view, has(ids[1])], [{ view: 'terminal', last: 'split' }, 'terminal:split']);
    // What an old page kept does not undo a choice, and another tab is no target.
    await ask({ id: 2, w: ids[1], uid: 'tab-1', view: 'summary', last: 'summary', keep: true });
    await ask({ id: 3, w: ids[1], uid: 'tab-0', view: 'summary' });
    await ask({ id: 4, w: ids[2], uid: 'tab-2', view: 'summary' });
    await ask({ id: 5, w: ids[0], uid: 'tab-0', view: 'summary" ; kill-server' });
    assert.deepEqual(ids.map(has), ['summary', 'terminal:split', '']);
    tmux('set', '-wu', '-t', ids[0], '@dtmux_view');
    await ask({ id: 6, w: ids[0], uid: 'tab-0', view: 'split', last: 'split', keep: true });
    assert.equal(has(ids[0]), 'split');
    await until(() => state.windows[0].view?.view === 'split', 'the page of before');
    assert.equal(state.windows.find((w) => w.active).id, front);
    assert.equal(tmux('display', '-p', '-t', session, '#{window_id}'), front);
  } finally {
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    killTestTmux();
  }
});

test('WebSocket session never loses tabs when keystrokes overlap tab switches', { skip: !hasTmux }, async () => {
  killTestTmux();
  const session = 'ws-tabs-stay';
  const { server, wss } = await startServer({ port: 0 });
  const { port } = server.address();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?session=${session}&cols=80&rows=24`, {
    headers: { Origin: `http://127.0.0.1:${port}` },
  });
  sendAuth(ws);
  const states = [];
  const waitFor = (pred, label) =>
    new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 5000);
      const check = () => {
        const hit = pred();
        if (hit) {
          clearTimeout(deadline);
          resolve(hit);
          return true;
        }
        return false;
      };
      if (check()) return;
      const onMsg = () => {
        if (check()) ws.off('message', onMsg);
      };
      ws.on('message', onMsg);
    });

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.t === 'state') states.push(msg);
  });

  try {
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const initial = await waitFor(() => states.find((s) => s.windows.length === 1 && s.panes.length === 1), 'initial state');
    const win0 = initial.windows[0].id;
    const pane0 = initial.panes[0].id;

    // Create a second window.
    ws.send(JSON.stringify({ t: 'new-window' }));
    const two = await waitFor(() => states.find((s) => s.windows.length === 2 && s.panes.length === 2), 'two windows');
    const win1 = two.windows.find((w) => w.id !== win0).id;

    // Fire rapid keystrokes interleaved with traced tab switches — the exact pattern
    // that previously shifted list-windows replies and wiped all live tabs.
    const traceIds = [];
    for (let i = 0; i < 10; i++) {
      ws.send(JSON.stringify({ t: 'in', p: pane0, d: 'echo ok\r' }));
      const target = i % 2 === 0 ? win0 : win1;
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      traceIds.push({ id, target });
      ws.send(JSON.stringify({ t: 'select-window', w: target, trace: { id, verbose: false } }));
    }
    const last = traceIds[traceIds.length - 1];
    const finalState = await waitFor(
      () => states.find((s) => s.tabSwitch?.id === last.id),
      'final tab switch state',
    );
    assert.equal(finalState.tabSwitch.error, undefined);
    assert.equal(finalState.tabSwitch.active, last.target);

    for (const st of states) {
      assert.ok(st.windows.length >= 1, 'no state message ever drops all live tabs');
      assert.ok(st.windows.some((w) => w.active), 'every state message has an active window');
      for (const w of st.windows) assert.match(w.id, /^@\d+$/);
      for (const p of st.panes) assert.match(p.id, /^%\d+$/);
    }

    // Verify client-log forwarding lands in the debug journal with monotonic seq.
    ws.send(JSON.stringify({ t: 'client-log', kind: 'test-probe', message: 'hello from browser' }));
    await new Promise((r) => setTimeout(r, 100));
    const entries = readJournal();
    for (let i = 1; i < entries.length; i++) {
      assert.equal(typeof entries[i].seq, 'number');
      assert.ok(entries[i].seq > entries[i - 1].seq, 'journal seq is strictly increasing');
    }
    const clientLogs = entries.filter((e) => e.event === 'session.client-log' && e.kind === 'test-probe');
    assert.equal(clientLogs.length, 1);
    assert.equal(clientLogs[0].message, 'hello from browser');

    // Verify structural tmux control-mode notifications are journaled.
    const notifyEvents = entries.filter((e) => e.event === 'tmux.notify');
    assert.ok(notifyEvents.length > 0, 'structural tmux notifications are recorded');
  } finally {
    ws.close();
    await new Promise((r) => setTimeout(r, 50));
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    killTestTmux();
  }
});

test('debug journal: memoryStats and saved-windows mutations are journaled', async () => {
  const { memoryStats } = await import('../server/debug-journal.js');
  const { addSaved, renameSaved, saveTabOrder } = await import('../server/saved-windows.js');

  const stats = memoryStats();
  assert.equal(typeof stats.uptimeSec, 'number');
  assert.equal(typeof stats.rssMb, 'number');
  assert.equal(typeof stats.heapUsedMb, 'number');
  assert.ok(stats.rssMb > 0 && stats.heapUsedMb > 0);

  saveTabOrder('test-sess', ['id-1', 'id-2']);
  addSaved('test-sess', { id: 'id-1', name: 'old-tab', autoName: false, dir: '/tmp' });
  assert.equal(renameSaved('test-sess', 'id-1', 'renamed-tab'), true);

  const entries = readJournal();
  const orderEntry = entries.find((e) => e.event === 'saved.tab-order' && e.session === 'test-sess');
  assert.ok(orderEntry, 'saved.tab-order event recorded');
  assert.equal(orderEntry.count, 2);

  const renameEntry = entries.find((e) => e.event === 'saved.rename' && e.id === 'id-1');
  assert.ok(renameEntry, 'saved.rename event recorded');
  assert.equal(renameEntry.prevName, 'old-tab');
  assert.equal(renameEntry.name, 'renamed-tab');
});
