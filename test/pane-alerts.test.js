import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AlertScanner } from '../server/pane-alerts.js';
import { parseAlert } from '../server/tmux-session.js';
import { SHELLS } from '../server/shell-integration.js';

const scan = (...chunks) => {
  const s = new AlertScanner();
  return chunks.flatMap((c) => s.feed(Buffer.from(c, 'utf8')));
};

test('notifications: iTerm2 OSC 9, OSC 777 and kitty OSC 99', () => {
  assert.deepEqual(scan('x\x1b]9;Claude needs you\x07y'), [{ kind: 'notify', title: '', body: 'Claude needs you' }]);
  assert.deepEqual(scan('\x1b]777;notify;Build;all good\x1b\\'), [{ kind: 'notify', title: 'Build', body: 'all good' }]);
  assert.deepEqual(scan('\x1b]99;i=1:d=0;Hi\x1b\\', '\x1b]99;i=1:p=body;there\x1b\\'), [{ kind: 'notify', title: 'Hi', body: 'there' }]);
  assert.deepEqual(scan(`\x1b]99;e=1;${Buffer.from('héllo').toString('base64')}\x07`), [{ kind: 'notify', title: 'héllo', body: '' }]);
});

test('ConEmu progress (OSC 9;4) and other sequences are not notifications', () => {
  assert.deepEqual(scan('\x1b]9;4;1;50\x07\x1b]0;title\x07\x1b[31mred\x1b[0m\x1b]8;;http://x\x1b\\link'), []);
});

test('the bell counts only outside sequences', () => {
  assert.deepEqual(scan('ding\x07'), [{ kind: 'bell' }]);
  assert.deepEqual(scan('\x1b]0;window title\x07'), []);
});

test('tmux passthrough is unwrapped', () => {
  assert.deepEqual(scan('\x1bPtmux;\x1b\x1b]9;wrapped\x07\x1b\\'), [{ kind: 'notify', title: '', body: 'wrapped' }]);
  assert.deepEqual(scan('\x1bPtmux;\x1b\x1b]777;notify;T;B\x1b\x1b\\\x1b\\'), [{ kind: 'notify', title: 'T', body: 'B' }]);
});

test('shell integration marks, across chunk boundaries', () => {
  assert.deepEqual(scan('\x1b]133;C\x07out', 'put\x1b]13', '3;D;2\x07'), [{ kind: 'start' }, { kind: 'end', code: 2 }]);
  assert.deepEqual(scan('\x1b]133;D\x07'), [{ kind: 'end', code: null }]);
  assert.deepEqual(scan('\x1b]633;E;make\\x3b ls \\\\o/\x07\x1b]633;C\x07'), [{ kind: 'command', text: 'make; ls \\o/' }, { kind: 'start' }]);
});

test('a UTF-8 character split across chunks survives', () => {
  const bytes = Buffer.from('\x1b]9;café\x07', 'utf8');
  const s = new AlertScanner();
  const events = [...s.feed(bytes.subarray(0, 8)), ...s.feed(bytes.subarray(8))];
  assert.deepEqual(events, [{ kind: 'notify', title: '', body: 'café' }]);
});

test('an overlong OSC is dropped, and what follows still counts', () => {
  assert.deepEqual(scan(`\x1b]9;${'x'.repeat(20000)}\x07\x1b]9;next\x07`), [{ kind: 'notify', title: '', body: 'next' }]);
});

test('parseAlert reads the window option', () => {
  assert.deepEqual(parseAlert(`failed|1700000000|${encodeURIComponent('make failed (exit 2) | after 1m')}`), {
    kind: 'failed',
    at: 1700000000,
    text: 'make failed (exit 2) | after 1m',
  });
  assert.equal(parseAlert(''), null);
  assert.equal(parseAlert('weird|1|x'), null);
});

test('shell integration snippets exist for zsh and bash', () => {
  assert.match(SHELLS.zsh, /133;C/);
  assert.match(SHELLS.zsh, /\$\{1\/\/\[\[:cntrl:\]\]/);
  assert.match(SHELLS.bash, /PS0=/);
});
