#!/usr/bin/env node
// dtmux — Dima's terminal multiplexer: a browser terminal over its own tmux.
//
//   dtmux [start]     start the daemon unless it is already running
//   dtmux kill|stop   stop it gently, taking its tmux sessions with it
//   dtmux restart     run the code on disk now, tmux and its shells untouched
//                     (--full: save the windows and end tmux too)
//   dtmux status      say whether it is running, and where
//   dtmux config      validate ~/.dtmux.yaml and print the effective config
//   dtmux tabs        list the open tabs; dtmux tab … reads and operates one
//   dtmux mcp         serve tracked tabs' summaries to an MCP client over stdio
//   dtmux mcp --control <tab ID>  one tab, to read and to type into, too
//   dtmux shell-integration zsh|bash   lines for the shell's rc file
import fs from 'node:fs';
import os from 'node:os';
import readline from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { isSea } from 'node:sea';
import { stringify } from 'yaml';
import { loadConfig, ConfigError, CONFIG_PATH } from '../server/config.js';
import { PID_FILE, LOG_FILE, STATE_DIR, ensureStateDir, keepPrivate } from '../server/paths.js';
import { codeFile, readSecret, writeCodeFile } from '../server/page-auth.js';
import { normalizeCode } from '../public/page-code.js';
import { openExternal } from '../server/open-external.js';
import { daemonSpawn, repoRoot } from '../server/locate.js';
import { SHELLS } from '../server/shell-integration.js';
import { journal } from '../server/debug-journal.js';
const HOST = '127.0.0.1';
const HEALTH_PATH = '/dtmux/health';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function die(msg, code = 1) {
  console.error(`dtmux: ${msg}`);
  process.exit(code);
}

function config() {
  try {
    return loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) die(err.message, 2);
    throw err;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// The daemon recorded in the pid file, if that process is still alive and is
// really dtmux (pids get reused).
function recordedDaemon() {
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
  } catch {
    return null;
  }
  if (!Number.isInteger(rec?.pid) || !isAlive(rec.pid)) return null;
  try {
    const cmd = execFileSync('ps', ['-p', String(rec.pid), '-o', 'command='], { encoding: 'utf8' });
    if (!/dtmux|server\/daemon\.js/.test(cmd)) return null;
  } catch {
    return null;
  }
  return rec;
}

// What answers on `port`: { app: 'dtmux', pid, ... }, { app: null } for
// something else, or null when nothing is listening.
async function probe(port) {
  try {
    const res = await fetch(`http://${HOST}:${port}${HEALTH_PATH}`, { signal: AbortSignal.timeout(1500) });
    const body = res.ok ? await res.json().catch(() => null) : null;
    return body?.app === 'dtmux' ? body : { app: null };
  } catch (err) {
    if (err?.cause?.code === 'ECONNREFUSED') return null;
    return { app: null };
  }
}

// The daemon's tmux server hands its environment to every shell it opens, so
// start it from a clean one, as launchd would, not from wherever `dtmux` ran.
// Inherited variables change how shells behave: zsh, for one, picks vi
// keybindings at startup when EDITOR mentions vi, and then Backspace cannot
// delete text the line had before you entered insert mode.
const KEEP_ENV = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'SSH_AUTH_SOCK'];
function daemonEnv() {
  const env = { LANG: 'en_US.UTF-8' }; // tmux mangles non-ASCII text without a UTF-8 locale
  for (const [k, v] of Object.entries(process.env)) {
    if (KEEP_ENV.includes(k) || k.startsWith('DTMUX_') || k === 'LANG' || k.startsWith('LC_')) env[k] = v;
  }
  return env;
}

async function start() {
  const { port } = config();
  const running = recordedDaemon();
  if (running) {
    if (running.port === port) {
      console.log(`dtmux is already running: http://${HOST}:${port}/  (pid ${running.pid})`);
    } else {
      console.log(
        `dtmux is already running on port ${running.port} (pid ${running.pid}), ` +
          `but ${CONFIG_PATH} now says ${port}. Run \`dtmux kill && dtmux\` to move it.`,
      );
    }
    return;
  }
  const other = await probe(port);
  if (other?.app === 'dtmux') {
    console.log(`dtmux is already running: http://${HOST}:${port}/  (pid ${other.pid})`);
    return;
  }
  if (other) die(`port ${port} is taken by something else; set another port in ${CONFIG_PATH}`);

  ensureStateDir();
  const out = fs.openSync(LOG_FILE, 'a', 0o600);
  keepPrivate(LOG_FILE);
  const [exec, args] = daemonSpawn(port);
  const child = spawn(exec, args, {
    cwd: process.env.HOME || (isSea() ? os.homedir() : repoRoot()),
    detached: true,
    stdio: ['ignore', out, out],
    env: daemonEnv(),
  });
  child.unref();

  for (let i = 0; i < 50; i++) {
    await sleep(100);
    const up = await probe(port);
    if (up?.app === 'dtmux') {
      journal('cli.start', { port, daemonPid: up.pid, spawnedPid: child.pid });
      console.log(`dtmux started: http://${HOST}:${port}/  (pid ${up.pid}, log ${LOG_FILE})`);
      return;
    }
    if (child.exitCode !== null) break;
  }
  journal('cli.start.failed', { port, spawnedPid: child.pid, exitCode: child.exitCode });
  die(`the daemon did not come up; see ${LOG_FILE}`);
}

// The running daemon: from the pid file, else whatever dtmux answers on the
// configured port.
async function runningDaemon() {
  let target = recordedDaemon();
  if (!target) {
    // No usable pid file: fall back to whatever dtmux answers on the configured port.
    const { port } = config();
    const up = await probe(port);
    if (up?.app === 'dtmux') target = up;
  }
  return target;
}

async function stop() {
  const target = await runningDaemon();
  if (!target) {
    console.log('dtmux is not running');
    return;
  }
  const started = Date.now();
  journal('cli.stop', { targetPid: target.pid });
  process.kill(target.pid, 'SIGTERM');
  for (let i = 0; i < 200; i++) {
    if (!isAlive(target.pid)) {
      journal('cli.stop.done', { targetPid: target.pid, elapsedMs: Date.now() - started });
      console.log(`dtmux stopped (pid ${target.pid}); its tmux sessions are gone`);
      return;
    }
    await sleep(100);
  }
  journal('cli.stop.timeout', { targetPid: target.pid, elapsedMs: Date.now() - started });
  die(`pid ${target.pid} is still running after 20s; see ${LOG_FILE}`);
}

// Soft restart from outside, so it works whatever code the running daemon
// has. SIGUSR2 asks it to hand over and start its successor. A daemon from
// before soft restarts dies of SIGUSR2 instead, and one that hangs is killed:
// either way only the daemon goes. tmux runs as its own process and keeps
// every session, and a fresh daemon attaches to it.
async function restart(full) {
  const target = await runningDaemon();
  if (!target) {
    console.log('dtmux is not running; starting it');
    return start();
  }
  if (full) {
    journal('cli.restart', { targetPid: target.pid, full: true });
    await stop();
    return start();
  }
  const port = target.port ?? config().port;
  journal('cli.restart', { targetPid: target.pid, full: false, port });
  process.kill(target.pid, 'SIGUSR2');
  for (let i = 0; i < 50 && isAlive(target.pid); i++) await sleep(100);
  let killed = false;
  if (isAlive(target.pid)) {
    killed = true;
    journal('cli.restart.sigkill', { targetPid: target.pid });
    console.log(`pid ${target.pid} did not hand over in 5s; stopping only it (tmux keeps running)`);
    process.kill(target.pid, 'SIGKILL');
    for (let i = 0; i < 20 && isAlive(target.pid); i++) await sleep(100);
  }
  // Its successor, if it started one.
  for (let i = 0; i < 30; i++) {
    const up = await probe(port);
    if (up?.app === 'dtmux' && up.pid !== target.pid) {
      journal('cli.restart.done', { prevPid: target.pid, newPid: up.pid, killed });
      console.log(`dtmux restarted: http://${HOST}:${port}/  (pid ${up.pid}; tmux kept running)`);
      return;
    }
    await sleep(100);
  }
  await start();
}

// What the running daemon says about its HTTPS page: { url, serving, problem,
// warning }, or null when it has none. The daemon is asked, not the config
// file, which may have changed since it started.
async function httpsPage(port) {
  const told = (await probe(port))?.https;
  if (!told || typeof told.host !== 'string' || !Number.isInteger(told.port)) return null;
  return { url: `https://${told.host}:${told.port}/`, serving: told.serving === true, problem: told.problem || null, warning: told.warning || null };
}

async function status() {
  const running = recordedDaemon();
  if (running) {
    console.log(`dtmux is running: http://${HOST}:${running.port}/  (pid ${running.pid})`);
    const secure = await httpsPage(running.port);
    if (secure?.serving) console.log(`HTTPS page: ${secure.url}`);
    else if (secure) console.log(`HTTPS page is off: ${secure.problem || 'not ready'}`);
    if (secure?.serving && secure.problem) console.log(`HTTPS: ${secure.problem}`);
    if (secure?.warning) console.log(`HTTPS: ${secure.warning}`);
  } else {
    console.log('dtmux is not running');
    process.exitCode = 1;
  }
}

function ask(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

// Ask for the code the page shows and write it. The code comes from the
// terminal, never from argv or a URL.
async function writeAllowCode({ signedInOk = false } = {}) {
  const typed = await ask(signedInOk ? 'Type the code the page shows, or press Enter if it is already signed in: ' : 'Type the code the page shows: ');
  if (signedInOk && !typed.trim()) {
    console.log('Skipping sign-in.');
    return;
  }
  const code = normalizeCode(typed);
  if (!code) die('that is not a dtmux code');
  ensureStateDir();
  writeCodeFile(codeFile(), code);
  // Say only what is known. Nothing here asks the daemon, and a dtmux with a
  // state folder of its own reads another file.
  if (recordedDaemon()) console.log('The page should connect.');
  else console.log(`The code is written in ${STATE_DIR}, but no running dtmux is recorded there. The page connects only if its dtmux uses that folder.`);
}

// Write the code, and nothing else: no page is opened and no daemon is
// started or looked for. The code is a file that the daemon reads when the
// page claims it, so signing in depends neither on the config file nor on
// the pid file.
async function allowPage() {
  await writeAllowCode();
}

// Open the page, the HTTPS one when the daemon serves it, then the same as allow.
async function openPage() {
  const running = recordedDaemon() ?? (await start(), await runningDaemon());
  if (!running) die('dtmux is not running');
  const secure = await httpsPage(running.port);
  if (secure && !secure.serving) console.log(`HTTPS page is off (${secure.problem || 'not ready'}), opening the plain page.`);
  const url = secure?.serving ? secure.url : `http://${HOST}:${running.port}/`;
  console.log(`Opening ${url}`);
  openExternal(url);
  await writeAllowCode({ signedInOk: true });
}

async function forgetSaved(id, session) {
  const running = recordedDaemon();
  if (!running) die('dtmux is not running');
  const url = new URL(`http://${HOST}:${running.port}/dtmux/forget-saved`);
  url.searchParams.set('id', id);
  if (session) url.searchParams.set('session', session);
  const secret = readSecret();
  if (!secret) die('the page secret is missing; restart dtmux');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'x-dtmux-cli': '1', 'x-dtmux-secret': secret },
    signal: AbortSignal.timeout(3000),
  });
  if (res.status !== 204) die(`could not forget saved tab ${id} (HTTP ${res.status})`);
  console.log(`Forgot saved tab ${id}`);
}

// Its output is the protocol's alone.
async function mcp(control = null) {
  const { serveStdio } = await import('../server/mcp.js');
  await serveStdio({ control });
  process.exit(0);
}

function showConfig() {
  const cfg = config();
  console.log(`# ${CONFIG_PATH}${fs.existsSync(CONFIG_PATH) ? '' : ' (missing; defaults)'}`);
  process.stdout.write(stringify(cfg));
}

const restartLine = isSea()
  ? 'start this binary again; tmux, its windows and shells keep running'
  : 'run the code on disk now; tmux, its windows and shells keep running';
const USAGE = `usage: dtmux [start | open | allow | restart [--full] | kill | stop | status | config | models [install] | tabs | tab … | mcp | shell-integration zsh|bash]

  start    start the daemon unless it is running (the default)
  open     open the page, then read the code it shows and sign this browser in
  allow    read the code the page shows and sign that browser in, without opening a page
  restart  ${restartLine}
           (--full: save the windows as dotted tabs and end tmux as well)
  kill     stop it gently; its tmux sessions end with it (alias: stop)
  status   is it running, and on which port
  forget-saved <id> [session]  remove a saved tab without taking over the browser session
  config   validate ${CONFIG_PATH} and print the effective config
  models   which local models dtmux uses, and whether they are there
  models install  download those that are missing, through Ollama
  tabs     list the open tabs, their terminals and IDs (--json)
  tab status|screen|view|ask|send  read one tab, change its view, or type into
           it after your yes (dtmux tab --help)
  mcp      serve the summaries of tracked tabs, read-only, to an MCP client
           over stdin and stdout; works with the daemon stopped
  mcp --control <tab ID>  let an MCP client read and operate this one open
           tracked tab, and no other; each action is previewed first
  shell-integration zsh|bash  print lines for your shell's rc file, so a tab
           glows when a long command ends: green, or red when it failed
           (dtmux shell-integration zsh >> ~/.zshrc)`;

// Not top-level await: the single binary's bundle is CommonJS.
async function cli() {
  const cmd = process.argv[2] ?? 'start';
  const commands = { start, kill: stop, stop, status, config: showConfig, mcp };
  const args = process.argv.slice(3);
  if (cmd === '-h' || cmd === '--help' || cmd === 'help') console.log(USAGE);
  else if (cmd === 'restart' && (args.length === 0 || (args.length === 1 && args[0] === '--full'))) await restart(args[0] === '--full');
  else if (cmd === 'shell-integration' && args.length === 1 && SHELLS[args[0]]) process.stdout.write(SHELLS[args[0]]);
  else if (cmd === 'forget-saved' && (args.length === 1 || args.length === 2)) await forgetSaved(...args);
  else if (cmd === 'open' && args.length === 0) await openPage();
  else if (cmd === 'open') die('dtmux open reads the code from the terminal; do not put the code on the command line', 2);
  else if (cmd === 'allow' && args.length === 0) await allowPage();
  else if (cmd === 'allow') die('dtmux allow reads the code from the terminal; do not put the code on the command line', 2);
  else if (cmd === 'tabs' || cmd === 'tab') {
    process.stdout.on('error', () => process.exit(1)); // such as "| head"
    const { tabCommand } = await import('../server/tab-commands.js');
    process.exitCode = await tabCommand(cmd === 'tabs' ? ['tabs', ...args] : args);
  } else if (cmd === 'models' && (args.length === 0 || (args.length === 1 && args[0] === 'install'))) {
    const { installModels, modelsStatus, showModels } = await import('../server/local-models.js');
    let status = await modelsStatus();
    if (args[0] === 'install' && status.ollama !== 'missing') {
      let last = '';
      status = await installModels({ say: ({ pull }) => {
        const line = pull?.state === 'downloading' ? `${pull.tag} ${pull.percent}%` : '';
        if (line && line !== last) console.log((last = line));
      } });
    }
    console.log(showModels(status));
    process.exitCode = status.ollama === 'missing' || status.pull?.state === 'failed' || (args[0] === 'install' && status.models.some((m) => !m.installed)) ? 1 : 0;
  } else if (cmd === 'mcp' && args[0] === '--control') {
    if (args.length !== 2 || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(args[1])) die('--control needs the ID of one tracked tab. "Copy dtmux ID" in the menu of the tab has it.', 2);
    await mcp(args[1]);
  } else if (!commands[cmd] || args.length) die(`unknown command "${process.argv.slice(2).join(' ')}"\n${USAGE}`, 2);
  else await commands[cmd]();
}

cli().catch((err) => {
  console.error(err);
  process.exit(1);
});
