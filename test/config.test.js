import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig, ConfigError } from '../server/config.js';

const bad = (text, re) => assert.throws(() => parseConfig(text, 'f.yaml'), (e) => e instanceof ConfigError && re.test(e.message));

test('empty or comment-only config gives defaults', () => {
  assert.deepEqual(parseConfig(''), { port: 7778, remotes: {}, instructions: null });
  assert.deepEqual(parseConfig('# nothing\n'), { port: 7778, remotes: {}, instructions: null });
});

test('port is read', () => {
  assert.deepEqual(parseConfig('port: 7800\n'), { port: 7800, remotes: {}, instructions: null });
});

test('bad port values are rejected', () => {
  bad('port: "7800"', /port: must be an integer.*got "7800"/);
  bad('port: 78.5', /port: must be an integer/);
  bad('port: 0', /port: must be an integer/);
  bad('port: 70000', /port: must be an integer/);
  bad('port:', /port: must be an integer.*got null/);
});

test('unknown keys, non-mappings, duplicates and syntax errors are rejected', () => {
  bad('prot: 7800', /unknown key "prot"/);
  bad('- 7800', /top level must be a mapping/);
  bad('7800', /top level must be a mapping/);
  bad('port: 1\nport: 2', /unique/i);
  bad('port: [1', /f\.yaml is invalid/);
});

test('every problem is listed at once', () => {
  assert.throws(() => parseConfig('port: x\nfoo: 1'), (e) => e.problems.length === 2);
});

const CLOUD = `remotes:
  cloud:
    kind: vm-ctl
    controller: [ssh, cloud, vm-ctl]
    seed: ~/.ssh/cloud.seed
    plan: small
`;

test('a remote gets its defaults, with ~ expanded', () => {
  const r = parseConfig(CLOUD).remotes.cloud;
  assert.equal(r.name, 'cloud');
  assert.equal(r.label, 'cloud');
  assert.deepEqual(r.controller, ['ssh', 'cloud', 'vm-ctl']);
  assert.ok(!r.seed.startsWith('~') && r.seed.endsWith('/.ssh/cloud.seed'));
  assert.equal(r.plan, 'small');
  assert.equal(r.ttlSeconds, 86400);
  assert.equal(r.ipv4, false);
  assert.equal(r.jump, null);
  assert.equal(r.user, 'ubuntu');
  assert.equal(r.identity, null);
  assert.match(r.attach, /new-session -A -s dtmux/);
});

test('remote settings are checked strictly', () => {
  bad(CLOUD + '    colour: red\n', /remotes\.cloud: unknown key "colour"/);
  bad(CLOUD + '    ttlSeconds: 10\n', /remotes\.cloud\.ttlSeconds: must be an integer from 60/);
  bad(CLOUD + '    color: blue\n', /remotes\.cloud\.color: must be a color/);
  bad('remotes:\n  cloud:\n    kind: vm-ctl\n', /"controller" is required[\s\S]*"seed" is required/);
  bad('remotes:\n  My_Cloud:\n    kind: x\n', /name must be lowercase/);
  bad('remotes: [1]', /remotes: must be a mapping/);
});

test('a devbox remote: its own keys, orange by default, address required', () => {
  const r = parseConfig('remotes:\n  hetzner:\n    kind: devbox-ctl\n    controller: [ssh, devbox, devbox-ctl]\n    address: your.hetzner.dns.name\n').remotes.hetzner;
  assert.equal(r.color, '#ff9f43');
  assert.equal(r.address, 'your.hetzner.dns.name');
  assert.equal(r.seed, undefined);
  bad('remotes:\n  hetzner:\n    kind: devbox-ctl\n    controller: [ssh, devbox, devbox-ctl]\n', /"address" is required/);
  bad('remotes:\n  hetzner:\n    kind: devbox-ctl\n    controller: [x]\n    address: h\n    seed: s\n', /unknown key "seed"/);
  bad('remotes:\n  x:\n    kind: nope\n    controller: [x]\n', /kind: must be one of: vm-ctl, devbox-ctl/);
});
