// What dtmux was started with stays out of summaries and prompts. Every value
// here is made up.
import './temp-state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { clean, ownSecrets } from '../server/watcher-ollama.js';
import { scrub } from '../server/screen-text.js';

const env = {
  HOME: '/home/demo', EDITOR: 'vim', LANG: 'en_US.UTF-8', AUTH_MODE: 'password-login', SSH_AUTH_SOCK: '/tmp/agent.sock',
  DEMO_API_KEY: 'demo-Key-123', DATABASE_PASSWORD: 'Correct7Horse', BUILD_ID: 'a1b2c3d4e5f6a7b8c9d0e1f2',
  DEMO_TOKEN: 'short1',
};

test('the values of the environment that are secrets are found by name or by how they look', () => {
  assert.deepEqual(ownSecrets(env, []), ['a1b2c3d4e5f6a7b8c9d0e1f2', 'Correct7Horse', 'demo-Key-123']);
  assert.deepEqual(ownSecrets({}, ['--port', '7681', '--token=demo-Arg-4567', '--api-key', 'demo-Next-890', 'plain-word', 'z9y8x7w6v5u4t3s2r1q0p9o8']),
    ['z9y8x7w6v5u4t3s2r1q0p9o8', 'demo-Arg-4567', 'demo-Next-890']);
});

test('such a value is taken out wherever it is, and the rest stays', () => {
  const own = ownSecrets(env, []);
  assert.equal(clean('connected as app with Correct7Horse to db, build a1b2c3d4e5f6a7b8c9d0e1f2 in /home/demo', own),
    'connected as app with [redacted] to db, build [redacted] in /home/demo');
  assert.equal(clean('editor vim, mode password-login', own), 'editor vim, mode password-login');
});

test('a password that is said in a sentence is taken out, and what is said about one stays', () => {
  assert.equal(scrub('the staging password is Spring-demo-42 in case you need it'), 'the staging password is [redacted] in case you need it');
  assert.equal(scrub('The token was zz-demo-991, use it.'), 'The token was [redacted], use it.');
  for (const kept of ['The password is wrong.', 'the token is expired', 'The secret is not set', 'the password is in the vault', 'Your PIN is required']) assert.equal(scrub(kept), kept);
});

test('what the text gives to a name like a secret\'s is taken out wherever else it is printed', () => {
  assert.equal(scrub('$ export DEMO_API_KEY=demo-Key-4f9a1c7e\n$ echo "connecting with $DEMO_API_KEY"\nconnecting with demo-Key-4f9a1c7e\ndone'),
    '$ export [redacted]\n$ echo "connecting with $DEMO_API_KEY"\nconnecting with [redacted]\ndone');
  assert.equal(scrub('password: $PASSWORD\nuse $PASSWORD here'), '[redacted]\nuse $PASSWORD here');
});
