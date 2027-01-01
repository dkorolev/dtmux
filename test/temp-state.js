// Imported before anything of server/: its files then go to a folder of their
// own, not to ~/.dtmux.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-state-'));
Object.assign(process.env, { DTMUX_STATE_DIR: dir, DTMUX_CONFIG: path.join(dir, 'none.yaml') });
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
