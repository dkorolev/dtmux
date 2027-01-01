// How long the steps of a tracked tab took (server/steps.js), and the clock.

export function durationText(ms) {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 1) return 'under 1s';
  if (s < 60) return `${s}s`;
  const two = (n) => String(n).padStart(2, '0');
  if (s < 3600) return `${Math.floor(s / 60)}m ${two(s % 60)}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
  return `${Math.floor(s / 86400)}d ${two(Math.floor((s % 86400) / 3600))}h`;
}

// `running`: it goes on, so it counts up to now. Both clocks are the recording's.
export const elapsedOf = (span, running = false, now = Date.now()) => (span ? Math.max(0, (running ? Math.max(now - (span.skew ?? 0), span.to) : span.to) - span.from) : null);

// "GMT+1", or "UTC", as the browser names it.
export function zoneOf(at = Date.now()) {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? '';
  } catch {
    return '';
  }
}

// Calls `fn` at the start of each second while the page can be seen. -> stops it
const ticking = new Set();
let timer = null;
function arm() {
  if (timer || !ticking.size) return;
  timer = setTimeout(() => {
    timer = null;
    if (document.visibilityState !== 'hidden') for (const fn of [...ticking]) fn();
    arm();
  }, 1003 - (Date.now() % 1000));
  timer.unref?.();
}
export function onSecond(fn) {
  ticking.add(fn);
  arm();
  return () => ticking.delete(fn);
}
