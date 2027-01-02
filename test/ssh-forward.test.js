// Managed ssh does not forward this computer's agent or X11, jump included.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sshArgs } from '../server/remote-ssh.js';

const cloud = { kind: 'vm-ctl', user: 'ubuntu', jump: null };
const jumped = { ...cloud, jump: 'cloud' };
const sandbox = { kind: 'sandbox', user: 'ubuntu' };

test('a cloud VM and its jump refuse agent and X11 forwarding, and do not clear other forwards', () => {
  const args = sshArgs(cloud, 'h', '192.0.2.7');
  assert.ok(args.includes('ForwardAgent=no'));
  assert.ok(args.includes('ForwardX11=no'));
  assert.ok(!args.includes('ClearAllForwardings=yes'));

  const via = sshArgs(jumped, 'h', '192.0.2.7').join(' ');
  assert.match(via, /ProxyCommand=ssh -o ForwardAgent=no -o ForwardX11=no /);
  assert.ok(!via.includes('ClearAllForwardings=yes'));
});

test('a sandbox still clears every forward, as before', () => {
  const args = sshArgs(sandbox, 'h', '192.0.2.7');
  for (const o of ['ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes']) assert.ok(args.includes(o), o);
});
