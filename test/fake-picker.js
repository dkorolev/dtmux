// Draws a list like that of Claude Code, for a real terminal. Its name on the
// command line makes it one: node <this file> claude. What Enter does is told
// by one line. MODE: "frozen" ignores the arrows, "moves" has another session
// on top after the first arrow.
const rows = [['Sunrise notebook', '2 minutes'], ['Melody tests', '19 minutes'], ['River report', '1 day'], ['Museum archive', '4 days']];
let at = 1;
let open = true;
const mode = process.env.MODE ?? '';
const draw = () => process.stdout.write('\x1b[2J\x1b[H' + ['', '  Resume session', '', '  ⌕ type to search', '    work', '', ...rows.flatMap(([title, age], i) => [`  ${i === at ? '❯' : ' '} ${title}`, `    ${age} ago · HEAD · 1.2KB`, '']), '  space to preview · enter to resume · ctrl+a to show all projects · esc to close'].join('\r\n'));
process.stdin.setRawMode(true);
draw();
process.stdin.on('data', (bytes) => {
  const key = bytes.toString();
  if (key === '\x03') process.exit();
  if (!open) return process.stdout.write(`more:${JSON.stringify(key)}\r\n`);
  if (key === '\r') {
    open = false;
    return process.stdout.write(`\x1b[2J\x1b[HOPENED ${rows[at][0]}\r\n`);
  }
  if (key === '\x1b') return process.stdout.write('\x1b[2J\x1b[HCLOSED\r\n'), (open = false);
  if (mode !== 'frozen' && (key === '\x1b[A' || key === '\x1bOA')) at = (at + rows.length - 1) % rows.length;
  if (mode !== 'frozen' && (key === '\x1b[B' || key === '\x1bOB')) at = (at + 1) % rows.length;
  if (mode === 'moves' && rows.length === 4) rows.unshift(['Brand new', '1 minute']);
  setTimeout(draw, 20);
});
