// The page secret a test server wrote into DTMUX_STATE_DIR.
import fs from 'node:fs';
import path from 'node:path';

export function pageSecret() {
  return fs.readFileSync(path.join(process.env.DTMUX_STATE_DIR, 'page-secret'), 'utf8').trim();
}

export function sendAuth(ws) {
  ws.once('open', () => ws.send(JSON.stringify({ t: 'auth', secret: pageSecret() })));
}
