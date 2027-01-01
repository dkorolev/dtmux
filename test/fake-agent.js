// A coding agent at its prompt, for a real terminal: node <this file> claude. It knows
// /exit and Ctrl+C the way Claude Code does, and writes each byte that it gets to
// LOG. MODE: "busy" is at work, "once" ends at the first Ctrl+C, "confirm" asks
// before it exits, "stays" does not exit, "unlisted" does not know the command, "deaf"
// ignores Ctrl+C. "below" lists commands under its prompt, as others do. DRAFT: what is in its prompt already.
import fs from 'node:fs';
const { MODE: mode = '', DRAFT = '', LOG } = process.env;
let [input, busy, asks, armed, typedAt] = [DRAFT, mode === 'busy', false, 0, 0];
const rule = '─'.repeat(40);
const draw = (hint = '') => {
  const above = ['⏺ The tests passed.', '', ...(busy ? ['✻ Working… (3s · esc to interrupt)', ''] : [])];
  const list = input.startsWith('/') && mode !== 'unlisted' ? ['/exit    Exit the CLI', '/context  Show what fills the context'].map((l, i) => `${i ? '    ' : '  ❯ '}${l}`) : [];
  const rows = asks ? ['Background work is running. Exit anyway?', ' ❯ 1. Exit anyway', '   2. Stay', '', 'Enter to confirm · Esc to cancel'] : [...above, ...(mode === 'below' ? [] : list), rule, `❯ ${input}${input && '\u00a0'}`, rule, ...(mode === 'below' ? list.map((l) => l.replace('❯', ' ')) : []), hint || '  auto mode on'];
  process.stdout.write(`\x1b[2J\x1b[H${rows.join('\r\n')}${asks ? '' : `\x1b[${above.length + (mode === 'below' ? 0 : list.length) + 2};${input.length + 3}H`}`);
};
const leave = () => {
  process.stdout.write('\x1b[2J\x1b[HBye.\r\n');
  process.exit();
};
process.stdin.setRawMode(true);
draw();
process.stdin.on('data', (bytes) => {
  const text = String(bytes);
  fs.appendFileSync(LOG, `${JSON.stringify(text)}\n`);
  if (text === '\x03') {
    if (mode === 'deaf') return;
    if (mode === 'once' || Date.now() - armed < 800) return leave();
    if (busy) busy = false;
    else armed = Date.now();
    input = '';
    return draw(armed ? '  Press Ctrl-C again to exit' : '');
  }
  if (text === '\r' && Date.now() - typedAt > 120) {
    if (input !== '/exit' || mode === 'stays') input = '';
    else if (mode === 'confirm') asks = true;
    else return setTimeout(leave, 700);
  } else if (!asks) [input, typedAt] = [input + text.replace('\r', ' '), Date.now()];
  draw();
});
