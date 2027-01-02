// Entry point: sets up the toolbar and starts the terminal mode.
//   /                  tmux control mode, session "dtmux" (server default)
//   /?session=NAME     tmux control mode, another session
//   /?mode=shell       a plain shell without tmux
import { startTmuxMode } from './tmux-mode.js';
import { startShellMode } from './shell-mode.js';
import { bindTabStripWheel } from './tmux-util.js';
import { clearPageSecret, ensureSignedIn } from './page-signin.js';

const statusEl = document.getElementById('status');
const indicatorEl = document.getElementById('indicator');

// --- Toolbar extension point --------------------------------------------
// toolbar.addButton('Label', () => {...}) adds a control up top.
export const toolbar = {
  tabs: document.getElementById('tabs'),
  setStatus(text, cls = '') {
    statusEl.textContent = text;
    statusEl.className = `status ${cls}`;
  },
  setTitle(text) {
    statusEl.title = text;
  },
  isBad() {
    return statusEl.classList.contains('bad');
  },
  // Shows a short label, such as an armed tmux prefix; '' hides it.
  setIndicator(text) {
    indicatorEl.textContent = text;
    indicatorEl.hidden = !text;
  },
  addButton(label, onClick, { side = 'right', title } = {}) {
    const btn = document.createElement('button');
    btn.textContent = label;
    if (title) btn.title = title;
    btn.addEventListener('click', onClick);
    document.getElementById(`toolbar-${side}`).appendChild(btn);
    return btn;
  },
};

bindTabStripWheel(toolbar.tabs);

const params = new URLSearchParams(location.search);
const container = document.getElementById('terminal');
const start = params.get('mode') === 'shell' ? startShellMode : startTmuxMode;

function launch() {
  container.replaceChildren();
  try {
    window.app = start({
      container,
      toolbar,
      params,
      signInAgain: () => {
        clearPageSecret();
        location.reload();
      },
    }); // handy for debugging
  } catch {
    const line = document.createElement('p');
    line.textContent = 'The terminal could not start. Reload the page.';
    container.replaceChildren(line);
  }
}

ensureSignedIn(launch);

// A certificate close to its end, said in the toolbar. Asked again when the
// page comes forward and once an hour, so a tab left open hears of it and
// stops saying it after a renewal.
const certLine = document.createElement('span');
certLine.className = 'status';
certLine.hidden = true;
document.getElementById('toolbar-right')?.append(certLine);
function askCertificate() {
  fetch('/dtmux/health')
    .then((res) => (res.ok ? res.json() : null))
    .then((body) => {
      const warning = typeof body?.https?.warning === 'string' ? body.https.warning : '';
      certLine.textContent = warning;
      certLine.hidden = !warning;
    })
    .catch(() => {});
}
if (location.protocol === 'https:') {
  askCertificate();
  setInterval(askCertificate, 60 * 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) askCertificate();
  });
}
