#!/usr/bin/env node
// The recorder of a tracked tab, started by tmux (see server/tracker.js).
import { recordStdin } from '../server/cast-recorder.js';

recordStdin(process.argv.slice(2)).catch((err) => {
  console.error(err);
  process.exit(1);
});
