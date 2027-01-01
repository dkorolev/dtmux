// How a tracked remote tab is recorded: on its machine, by a small helper
// (remote-recorder.py) that is fed by the machine's own tmux. So it goes on
// while this computer is asleep or offline, and remote-follow.js catches up.
//
//   @dtmux_tracked  there: session option, 1 once its shell is recorded, for
//                   good, so another pane never takes over a closed one's place
//   @dtmux_rec      there: pane option, the recording: "<n>-<seconds>-<random>"
//
// A recording is named here, by the attach that starts it. One that finds
// it under way leaves it alone. A new shell, on the same machine or on
// another, is always a new recording.
import { randomInt } from 'node:crypto';
import { readRepoFile } from './assets.js';
import { shellQuote } from './agent-resume.js';
import { attachCommand } from './remote-config.js';
import { quote } from './tmux-control.js';

export const RECORDER = 'server/remote-recorder.py'; // embedded in the binary too
export const REMOTE_REC = /^\d{1,10}-\d{9,11}-\d{1,10}$/;
const DIR = '~/.dtmux/tracked';

export const newRecording = (now = Date.now()) => `0-${Math.floor(now / 1000)}-${randomInt(1, 2 ** 31)}`;

// tmux holds on to the output while nobody reads the pipe, so a recorder that
// is killed is started again, but not for ever.
const RECORD_SH = `#!/bin/sh
# Written by dtmux: records this tracked tab. $1 recording, $2 size, $3 pane
n=0
while [ $n -lt 20 ]; do
  since=$(date +%s)
  python3 -I ${DIR}/recorder.py record "$@" && exit 0
  [ $(($(date +%s) - since)) -gt 60 ] && n=0
  n=$((n + 1))
  sleep 1
done
command -v python3 >/dev/null && why='the recorder keeps stopping' || why='python3 is not installed on the machine'
tmux set-option -p -t "$3" @dtmux_rec_error "$why"
`;
const RESIZE_SH = `#!/bin/sh
# Written by dtmux: notes a tracked tab's new size for its recorder.
umask 077
for x in "$@"; do
  rec=\${x%%=*}
  case $rec in ''|*/*|.*) continue ;; esac
  [ -d ${DIR}/"$rec" ] && printf '%s\\n' "\${x#*=}" > ${DIR}/"$rec"/size
done
exit 0
`;

// Run before each attach, with installInput() on stdin. Each file is replaced
// whole, so a recorder that is starting never reads half of one.
export const INSTALL =
  `umask 077; mkdir -p ${DIR} && chmod 700 ~/.dtmux ${DIR} && cd ${DIR} && ` +
  `printf '%s' ${shellQuote(RECORD_SH)} > record.new && mv -f record.new record.sh && ` +
  `printf '%s' ${shellQuote(RESIZE_SH)} > resize.new && mv -f resize.new resize.sh && ` +
  'cat > recorder.new && mv -f recorder.new recorder.py && echo installed';
export const installInput = () => readRepoFile(RECORDER).toString('utf8');

// The attach command of a tracked tab. What it adds runs in the command list
// that makes the shell, before tmux reads anything from it.
export function trackedAttach(rec = newRecording()) {
  if (!REMOTE_REC.test(rec)) throw new Error('Not a recording');
  const pipe = `exec sh ${DIR}/record.sh '#{@dtmux_rec}' '#{pane_width}x#{pane_height}' '#{pane_id}'`;
  const sizes = `sh ${DIR}/resize.sh #{P:#{?@dtmux_rec,#{@dtmux_rec}=#{pane_width}x#{pane_height},} }`;
  const commands = [
    ['if', '-F', '#{@dtmux_tracked}', '', `set @dtmux_tracked 1 ; set -p @dtmux_rec ${rec}`],
    // A pipe that is in use, ours or not, is left alone.
    ['if', '-F', '#{&&:#{@dtmux_rec},#{==:#{pane_pipe},0}}', `set -pu @dtmux_rec_error ; pipe-pane -O ${quote(pipe)}`],
    ['set-hook', '-g', 'window-layout-changed[78]', `if -F ${quote('#{@dtmux_tracked}')} ${quote(`run-shell -b ${quote(sizes)}`)}`],
  ];
  return attachCommand(commands.map((words) => `${words.map(shellQuote).join(' ')} \\; `).join(''));
}

// The read-only stream. The helper goes along with the request, so what runs
// there is always this version's, installed or not.
export function followCommand(source) {
  const load = `import os\nb = b''\nwhile len(b) < ${source.length}:\n c = os.read(0, ${source.length} - len(b))\n if not c: raise SystemExit(4)\n b += c\nexec(compile(b, 'dtmux', 'exec'))`;
  return `exec python3 -I -c ${shellQuote(load)} follow`;
}
export const recorderSource = () => readRepoFile(RECORDER);
