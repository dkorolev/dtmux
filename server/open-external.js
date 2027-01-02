// Open a URL with the OS default browser, not whatever browser shows the page.
import { spawn } from 'node:child_process';

export function openExternal(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [u.href]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', u.href]]
        : ['xdg-open', [u.href]];
  // Where a link leads is the person's business. The log gets the kind only.
  console.log(`open a ${u.protocol.slice(0, -1)} link`);
  // Report failures: a silent `open` that does nothing is hard to tell apart
  // from a click that never arrived.
  // What the opener prints can name the host or a folder of the person's, so
  // none of it is kept.
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', (e) => console.error(`open failed: ${e.code || 'error'}`));
  child.on('exit', (code, signal) => {
    if (code || signal) console.error(`open exited ${code ?? signal}`);
  });
  child.unref();
}
