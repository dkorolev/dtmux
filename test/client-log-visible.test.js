// Trouble from the page still reaches dtmux.log when the debug journal is off.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Loading the session module must not touch the real state folder.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-client-log-'));
process.env.DTMUX_STATE_DIR = stateDir;
const { clientLogLine } = await import('../server/tmux-session.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

test('clientLogLine keeps trouble, drops routine page events, and cannot break the log line', () => {
  assert.equal(
    clientLogLine('main', { kind: 'window-error', message: 'pane died' }),
    'client-log main window-error: pane died',
  );
  assert.equal(clientLogLine('main', { kind: 'page-visibility', message: 'hidden' }), null);
  assert.equal(
    clientLogLine('main', { kind: 'page-reload-stale', message: 'old\nbuild' }),
    'client-log main page-reload-stale: old build',
  );
  const long = clientLogLine('main', { kind: 'unhandled-rejection', message: 'x'.repeat(250) });
  assert.equal(long, `client-log main unhandled-rejection: ${'x'.repeat(200)}`);
  assert.equal(long.includes('\n'), false);
  assert.equal(
    clientLogLine('main', { kind: 'tabs-dropped', details: { prevLiveCount: 3, nextLiveCount: 1, paneCount: 1 } }),
    'client-log main tabs-dropped: {"prevLiveCount":3,"nextLiveCount":1,"paneCount":1}',
  );
  const wide = clientLogLine('main', { kind: 'tabs-dropped', details: { note: 'y'.repeat(250) } });
  assert.equal(wide.length, 'client-log main tabs-dropped: '.length + 200);
  assert.equal(wide.includes('\n'), false);
});
