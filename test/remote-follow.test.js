// The copy of a machine's recording here, and when a gap in it is told.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = fs.mkdtempSync('/tmp/dtmux-rf-');
Object.assign(process.env, { DTMUX_STATE_DIR: path.join(root, 'state'), DTMUX_CONFIG: path.join(root, 'none.yaml') });
const { BadData, Mirror, KEEP_MIRRORED } = await import('../server/remote-mirror.js');
const { RemoteFollow } = await import('../server/remote-follow.js');
const { listCasts } = await import('../server/cast-reader.js');
const remote = { kind: 'vm-ctl', label: 'Demo', user: 'user' };
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const until = async (what, fn) => {
  for (const end = Date.now() + 10_000; !fn(); ) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 30));
  }
};

test('a mirror goes on where its files end, and takes nothing that is not a recording', () => {
  const dir = path.join(root, 'mirror');
  const head = '{"version":2,"width":80,"height":24}\n';
  const line = (s) => JSON.stringify([1, 'o', s]) + '\n';
  let m = new Mirror(dir);
  assert.equal(m.append(1, 0, Buffer.from(head + line('héllo'))), 'héllo');
  const { off } = m;
  fs.appendFileSync(listCasts(dir)[0].file, '[2,"o","cut'); // a crash
  m = new Mirror(dir);
  assert.deepEqual([m.position().n, m.position().off], [1, off]);
  assert.match(m.position().tail, /^[0-9a-f]{64}$/);
  const refuse = (n, at, text) => assert.throws(() => m.append(n, at, Buffer.from(text)), BadData);
  refuse(1, 0, line('again'));
  refuse(1, off + 1, line('a hole'));
  refuse(2, 5, line('x'));
  refuse(2, 0, line('no header'));
  refuse(1, off, '[1,"o","half');
  refuse(1, off, 'nonsense\n');
  refuse(1, off, '[1,"i","typed"]\n');
  refuse('../../x', 0, head);
  assert.equal(m.off, off, 'and nothing of it was written');
  m.reset(1);
  m.append(1, 0, Buffer.from(head));
  for (let n = 3; n < 3 + KEEP_MIRRORED; n++) m.append(n, 0, Buffer.from(head));
  assert.equal(listCasts(dir).length, KEEP_MIRRORED);
  assert.equal(fs.statSync(listCasts(dir)[0].file).mode & 0o777, 0o600);
  m.done(7);
  m.done(3);
  assert.equal(new Mirror(dir).seq, 7);
});

test('a gap is told once, when what follows it is here, however often the connection breaks before', async () => {
  const bin = path.join(root, 'gap-bin');
  fs.mkdirSync(bin);
  const [rec, file] = ['0-1700000000-1', path.join(bin, 'count')];
  const data = (n) => JSON.stringify({ t: 'data', rec, n, off: 0, b64: Buffer.from('{"version":2,"width":80,"height":24}\n').toString('base64') });
  const say = (...lines) => `cat <<'END'\n${lines.join('\n')}\nEND\n`;
  const start = say('{"t":"hello","v":1,"now":1}', JSON.stringify({ t: 'rec', rec, lost: false }), JSON.stringify({ t: 'synced', rec }), JSON.stringify({ t: 'gap', rec, n: 5 }));
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho x >> ${file}\n${start}[ $(wc -l < ${file}) -lt 4 ] && exit 1\n${say(data(5), JSON.stringify({ t: 'gap', rec, n: 9 }), data(9), JSON.stringify({ t: 'live', rec }))}exec sleep 30\n`, { mode: 0o700 });
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  const lost = [];
  let link;
  const follow = new RemoteFollow({ dir: path.join(root, 'gaps'), delay: () => 10, target: () => ({ remote, host: 'h' }), known: () => 0, onLink: (l) => (link = l.state), onCatchUp: (r, c) => c.lost && lost.push(link), onMoment() {}, onNow() {}, onOutput() {} });
  try {
    follow.start();
    await until('it to be live', () => link === 'live');
    assert.equal(lost.length, 2, 'one for each gap');
    assert.equal(fs.readFileSync(file, 'utf8').length, 8);
  } finally {
    follow.close();
    process.env.PATH = PATH;
  }
});

test('a gap that is known at once is told with what was recovered, before it, and once', () => {
  const rec = '0-1700000000-2';
  const told = [];
  const follow = new RemoteFollow({ dir: path.join(root, 'gap-first'), target() {}, known: () => 0, onLink() {}, onCatchUp: (r, c) => told.push([c.lost, c.moments.length]), onMoment() {}, onNow() {}, onOutput() {} });
  const b64 = Buffer.from('{"version":2,"width":80,"height":24}\n').toString('base64');
  const session = () => ({ skew: 0, recs: new Set(), gaps: new Map(), moments: null, bytes: 0, live: null });
  const say = (s, ...list) => list.forEach((m) => follow._message(JSON.stringify({ rec, ...m }), s));
  const start = [{ t: 'rec', lost: false, gap: 5 }, { t: 'moment', seq: 1, text: 'x' }, { t: 'synced' }, { t: 'gap', n: 5 }];
  say(session(), ...start); // breaks here
  say(session(), ...start, { t: 'data', n: 5, off: 0, b64 }, { t: 'gap', n: 9 }, { t: 'data', n: 9, off: 0, b64 });
  assert.deepEqual(told, [[true, 1], [false, 1], [true, 0]]);
});
