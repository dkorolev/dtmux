# dtmux

Dima's terminal multiplexer: the xterm.js browser terminal over tmux control
mode, run as a background daemon with its own tmux server.

```
npm install
bin/dtmux.js            # start the daemon (no-op if it is already running)
bin/dtmux.js restart    # run the code on disk now; tmux and every shell keep running
bin/dtmux.js restart --full   # save the windows as dotted tabs, end tmux, start again
bin/dtmux.js kill       # stop it gently; its tmux sessions end with it
bin/dtmux.js status
bin/dtmux.js open       # open the page and sign this browser in
bin/dtmux.js allow      # sign in the page that is already showing a code
bin/dtmux.js config     # validate ~/.dtmux.yaml, print the effective config
bin/dtmux.js mcp        # serve the summaries of tracked tabs to an MCP client
```

`npm link` puts `dtmux` on your PATH.

## Single binary

`npm run binary` writes `dist/dtmux`: one file, the Node runtime plus dtmux, the
page and node-pty. It does not read `node_modules`, so a cleanup that deletes
those directories leaves it running. `npm run binary -- --install` copies it
to `~/Library/Application Support/dtmux/dtmux-bin`, points `~/.local/bin/dtmux`
(and a Homebrew `dtmux` symlink, when that is what is on `PATH`) at it, and
writes `~/.dtmux/use-binary`. A daemon started from the checkout then hands
over to that file on its next start, and tmux stays up. `DTMUX_FROM_SOURCE=1`
skips the hand-over, for running the checkout itself.

The binary is the kind of machine that built it. Building downloads the
pinned Node from nodejs.org once, into `dist/`, and refuses the archive
unless its SHA-256 matches the pin. A soft restart runs the
same binary again; rebuild, install, then `dtmux restart`, to pick up edits.
The page's commit is the one the binary was built from. A remote tab opened
before the switch keeps its `node …/dtmux-remote.js` command until it is
opened again.

Then open http://127.0.0.1:7778/. `?session=NAME` opens another tmux session
and `?mode=shell` opens a plain shell, as before. The server answers only
this machine, and the page refuses to be shown in a frame. `localhost` and
`[::1]` redirect to `127.0.0.1` on the same port.

The first time in a browser, the page shows a 16-character code. Run
`dtmux allow` in a terminal and type that code. `dtmux open` opens the page
and then asks for the code the same way. `dtmux allow` works whatever the
state of `~/.dtmux.yaml`. A dtmux that runs with its own `DTMUX_STATE_DIR`
needs the same variable for `dtmux allow`. The page keeps the sign-in, so the
bookmark works after that, including across restarts. A private window needs
the code again. To sign every browser out, delete `~/.dtmux/page-secret` and
restart dtmux. An active tmux page left open from before this sign-in
reloads itself within about ten seconds of the restart. A page in plain
shell mode from before, and a tab that shows it is open elsewhere, need a
reload by hand.

## HTTPS

An optional `https` block serves the same page a second time, over HTTPS,
on a port of its own and under a name of your own.

```yaml
https:
  host: dtmux.example
  port: 7777
  cert: /path/fullchain.pem
  key: /path/privkey.pem
```

The page is then at `https://dtmux.example:7777/`. The plain address
`http://127.0.0.1:7778/` does not change in any way. The name must resolve
to 127.0.0.1, and dtmux still listens on this computer only. dtmux does not
request a certificate. You provide one that covers the name, and its key in
a file that only you can read. `~/` at the start of a path is your home.

Each address needs its own sign-in code, as a browser keeps the two apart.
`dtmux open` opens the HTTPS page when it works and the plain one
otherwise, and `dtmux status` shows both.

A renewed certificate is taken within a few seconds, with no restart. One
that is wrong, or not valid yet, does not displace a certificate that
works. From 14 days before the end of the certificate, `dtmux status`, the
log and the HTTPS page say so. Trouble with the certificate or the port
never stops dtmux: the plain page keeps working and `dtmux status` says
what is wrong. A change of the `https` block itself takes effect at the
next restart.

dtmux can tell that it serves the certificate and that its dates hold. It
cannot tell whether your browser trusts it or whether the name resolves.
The log names neither your domain nor your files. Two places do hold the
name: the health check on the plain port, which any program on this
computer can ask, and `~/.dtmux/https.json`, which only you can read and
which also holds the two paths.

## Config: `~/.dtmux.yaml`

```yaml
port: 7778   # integer, 1..65535; the default
```

A missing or empty file means the defaults. Anything else must match the
schema exactly: unknown keys, wrong types, out-of-range values, duplicate
keys and YAML syntax errors all stop `dtmux` with every problem listed (exit
code 2). If you change the port while dtmux runs, `dtmux` tells you so;
`dtmux kill && dtmux` moves it.

**Settings** (click or right-click the blue `dtmux` › Settings…) edits the
connectors, the `remotes:` below, field by field: colors (with a picker),
labels and the rest, an empty field meaning the default. Save checks the
whole file first and refuses an invalid one, saying why; it writes the
file in place, comments kept (aligned trailing comments lose their
alignment). Tabs take a new color or label at once. Settings also shows
gh (the check image, with Rebuild) and which container runtime is in use.

## Remote sessions

A tab can live on a remote machine instead of this one. Right-click (or
long-press) `+` for a new tab on one of the remotes in `~/.dtmux.yaml`; its
tabs wear its color. Nothing about a remote is built in: how to reach its
controller, the key and the machine's lifetime are all in the config. Three
kinds so far (see `server/remote-kinds.js`):

```yaml
remotes:
  cloud:                        # the name tabs remember: [a-z0-9-]
    kind: vm-ctl                # a VM per tab, made by vm-ctl
    controller: [ssh, cloud, vm-ctl]            # required: how to run the controller
    seed: ~/.ssh/cloud.seed     # required: caller seed, fed on stdin, never in arguments
    plan: small                 # required: create --plan
    image: Ubuntu 24.04         # optional: create --image
    ipv4: false                 # optional: create --ipv4 (else IPv6 only)
    ttlSeconds: 86400           # optional: the VM is deleted this long after it is made
    hostPrefix: dtmux           # optional: new VMs are <hostPrefix>-<8 hex>
    user: ubuntu                # optional: ssh login
  hetzner:
    kind: devbox-ctl            # an account per tab on one host, made by devbox-ctl
    controller: [ssh, devbox, devbox-ctl]
    address: your.hetzner.dns.name       # required: where to ssh into an account
  sandbox:
    kind: sandbox               # a VM without root, behind an SSH tunnel, for some minutes
    label: Sandbox
    controller: [ssh, gateway.example, vms]   # required: the gateway that makes them
    image: sandbox-image        # required: the snapshot their disks are copied from
    loadKey: load-tunnel-key    # required: the image's command that takes the tunnel and its key
    selfDestruct: self-destruct # the image's command that has it ask the gateway for its own deletion
    identity: ~/.ssh/id_ed25519 # required: its .pub is let in
    # What the form starts with, all optional; without it, the form asks.
    minutes: 50                 # it is deleted this long after it is made
    sizes:                      # the provider's plans to choose from, and what to call them
      small: 1 GB of memory, 1 CPU
      large: 4 GB of memory, 2 CPUs
    plan: small                 # the one chosen at first
    proxy: user@proxy.example   # an SSH server; all traffic leaves through it
    proxyKey: ~/.ssh/proxy      # the key for it
    proxyExit: any              # or the IPv4 address to be seen as
    proxyHostKey: ssh-ed25519 … # else the one in ~/.ssh/known_hosts
    signIns: [codex]            # ticked at first, of claude, codex and grok
    claudeToken: ~/.env:NAME    # a `claude setup-token` token; a file, or NAME= in one
  # every kind, optional:
  #   label: Cloud              # shown on the page (default: the name)
  #   color: "#c58af9"          # tab tint (default: purple for vm-ctl, orange for devbox-ctl)
  #   identity: ~/.ssh/id_ed25519   # ssh -i
  #   jump: cloud               # ssh through this host, e.g. to reach IPv6
  #   attach: …                 # what ssh runs there (default: the machine's tmux)
```

`remotes` is read on every use, so edits count without a restart.

- **A new tab makes a new machine.** Cloud VMs cost money, so they are
  confirmed first. The tab's terminal shows the progress, then lands on the
  machine. A create is managed (run id `dtmux-<host>`), so a dropped
  connection to the controller, or a restart in the middle, waits for that
  same operation rather than making a second VM. A devbox account
  (`devbox-user-NNNNNN`) takes seconds and is free. Every controller call is
  short and has a time limit, so a connection that dies silently is noticed
  and retried.
- **The shells run in the machine's own tmux** (session `dtmux`, status line
  off, mouse on; installed with apt if missing). The ssh connection can go
  away (the laptop sleeps or reboots, dtmux restarts, you Disconnect the
  tab) and everything there keeps running.
- **Rejoining is quick.** A tab remembers its machine's address, so
  reopening it goes straight to ssh; the controller is asked only when that
  address does not answer. ssh connections are shared and kept open for
  hours (ControlMaster), so rejoining reuses one instead of logging in again:
  under a second where a fresh login takes several. dtmux never forwards the
  ssh agent or X11 to a machine it manages, whatever `~/.ssh/config` says.
  A program on that machine cannot use the keys of your agent.
  A remote X11 program will not show on this computer either.
- **Sandboxes** ask first. The tab shows a form with the minutes to live, the
  size and the SSH tunnel for going to the internet, filled in from the config; Esc closes it and nothing is
  made. Making one takes a few minutes. Nobody in it has root, and its traffic
  leaves through the proxy or not at all. The proxy's key is sent there once
  and kept in memory, out of reach of the login user; it is never in the
  arguments of a command. The first shell says that it is a sandbox and its
  location, with the IP address; `sandbox` says it
  again. The end of its time is in its name (`agent-sandbox-<8 hex>-<unix
  time>`): 10 and 2 minutes before, its screen says so, and then the daemon
  deletes the VM and its disk, with a tab open or not, and looks again for 15
  minutes, should either turn up late. An entry of the config that is wrong stops
  this only for its own machines. **That takes a running
  dtmux**: while this computer sleeps, an overdue one stays and keeps costing. After a
  reboot of the VM the key is gone, and with it the network: make a new one.
  ssh to it takes only the host key that came with it, and forwards nothing
  (`server/sandbox.js`, the form in `server/dialog.js`).
- **What a sandbox starts with** is chosen in the same form. *Repositories*:
  type or paste a folder on this computer, or an address (`https://`,
  `http://`, `ssh://`, `git@host:path`), and Enter adds it; several at once
  work too. Each is cloned here, with this computer's access, into a
  temporary folder, and that copy goes to `~/NAME` there before the first
  shell starts. The sandbox gets no key or login for them. Of a folder,
  only what its branches reach is taken, and if it is not clean the form
  asks: take it as it is, only what is committed, or not at all. Files that
  git ignores never go. The settings of that folder's own `.git` are not used,
  as they can name programs to run. *Claude, Codex, Grok Build auth*: each signs that
  agent in as you, and whoever works in the sandbox can read it. Claude uses
  `claudeToken`; of the other two the login of this computer is copied
  without the part that renews it, so that no sandbox can sign this computer
  out (`server/repos.js`, `server/signins.js`).
- **Lifetimes.** Cloud VMs are deleted `ttlSeconds` after they are made.
  devbox accounts are deleted after 24 hours with no change in their home,
  so a connected tab touches `~/.dtmux-alive` there every 30 minutes. A tab
  whose machine is gone says so and offers to make a new one.
- **Panes are the machine's.** In a remote tab, splitting (with any key or
  command bound to `split-window`) splits the machine's own tmux, side by
  side or one above the other as asked, in the directory you are in there;
  no shell starts on this computer. Prefix keys bound to moving between panes
  (`select-pane -L/-R/-U/-D`, `select-pane -t :.+`, `last-pane`), zooming
  (`resize-pane -Z`) and closing one (`kill-pane`, after the page asks) act
  there too, whatever keys they are on. The last pane is kept: deleting the
  machine is the tab menu's. How: dtmux types made-up keys into the tab,
  which the machine's tmux is set up to read as those commands (the default
  `attach` command, so a tab gets them when it next connects); a split
  made here is undone at once by a hook (`after-split-window[77]`). See
  `server/remote-keys.js`.
- **Shift+Enter works there** (a new line in Claude Code). The machine's
  tmux would keep a program's request for enhanced keys to itself, so the
  page sends Shift+Enter in a remote tab as the enhanced key (`ESC [13;2u`),
  and the machine's tmux is set to pass such keys on (`extended-keys
  always`, with the `extkeys` terminal feature set before attaching).
- **gh on the machine.** Right-click a remote tab › **gh…** opens a small
  panel drawn in text: who `gh` is logged in as on this computer, whether that
  token passes a check in a clean container, and who `gh` is on the
  machine. **Instrument gh** logs the machine's `gh` in with this computer's
  token (and makes git use it for github.com); **Un-instrument gh** logs it
  out again and takes it out of git. The token goes over ssh's stdin, never
  in a command line; on the machine `gh` keeps it in
  `~/.config/gh/hosts.yml` (mode 600). A machine without a `gh` that runs
  (a devbox's snap `gh` does not, for homes outside `/home`) gets one in
  `~/.local/bin`; shells started before that need `hash -r` or a new shell.
  That install is a pinned `gh` release, and the download is refused unless
  its SHA-256 matches the pin.
  The clean check runs `gh` in a tiny container (`dtmux-gh-check`: Alpine
  with `github-cli`) under the first runtime that works: Apple
  `container`, then podman, then docker. The base image is pinned by
  digest. `github-cli` is not pinned to a package version: it comes from
  the signed package index of that Alpine release. It is built on first use, and
  shown building (in the panel, and in Settings with its log); Settings ›
  Rebuild builds it again from scratch.
- **Rename** is on every tab's menu, live or dotted: the label turns into a
  text field, Enter keeps the name, Esc does not.
- **Copy dtmux ID** is on every live tab's menu. The same ID appears in the
  tab tooltip and identifies the window across disconnects and renames.
- **Delete, not close.** A remote tab has no Close: right-click it for
  **Delete the VM / account…** (live or dotted), which deletes the machine,
  and the tab goes with it. A live tab turns red and shows its terminal
  while deletion runs, and for five seconds after it succeeds, then closes.
  If deletion fails, the tab stays open. It works
  on a stuck tab too. Every delete asks
  you to type four random digits it shows, then **Confirm delete** (or
  Enter); a single press of Enter on a red button is not enough. The daemon
  issues those digits and checks them itself, once and for a minute, so a
  delete sent without the right code is refused and the tab stays.
  **Disconnect** keeps the machine, with a dotted tab to join it again.
- **Ctrl+D deletes; a crash does not.** When the last shell on the machine
  exits by itself (Ctrl+D, `exit`), the machine is deleted and the tab
  closes. Its tmux tells that apart from being killed: it keeps an ended
  pane for a moment, and only a last shell that exited without a signal
  leaves a marker (`~/.dtmux-ended`) as tmux ends. When the tmux was killed
  instead (out of memory, a tool's `tmux kill-server` or `kill-session`, a
  signal to the shell), was only detached, or cannot be asked, nothing is
  deleted: the tab stays with **Reconnect** (a new tmux, your files
  untouched) and **Delete the VM… / account…** (the terminal takes Enter and
  `d` for the same; `d` then asks for the four digits too), as it does when
  the connection is down and you press Ctrl+C. The page hears of it at once
  through a tmux format subscription on the window option
  `@dtmux_remote_state`. A custom `attach:` leaves no marker, so it never
  deletes on its own.
- **Agents survive a killed tmux.** Every minute while a remote tab is
  connected, its helper writes down the coding agents running in the
  machine's tmux (Claude Code, Codex, the Cursor agent) as a script on the
  machine, `~/.dtmux/restore.sh`: each agent's directory and the command
  that resumes it with the same flags. Claude Code is resumed by its exact
  session, read from `~/.claude/sessions/<pid>.json`. When the tab finds the
  tmux gone (out of memory, `tmux kill-server`, a restart), it shows what ran
  there, with any `oom` lines from the user journal since, and offers a new
  tmux with them resumed and this tab attached to it (Enter), a new empty one
  which this tab also attaches to (`n`), or the usual choices (Ctrl+C).
  Either of those starts the tmux this tab attaches to, and a later drop
  joins that same tmux without asking. The script is moved aside first
  (`~/.dtmux/lost-<time>.sh`), so
  `sh ~/.dtmux/lost-<time>.sh run` still resumes them later. A plain `ssh`
  login gets the same report from a line dtmux adds to `~/.bashrc`, while no
  tmux runs there: `sh ~/.dtmux/restore.sh run && tmux attach -t dtmux`.
  Only with the default `attach:` (`server/remote-agents.js`).
- **Every delete is logged.** Whatever deletes a machine (the page, a tab,
  the sweep) writes a line to `~/.dtmux/dtmux.log` first, saying why, and
  another once it is done.
- **No VM is left behind.** Every machine dtmux makes is recorded in
  `~/.dtmux/machines.json` the moment its name is known (a tab closed while
  its machine is still being made records it all the same). Every 2 minutes
  the daemon deletes recorded cloud VMs that no tab, live or dotted,
  stands for in two checks in a row: tabs that went without Delete (tmux's
  own kill-window, a crashed helper) take their VM with them too. A devbox
  account without a tab is left alone (logged once): devbox-ctl deletes it
  after 24 idle hours anyway. Machines dtmux did not make are never touched.
- **Uptime.** A tab's tooltip counts from when its machine was ready, not
  from when the tab opened.
- Host keys go to `~/.dtmux/known_hosts`, not your own: VM addresses are
  reused, and a new VM's old entry is dropped when it is made.

## Lifecycle

- dtmux talks to its own tmux server (`tmux -L dtmux`), separate from any tmux
  you run by hand. It still reads your `~/.tmux.conf`. To look at its sessions
  from a shell, run `tmux -L dtmux ls`.
- **Every pane comes back.** A window of several panes, saved by a stop or
  a Disconnect, reopens whole: the same panes in the same layout, each in
  its directory and on its git branch, its coding agent resumed, the same
  pane active (`server/window-panes.js`). A remote tab needs none of this:
  its panes live on in the machine's tmux.
- `dtmux kill`, a plain `kill <pid>` (SIGTERM, or SIGINT), or a hard restart
  from the page first saves every tmux window of every session (name,
  directory, tab order, and a long unique id kept in the window option
  `@dtmux_id`; for a window of several panes, every pane: its directory,
  git branch and coding agent, and the window's layout), then closes the browser connections, runs
  `tmux -L dtmux kill-server` (the shells in its panes get SIGHUP), removes the
  pid file and exits. Hard restart (click or right-click the blue `dtmux` at the top
  right) does that and then starts a new
  daemon on the same port, running the code as it is on disk; open pages
  reconnect by themselves.
- Soft restart, in the same menu, starts the new daemon without touching tmux: every
  session, window and shell keeps running, and open pages reattach with
  their terminals still on screen. The panes' kitty keyboard state (which
  keeps Shift+Enter working in Claude Code) is handed to the new daemon in
  `~/.dtmux/handover.json`, used only if the tmux server is still the same.
- **Reboots and crashes.** Every 30 s the daemon writes down what is open
  (`~/.dtmux/live-windows.json`: windows, directories, branches, remote VMs,
  and each coding agent's resume command from its command line). A stop that
  cannot list the windows itself (at a reboot tmux may be gone first) saves
  them from there, and a start after a crash or power loss recovers them
  from there. Either way they come back as dotted tabs. Programs and
  scrollback on this machine do not survive a reboot; remote tabs do, since
  their shells run in the VM's tmux.
- **dtmux.app: login, logout and permissions** (macOS). `sh macos/install.sh`
  installs `dtmux.app` (`macos/dtmux-app.swift`), an invisible app the
  LaunchAgent `com.dima.dtmux` runs at login to start dtmux, and
  `dtmux-tmux`, dtmux's own copy of the installed tmux, both in
  `~/Library/Application Support/dtmux/`. macOS asks for privacy
  permissions ("tmux would like to access data from other apps") on behalf
  of the tmux server, so dtmux runs its tmux as `dtmux-tmux`: give that,
  and `dtmux.app`, Full Disk Access once (System Settings > Privacy &
  Security > Full Disk Access > +) and nothing in dtmux asks again, while
  any other tmux on the Mac gets no more than before. Running `install.sh`
  again keeps both, and so their permissions, unless the app's source or
  the installed tmux changed. `DTMUX_TMUX_BIN` makes dtmux use another tmux.

  Once, after the first `install.sh`:

  1. Open the folder and the Full Disk Access list (Finder hides
     `~/Library`, so go there with `open`, or with Cmd+Shift+G in a file
     picker):
     ```sh
     open "$HOME/Library/Application Support/dtmux"
     open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
     ```
  2. Drag `dtmux-tmux` and `dtmux` (the app) from that Finder window into
     the list, and check that both are switched on.
  3. Restart dtmux from the app, so its tmux server is `dtmux-tmux`. A soft
     restart is not enough: it keeps the tmux server that was running. This
     ends the shells in local tabs; they come back as dotted tabs, and
     remote tabs reconnect.
     ```sh
     dtmux kill && launchctl kickstart -k gui/$(id -u)/com.dima.dtmux
     ```
  4. Check: `ps -axo args | grep '[d]tmux-tmux'` shows the tmux server as
     `…/dtmux-tmux -L dtmux …`, not `/opt/homebrew/bin/tmux`.
  Before a logout, restart or shutdown, macOS asks the app to quit; it holds
  that until `dtmux kill` has stopped gently (coding agents closed with
  Ctrl+C and their exact resume commands written down, windows saved), at
  most 25 s, so nothing is left to the moment when every process gets
  SIGTERM at once. If the logout is then cancelled, it starts dtmux again a
  minute later.

## Tabs that glow

A tab lights up when something in it wants a look, and stays lit until it
has been in front of you for a moment. The browser tab's title counts them:
`(3) dtmux`. Hover a glowing tab for what happened.

- **A long command ended**: green when it succeeded, red when it failed (with
  its exit code), for commands that ran 10 s or more. This needs the shell
  to mark where commands start and end (OSC 133, as iTerm2, VS Code and
  kitty read too). Once:
  ```sh
  dtmux shell-integration zsh >> ~/.zshrc    # or: bash >> ~/.bashrc (bash 4.4+)
  ```
  Prompts that already send OSC 133 (with the exit code in `D`) work as they are.
- **A program sent a notification**: amber. OSC 9 (iTerm2), OSC 777
  (`notify`, as Ghostty), OSC 99 (kitty), also wrapped in tmux passthrough,
  which is how Claude Code sends them under tmux (set its notifications to
  `iterm2`).
- **The bell** in a tab you are not on underlines it.

While you are on the page, an alert from another tab also shows as a popup.
While you are away, it is a desktop notification, once **Desktop
notifications** is on in the dtmux menu (the browser asks to allow them);
clicking one goes to that tab. The glow is the window option `@dtmux_alert`,
so it outlasts a reload and a soft restart. dtmux reads pane output only
while a page is connected, and a remote tab's machine tmux keeps OSC
notifications to itself, so there only the bell comes through.

## Tracked tabs

A tracked tab is a tab that dtmux records from its first byte and summarizes
while it runs. To open a local one, right-click `+` and choose **New tracked
tab**. This works from the idle page too. See below for tabs
[on a remote machine](#tracked-tabs-on-a-remote-machine).

A red dot marks the tab. The dot is hollow when nothing is being recorded.
The tab's header also shows Waiting, Logged out or Failed when the tab may need
you. Waiting means that a question on the screen needs your answer.

A tracked tab has two views. One is its terminal, and the other is the
[split view](#split-view) with the summary and a field for instructions beside
the terminal. Click or tap the header of the tab you are on to flip between
them. From the keyboard, press Enter or Space on the focused header. Each tab
keeps the view you left it in. **Split view** and **Show terminal** in the menu
(right-click or long-press the header) do the same and also work for tabs in
the background.

The summary shows the tab's state, what it is doing and, under **Earlier**, what
it did before, newest first. If you scroll down to read, new entries do not move
your place. The clock on top is this computer's, with its time zone. Other times
say how long ago something was. Point at one, focus it with the keyboard or tap it
to see the full local date and time in the same place.

Idle means that nothing is running and the tab can take its next
command or request, whatever finished before. Recognition may be imperfect, so
check the terminal before you rely on a state or summary.

Commands and their output are shown as code. Models are asked to put them in
single backticks, and dtmux recognizes the wording of its fixed rules, also in
older summaries. Everything else in a summary is plain text, so links and other
Markdown stay as they are. Stored summaries are not changed.

### Split view

**Split view**, in the tab's menu, puts a field for instructions and the
summary beside the live terminal. The field stays at the
top. Below it is what the tab is doing now, and then what it did before, the
newest first. If you scroll down to read, new messages do not move your place.

The terminal is the same one, only narrower, and other tabs keep their size. In a
small window it is below the summary, and in a very small one it is hidden. Drag the
line between them to resize both. Escape while dragging puts it back, and a
double-click gives the usual size. With the keyboard, move to the line with Tab and use
the arrow keys, Home and End. The browser remembers the size for each tab. This
needs a tmux that can size one window for one client, such as 3.7.

The terminal in a split view is for looking. You can scroll it, select text and
copy it with Cmd+C. What you type, dictate or paste goes to the instruction. To
type in the terminal itself, click **Show terminal**. A click on the tab's header
flips between the two. dtmux keeps the view of each tab while the tab is open, and
[`dtmux tab view`](#tabs-from-the-terminal) changes it too.

The instruction works as described in
[Ask a model to draft input](#ask-a-model-to-draft-input).

### Coding agents

For a coding agent, such as Claude Code or Codex, the summary is a short report
quoted from its terminal. Below what it is doing now, the report lists what is
done, decisions with the reasons the agent gave, what is still open and what is
next. Lines with nothing to say are left out. The local model only picks which
of the agent's own sentences to show, and fixed rules do so when it is off.

**Agent's model**, **Quota** and **Context** repeat what the agent's status line
shows now, or a Codex `/status` box right above its input box. dtmux does not
look them up anywhere else, and leaves out what is not on the screen. The line
**summarized by** names what wrote the summary, not the agent's model.

**Earlier** folds repeated summaries into one row with a count. Open the row for
its other wordings and details.

Each summary says how long its step took, under its time and next to the state.
A step is measured by the recording, from its first output to its last, so the
time you took to answer is no part of it. While the tab is working the time
counts up. A time with `~` in front was worked out from the recording later,
for a summary from before dtmux was restarted. Where the output is no longer
there, no time is shown.

#### Replay a step

The time of a step is a button. Point at a step to watch it. After a moment dtmux
plays that part of the recording beside it, from a second before the step to its
end, and shortens silences to a second. It shows the whole screen at once, so you
see where things happen. It never types anything into the tab, and it goes away
when you do.

Click the time or the replay to open it over the page, as large as fits. On a
touch screen tap the time, and with the keyboard press Enter on it. Then you can
pause, change the speed and seek. A two-finger swipe to the right goes forward and
one to the left goes back. **Readable** makes the text larger and follows the
part of the screen where the program writes, and **Whole screen** goes back. Close
it with Escape, with ✕ or with a click elsewhere.

A replay shows only what is in the recording. When its start is not kept any more
or a part is missing, it says so. For a very long step only the last part is
played. The player is [beecast](https://github.com/dkorolev/beecast), built into
dtmux, with nothing fetched from elsewhere.

When a tool that Claude Code called waits for you in a window of its own, the
tab reads as waiting and says where and for what, for as long as that call is
out. A recap that Claude Code shows by itself after a pause, the commands an
agent offers while you type one, a blinking mark and a running clock are not
news. A line that a narrow terminal broke is read in one piece.

While Claude Code or Codex shows its list of sessions to resume, the tab reads as
waiting for you to choose one. The titles in that list are of other work, so they
are kept out of summaries, stored files and what the local model is given, also
after the list was closed and has scrolled up.

`opencode run` takes one request and leaves when it is done. While it runs, the
summary names its latest tool and the files it wrote. Once the shell is back, the
summary quotes what OpenCode said at the end, or says that it said nothing, was
interrupted or stopped with an error. The tools it ran are not taken for
commands that you typed.

When a coding agent exits, the summary says so once the shell is back, and that
the session can be resumed if the agent printed how. A suspended agent and one
that lost its connection are told apart. The resume command and its session ID
stay on your screen only. dtmux keeps them out of summaries, stored files and
what the local model is given.

A command that ran at the shell prompt is summarized as what ran and how it came
out, such as "Ran npm test. Output was 17 tests passed." Of several lines it
gives the last, and of a command that printed nothing it says "No output." dtmux
reads this off the screen itself, and no model is asked about a command that
ran. What is still being typed at the prompt is not treated as news.

Point at a part of the summary to read what it is. "summarized by fixed rules"
means that dtmux saw for itself what happened and asked no model for that line.

### Recordings

- Recordings are asciicast v2 files in `~/.dtmux/recordings`. Choose **Copy
  recording folder** in the tab's menu, also under **More…** in the summary, to
  get the path, and play a file with `asciinema play`.
- Keystrokes are not recorded. Everything the terminal prints is recorded,
  including echoed input and any secrets. Only your user account can read the
  files.
- Recording continues while no browser is connected and through a soft
  restart. It ends when the shell closes. Reopening a dotted tab starts a new
  recording in the same history of summaries.
- Only the shell that the tab started with is recorded, even if you split the
  tab. Ordinary and watched tabs are never recorded. A remote tab is recorded
  only if you opened it as a [tracked one](#tracked-tabs-on-a-remote-machine).
- Each recording keeps its newest 8 files. A new file starts after the write
  that takes the current one past 4 MiB, so files can be slightly larger.
- Recordings of closed shells are deleted after 7 days. The oldest are deleted
  sooner if closed recordings take more than 2 GiB together.
- Replay is best effort where files meet. Each later file starts with a
  picture of the screen, which can repeat a little of the output.

### Tracked tabs on a remote machine

A tab on a VM made by `vm-ctl` can be tracked too. Right-click `+` and choose
**New tracked … VM…**, next to the ordinary choice. The cost, lifetime and
confirmation are the same. The choice is there for remotes of the kind `vm-ctl`
that use the default `attach` command. An ordinary tab never becomes a tracked
one.

The VM records its own terminal, so recording goes on while this computer is
asleep, offline or turned off. When dtmux reaches the VM again, it copies what
is missing and summarizes on this computer what happened in the meantime. The
past comes first in the history, with the times at which it happened, and what
is on the screen now comes last.

- **What you see.** The summary says how far the VM is, such as Waiting for the
  machine, Connecting or Catching up. A state such as Idle is shown as current
  only while dtmux hears from the VM and its recorder runs. While the VM cannot
  be reached, the summary says **Not connected** and when the VM was last heard
  from, and the header shows no status. The last known summary stays visible.
- **What is caught up with.** While it records, the VM also keeps the screen as
  text when output comes to rest, another program starts, or the screen is
  cleared, and now and then during long output. These are samples, so something
  that was on the screen only briefly can be missed. One catch-up stores at most
  40 summaries, and the local model words at most 12 of them. Fixed rules word
  the rest, or all of them when the model is off.
- **On the VM.** The files are in `~/.dtmux/tracked`, readable only by the VM's
  user. Each recording keeps its newest 16 files of about 4 MiB and up to 4 MiB
  of screen samples. They are deleted with the VM. If older output is gone
  before it was copied, the history says that part of the recording was lost.
- **On this computer.** The copies are in the tab's folder with the other
  recordings and follow the same rules, but keep 16 files each. Summaries stay
  after the VM is deleted.
- **Reopening.** Disconnecting the tab stops the copying and not the recording.
  Reopening it goes on with the same recording while its shell is still there. A
  new shell or a new VM starts a new recording.
- **Requirements.** The VM needs `python3`, which Ubuntu 24.04 includes. dtmux
  sends its recorder over the tab's SSH connection. It opens no port, puts no key
  or model on the VM, and never types into the terminal. If recording fails, the
  tab still works and the summary says why.

Recordings contain everything the terminal prints, including any secrets. They
travel only over SSH, and summaries are made on this computer.

### Stored summaries

Summaries are kept in `~/.dtmux/recordings/<tab ID>/summaries.jsonl`, whether
they came from the rules or a model. An agent's report is kept with its summary.
A summary that only repeats what was just stored is not stored again, and
neither is a change of quota, context or model alone. The summary uses the
latest 50 and folds them further.

dtmux never deletes or shortens these files. They outlast the recordings, and
closing or forgetting a tab keeps them too. Only your user account can read
them. Delete a tab's folder yourself if you no longer want its history. If a
summary cannot be written, the split view says so, dtmux tries again, and the
recording goes on.

### Tabs from the terminal

These commands work on the open tabs from any terminal on this computer. They do
not open or take over a page, and they bring no tab to the front.

```bash
dtmux tabs                          # the open tabs, their terminals and IDs
dtmux tab status @3                 # what each terminal of a tab is doing
dtmux tab screen %5                 # the text of one terminal, secrets masked
dtmux tab recap %5                  # what happened there, by two local models
dtmux tab recap %5 --final          # and one recap from those two, by a hosted model
dtmux tab view @3 split             # or terminal
dtmux tab ask @3 "run the tests"    # a preview, and then your yes
dtmux tab send @3 "make test"       # the same for one exact line
```

A tab is named by its `@` number, by the `%` number of a terminal in it, by its
dtmux ID or the first four or more characters of that, or by its exact name. A dot
is the terminal that the command runs in. If a name fits more than one tab, nothing
is done and the command lists them. `dtmux tabs` and `dtmux tab status` take
`--json`.

`dtmux tab recap` tells what happened in one terminal: a headline, up to four
phases and what is open. Two local models read the newest 400 lines apart from
each other, in parts and then as a whole, and both answers are shown, because one
can be wrong where the other is not. dtmux says by its rules what the terminal is
doing now, and the models do not decide that. The text loses its secrets before
a model gets it, and each answer loses them again. Nothing leaves this computer.
It needs Ollama with both models, about 10 GB, which `dtmux models install`
downloads.

`DTMUX_RECAP_MODELS` names other local models, separated by commas. A recap
takes 15 to 45 seconds.

With `--final`, a hosted model writes one recap from those two and says where
they disagree. This is the only part that leaves the computer, and only when you
ask for it. The hosted model gets the two recaps and what dtmux says the terminal
is doing. It gets no line of the terminal. The recaps have lost their secrets by
then and are cleaned once more.

```bash
dtmux tab recap %5 --final
```

The model is `deepseek-v4.1-flash-fast` of [OpenCode Go](https://opencode.ai), or
the one that `DTMUX_RECAP_FINAL_MODEL` names. dtmux first asks the service whether
the model trains on requests or keeps them, and sends nothing unless it says no
to both. The key is `OPENCODE_GO_API_KEY` in the environment, else the line of
that name in `~/.env` or in the file that `DTMUX_ENV_FILE` names. dtmux reads no
other line of that file and writes the key nowhere.

`dtmux tab view` works for tracked tabs, also with no page open. An open page
follows within about a second. What you typed as an instruction stays, and a line
that was already previewed has to be previewed again. If text is being sent just
then, the page waits until that is done.

`ask` and `send` need a tracked tab on this computer with a single terminal. They
show the tab, the program and exactly what would be typed or pressed, and ask you.
Only `y` or `yes` goes on. If the tab changed meanwhile, nothing is typed. With
`--preview`, or when there is no terminal to answer in, they only show the preview,
and in a pipe they mask what looks like a secret. `ask` uses the local model
described in [Ask a model to draft input](#ask-a-model-to-draft-input).

### Read summaries over MCP

`dtmux mcp` lets an MCP client on this computer read the summaries of open and
closed tabs. It works while the daemon is stopped. Add it to your client's
configuration as a local stdio server.

```json
{
  "mcpServers": {
    "dtmux": {
      "command": "dtmux",
      "args": ["mcp"]
    }
  }
}
```

Use the full path of `dtmux` if your client does not find it. If you run dtmux
with your own `DTMUX_STATE_DIR` or `DTMUX_TMUX_SOCKET`, set the same variables
in the server's `env`.

| Tool            | What it returns                                                |
| --------------- | -------------------------------------------------------------- |
| `list_tabs`     | Tabs with their name, directory, status and latest summary, most recently active first or by ID. Filter by `query` or `status` |
| `get_summaries` | One tab's summaries, newest or oldest first. Filter by `since`, `until`, `states`, `source` or `text`. Records from earlier versions can have the state `done` |

A coding agent's summary can also have a `report` with `done`, `decisions`,
`open`, `next`, `agent`, `agent_model`, `quota` and `context`. The last four are
from the time of that summary. `source` is what wrote the summary.

A tab on a remote machine also has `machine` and `last_contact_at`. Anything that
happened on the machine after that time is not in its summaries yet.

Both return pages. Pass `next_cursor` as `cursor` to the same tool to continue.
`get_summaries` stops a long search early and says so with `search_incomplete`,
and `next_cursor` continues that too. It also returns a `newer_cursor`. Keep it
and pass it to `get_summaries` later to get only the summaries added since.

To go through every tab, call `list_tabs` with `order` set to `tab_id`. In the
default order, a tab that gets a summary between two pages moves to the front
and can be missed. IDs never change, so every tab that had a summary when you
started is listed once. A cursor keeps the order it came from.

```json
{ "order": "tab_id", "limit": 100 }
```

These `get_summaries` arguments find the failures of one tab since a given time.

```json
{
  "tab_id": "<id from list_tabs>",
  "states": ["error"],
  "since": "2026-12-30T09:00:00Z",
  "limit": 50
}
```

The server is read-only and opens no network port. It cannot control a terminal
and never returns recordings. Summaries describe terminal output, so a client
that sends them to a hosted model shares that information.

### Operate one tab over MCP

An agent that you talk to can operate one tracked tab for you, also while you do
not look at it. This is off until you add it to the agent's configuration.
Right-click the tab and choose **Copy MCP control config**, then paste the result
into the configuration of a client on this computer.

```json
{
  "mcpServers": {
    "dtmux-control": {
      "command": "dtmux",
      "args": ["mcp", "--control", "00000000-0000-4000-8000-000000000000"]
    }
  }
}
```

Copying turns nothing on. The client can read and operate only this tab, and it
needs no key. If dtmux runs with its own `DTMUX_TMUX_SOCKET`, `DTMUX_STATE_DIR` or
`DTMUX_CONFIG`, the copied text has them in `env`, so keep them. To take the access
away, remove the entry and restart the client.

| Tool                  | What it does                                              |
| --------------------- | --------------------------------------------------------- |
| `get_status`          | Says in a sentence or two what the tab is doing, with the program, the open list and its highlighted row, and the last summary |
| `get_summaries`       | Returns the stored history of this tab                    |
| `read_screen`         | Returns the text on the screen, with secrets masked       |
| `preview_instruction` | Works out what to type or press for plain words           |
| `preview_input`       | Takes one exact line, or keys by name                     |
| `execute_action`      | Does what a preview showed, once                          |
| `cancel_action`       | Drops a preview                                           |

`list_tabs` is there as well and lists only this tab. A conversation can go like
this.

1. You ask how it is going. The agent calls `get_status` and reads it out.
2. You say "open the latest session". The agent calls `preview_instruction` and
   tells you what would be pressed.
3. You say yes. The agent calls `execute_action` with the ticket of that preview,
   and tells you what changed on the screen and what the tab is doing now.

Each input needs its own preview and approval. Enter can only be the last key of an
action, so what comes after it is previewed anew.

A preview changes nothing in the terminal. Its ticket works once, for five
minutes, and only in the same connection. The checks are those of the
[instruction field](#lists-questions-and-keys), except that the tab need not be in
front. The tab is not selected and your browser keeps its connection. The tab has
to be open, tracked, on this computer and a single terminal. When the client
leaves, dtmux presses no more keys.

The agent is told to ask you before each action, but dtmux cannot check that it
did. Use a client that you trust, and let it ask before it calls
`execute_action`. What the agent reads goes to the model that it uses. Titles of
saved sessions are left out, except the one that your instruction means or those
it could mean. dtmux can miss a secret on the screen.

### Local model

Summaries work without a model by using fixed rules. For better ones, install
[Ollama](https://ollama.com) and get the models. Everything stays on this
computer.

**Settings**, in the menu at the top right, has a **Local models** section. It
says whether Ollama is there and which models are, and one button downloads all
that are missing. The same from a terminal is one command.

```bash
dtmux models            # what is there
dtmux models install    # download what is missing
```

| Model        | Size   | For                                |
| ------------ | ------ | ---------------------------------- |
| `gemma3:1b`  | 0.8 GB | the summary of a tracked tab       |
| `gemma4:e4b` | 6.6 GB | instructions and `dtmux tab recap` |
| `qwen3.5:4b` | 3.3 GB | `dtmux tab recap`                  |

dtmux downloads a model only when you ask in one of these two ways, and only
these three. They come from Ollama's registry through the Ollama of this
computer. dtmux does not install Ollama itself.

The terminal shows everything as it is. A summary and the text for a model do
not. dtmux takes out common forms of passwords, tokens and keys, a password that
is said in a sentence, and every value of its own environment and arguments that
is named like a secret or looks like one. What the text itself gives to such a
name, as in `export API_KEY=…`, is taken out wherever else it is printed. The
answer of a model is cleaned in
the same way before it is stored. dtmux cannot recognize every secret.

When a program shows a question, or a coding agent has ended its turn, the
summary quotes the question or the start of the answer instead of asking the
model.

If the model cannot be used, the rules write the summary. The split view says
what is wrong and when the model is asked again. dtmux keeps trying while the
tab is open, less often each time. It waits at most a minute when Ollama is
unavailable and at most five minutes when the model's answers are unusable.

dtmux uses an Ollama service that is already running and leaves it alone. If
none is running, dtmux starts the installed Ollama on demand for a tracked tab
or a draft preview, and stops it when it is no longer needed.

#### Your own model

The line for an [instruction](#ask-a-model-to-draft-input) can be written by a
program that you choose, in place of the local model. A local model of this
size gets simple commands right and is often wrong where something has to be
worked out, so a larger model is worth it there. Give its command in
**Settings**, under **Local models**, or name it in `~/.dtmux.yaml`.

```yaml
instructions:
  command: my-model --quiet   # any command line
  name: my model              # what dtmux calls it, optional
```

dtmux runs the command for each instruction and writes the request to its
standard input. That is your instruction, the kind of program in the tab and the
recent text of the tab with secrets taken out as above. The program prints one
line, the command to type, and exits. It can ask back with a line that starts
with `ASK:`. dtmux waits up to 45 seconds. A message to a coding agent is your
own words and is not given to the program.

Where the request goes from there is up to that program, so choose one that you
trust with what your terminal shows. The setting is read for each instruction,
and **Settings** says which program is in use. dtmux itself knows no provider.

Set these variables when you start dtmux to change the defaults.

| Variable              | Effect                                                    |
| --------------------- | --------------------------------------------------------- |
| `DTMUX_SUMMARY_MODEL` | Installed model for summaries, or `off` to use only rules |
| `DTMUX_CONTROL_MODEL` | Installed model for drafting input                        |
| `DTMUX_OLLAMA_PORT`   | Port on 127.0.0.1 of a running Ollama. dtmux then never starts one |

## Ask a model to draft input

A model can draft a command or a message to a coding agent. It is a local one
unless you set [your own](#your-own-model). This works in a tracked tab on this
computer with a single terminal. Tabs on a remote machine are not given
instructions.

1. Start at an empty shell or coding agent prompt. For a list or a question see
   [below](#lists-questions-and-keys).
2. Use the field at the top left of a [split view](#split-view).
3. Describe what you want and click **Preview**. Enter alone starts a new line.
   Cmd+Enter or Ctrl+Enter does it all with one key, as described
   [below](#one-key).
   The button says **Checking…** while dtmux looks at the terminal and
   **Thinking…** while a model works, with the seconds if it takes a while.
   **Cancel** or Esc stops it.
4. Review the draft and edit it if needed. The model can be wrong, and nothing
   is sent until you approve it.
5. Click **Paste + Enter** to submit it, or press Cmd+Enter in the preview
   (Ctrl+Enter where there is no Cmd key). **Cancel** or **Discard draft** drops it.

dtmux pastes the whole line at once, exactly as you see it, and then presses
Enter once. It does not use your clipboard. Just before each of the two steps it
checks that the same program is still there. If anything changed, or an
answer is lost, it stops, says how far it got and never tries again by
itself.

A draft is one line of up to 2048 characters. Editing the request
discards the draft. If you switch tabs, lose the connection or change the program
in the tab, the draft cannot be sent until you preview again. What you typed and
did not send stays with its tab until you reload the page.

Right above the buttons a colored box says how it went: what was sent, or that
nothing was sent and why. If text was pasted but not submitted, or dtmux cannot
tell, it says so. In a split view its room is always there, so nothing below it
moves, and until it has something to say it tells what the keys do.

A draft for a shell is read by that shell first, without running any of it. A
line that the shell cannot read is not offered and not sent.

#### One key

Cmd+Enter in the instruction, or Ctrl+Enter, drafts the line and sends it with
that one key. There is no second step. While the model works, Esc or **Cancel**
stops it and nothing is sent. The box then says which line was sent.

What you sent off this way goes on when you look at another tab. The line is
drafted and typed into the tab it was asked for, and each tab can have one of
its own under way. Only a lost connection ends it. Keys for a list are pressed
only while its tab is in front.

The **Preview** button never sends by itself. Nor does a draft that dtmux made
while you had an edited line of your own, or the second look of a
[long list](#lists-questions-and-keys).

### Lists, questions and keys

In a tracked tab on this computer an instruction also works where there is no
empty prompt, so you do not have to go to the terminal. With Claude Code's or
Codex's list of sessions open, say "choose the latest", "open the second one" or a
word of a title. In other lists and questions say "yes" or "the last option". You
can name keys as well, such as "press down twice, then Enter" or "press Ctrl+C",
in any program. "Just highlight it" and "don't press Enter yet" stop before Enter.

1. **Preview** shows what is chosen and which keys that takes. Nothing is pressed
   yet.
2. **Send keys**, or Cmd+Enter, presses them. **Stop** ends it early.
3. The box says which keys were pressed, what changed on the screen, and what the
   terminal shows now. If nothing changed or dtmux cannot tell, it says that.

dtmux presses one key at a time and checks on the screen that the highlight moved
as it should. It presses Enter only while the item you approved is highlighted. If
the list, the question above it, the program or the tab changed, it stops and says
how far it got. If the item is out of view, dtmux goes there first and asks you
again before it chooses. Nothing is typed into a field for a password, a key or a
code.

Plain requests are worked out on this computer. For the rest a model names an item
or keys from a fixed set, and never a command. It can ask you a question instead.
Titles of saved sessions are never sent to it, only how old they are.

### Leave a coding agent

In a tracked tab on this computer, say "leave Claude Code and go back to the
shell", "exit the agent" or "quit Codex", or type `/exit`. dtmux works this out
itself. The words are never sent to the agent as a message, nor to a model.

- **At an empty prompt** the preview is to type `/exit` and press Enter. dtmux
  presses Enter only once the agent lists `/exit` as a command.
- **While the agent works**, or shows no prompt, the preview is Ctrl+C, up to
  twice. The second one is pressed only if the same agent is still open. Say
  "force quit Claude Code" to choose this yourself. Typing `/exit` never turns into
  Ctrl+C.
- **With unsent text or an open question** nothing is pressed, and dtmux says what
  is in the way.

dtmux checks the tab, the terminal and the agent's process before each key, so no key
is meant for the shell that comes back. It says that the agent exited only after its
process is gone. Otherwise it says that the agent is still open or that it does
not know, and does nothing more by itself.

### Dictation

The field works with the Dictation of macOS. In a browser with speech
recognition there is a **Dictate** button, too. It adds what you say to the
instruction, where you can edit it, and never previews or sends anything. Click
**Stop** and review the text before you preview it. Until then you cannot preview
or send, and a draft from before needs a new preview. Switching tabs or hiding
the page stops it at once.

If the browser can recognize your language on this computer with what is
installed, it does. Otherwise it may send the audio to its speech provider, such
as Google or Apple, so dtmux asks you each time before it listens. dtmux never
gets the audio and never downloads a speech model.

A message to a coding agent keeps your wording. Only an opening such as "Ask it
to" is removed. If the model changes anything else, the preview uses your own
words and says so.

When you click **Preview**, the local model receives your request, the kind of
program that will get the input, and the recent text of this terminal. That is
the screen and up to 30 lines above it, cut to the latest 40 lines and about
3,000 bytes. You can ask about what is on the screen, such as "show the failing
file". dtmux masks session IDs and common forms of passwords, tokens and keys
first, but it cannot recognize every secret. The text is not stored, logged or
shown in the preview, and it never includes other tabs or summaries.

To return to a coding agent that you left, type "resume the coding agent",
"resume Claude" or "resume Codex" at the shell prompt. dtmux takes the session
from the line that the agent printed as it left and drafts a plain command such
as `claude --resume <session>`. No model is needed. Launch flags on that line
are not repeated, so add those that you want in the preview. If the tab does not
show a session, naming Claude or Codex drafts the command that lists its
sessions. dtmux never guesses one.

## Popups

A popup about a tab (the resume command an agent printed as it left, the
branch a reopened tab was put back on) shows on that tab only, and goes
away when you switch tabs. Popups about dtmux itself show whatever the tab.

## One page per session

A session is shown in one page at a time. Opening it in another browser (or
another tab) takes it over: the older page drops its tabs and terminals and
shows **Switch to this page**, which takes the session back. So the tab
order, which each browser remembers on its own, never has two pages
disagreeing about it.

## Text selection

Click or right-click the blue `dtmux` at the top right (or long-press it) to choose
how a drag in a terminal works; the same menu has the soft and hard restarts.
**Mouse integration**: programs that ask for the mouse (tmux, vim, coding
agents) get the clicks and drags. **Mouse selection**: the page selects the
text itself, instantly, for Cmd+C, whatever the program wants; the wheel
still goes to the program. In mouse selection Ctrl+C copies too while text
is selected (and interrupts, as ever, when nothing is). Links open with a
click in mouse selection, and with Cmd+click in either mode (with mouse
integration a program that wants the mouse gets plain clicks). Mouse
selection is the one for remote tabs, where the VM's tmux would otherwise do the
selecting, a round trip away. Option+drag selects text in either mode.

## Text size

The same menu has a **Text size** row: − and + step it a pixel at a time
and leave the menu open, and the percentage between them (of the default
13px) goes back to 100%. Cmd+= / Cmd+- / Cmd+0 in a terminal do the same.
The size is remembered in this browser. The panes and tmux's window size follow at once,
and again whenever the page's pixel ratio changes (the window moved to
another screen, or the page zoomed), so the last rows never end up below
the pane, out of sight.

### A soft restart is always enough

Any change to dtmux itself (server, page, dependencies) is picked up by a
soft restart; a hard restart is only for tmux itself (a new tmux binary, or
a fresh tmux server environment). Three things keep it that way:

- The page reloads itself when it reconnects to a daemon serving different
  page files (`build`, a fingerprint of `public/`, in `hello` and `idle`).
  tmux keeps the running windows, and dtmux saves the toolbar order on disk.
- `dtmux restart` works whatever the running daemon's code. It sends
  SIGUSR2, which asks for a soft restart; a daemon from before soft
  restarts dies of it instead, and one that does not hand over in 5 s is
  killed. Either way only the daemon goes, since tmux is its own process,
  and a fresh daemon attaches to it.
- The hand-over file is versioned. A newer daemon takes the sections it
  knows; one it cannot read is skipped, costing only Shift+Enter state.

Keep these working when changing dtmux: never let the page depend on
in-memory daemon state that is not in tmux, on disk, or in the hand-over.
- The next `dtmux` reopens nothing by itself. The saved windows show up as
  dotted tabs. Clicking one opens a new window with that name, in that
  directory. While saved windows exist and the session does not, opening the
  page does not create an empty session either: it shows the dotted tabs and
  a "Start new session" button, and the first dotted tab you click becomes the
  session's first window. Saved windows you never reopen stay saved
  across later restarts. A live window that looks exactly like a saved one
  (same name, directory and naming) takes its place, so the shell tmux opens
  to start a session does not pile up copies.
- Tabs, dotted ones included, can be dragged to reorder them. The mouse
  wheel over the strip scrolls them sideways. The order is
  saved by dtmux for each session, including dotted remote tabs, and follows
  the session across browsers. tmux renumbers its live windows to match, so
  prefix + digit follows the tabs. A tapped dotted tab opens in its own slot,
  and tabs stay put while the page reconnects or dtmux restarts.
- Tab switches that take 500 ms or more emit diagnostics in the browser
  console and, for slow tmux replies or state refreshes, in
  `~/.dtmux/dtmux.log`. Match entries by request ID. Add `debugTabs=1` to the
  page's URL query for every switch and for browser pointer, drag, and click
  events. Set the browser console to show debug or verbose messages.
  A stale page reload and other client logs show in the browser console when
  debug messages are on. Only a client log that means trouble is also written
  to `~/.dtmux/dtmux.log`. The debug journal in `~/.dtmux/debug-journal.jsonl`
  is off unless `DTMUX_DEBUG_JOURNAL=1`. That setting is read on a full start.
  A soft restart keeps the environment of the daemon it replaces, so
  `DTMUX_DEBUG_JOURNAL=1 dtmux restart` does not turn the journal on.
- Right-click **+** and choose **Watch remote tmux…** to open a green,
  read-only tab for an existing tmux session. Paste a command such as
  `ssh -t my-host 'tmux attach -r -t work'`, or enter `my-host/work`.
  The host must already be trusted and reachable with non-interactive SSH. Closing or disconnecting the watcher
  leaves the remote session running. A disconnected watcher keeps its slot
  as a dotted tab and can be reopened with a click.
- Right-click a tab for its menu. A click on the selected tab does nothing,
  unless it is a [tracked tab](#tracked-tabs). On a live tab, Disconnect saves the window
  (name, directory, id) and closes it, so it turns dotted in place; tapping
  it starts it again. Disconnecting the last window leaves the page showing
  the dotted tabs, with nothing running. On a dotted tab, Reopen starts it
  and Forget removes it for good.
- Coding agents come back where they were. When a window with Claude Code,
  Codex or the Cursor agent closes (Disconnect, Hard restart, `dtmux kill`),
  dtmux first asks the agent to quit (Ctrl+C until it leaves) and catches
  the resume line it prints, then saves it with the window's directory and
  git branch. Tapping the dotted tab opens the window there, switches the
  checkout back to that branch if nothing can be hurt (no uncommitted
  changes, no other window in that checkout; otherwise it says why not),
  and types the resume command. Launch flags carry over, the
  no-questions-asked ones included (`--dangerously-skip-permissions`,
  `--dangerously-bypass-approvals-and-sandbox`, `--yolo`, `--force`, model,
  sandbox and approval modes): what the agent's own line leaves out is added
  from the command it was started with. The dotted tab's tooltip shows the
  exact command.
- Hovering a tab shows each pane's directory, how long it has been open, and
  what runs there, coding agents by name.
- While the daemon is away, the page reconnects by itself three times a second
  and shows the command that starts it again.
- When Claude, Codex or the Cursor agent prints its resume command, a bubble
  shows the command with the directory and git state; clicking it copies the
  command.
- State lives in `~/.dtmux/`: `dtmux.pid`, `dtmux.log`,
  `saved-windows.json`, and briefly `handover.json` during a soft restart.
  The directory is readable only by your user account, and so are the files
  dtmux writes there. A custom `DTMUX_STATE_DIR` is made private to your user
  account in the same way.

Environment overrides, mostly for testing: `DTMUX_CONFIG`, `DTMUX_STATE_DIR`,
`DTMUX_TMUX_SOCKET`, `DTMUX_SESSION` (default session name, `dtmux`),
`DTMUX_TMUX_BIN`.

## Layout

| Path                       | Role                                                 |
| -------------------------- | ---------------------------------------------------- |
| `bin/dtmux.js`             | CLI: start, open, allow, kill, status, config, mcp   |
| `bin/entry.js`             | dispatch inside the single binary                    |
| `script/build-binary.mjs`  | builds that binary                                   |
| `server/daemon.js`         | the detached process; gentle shutdown on SIGTERM     |
| `server/config.js`         | `~/.dtmux.yaml` loading and strict schema            |
| `server/saved-windows.js`  | windows saved on stop, offered back as dotted tabs   |
| `server/app.js`            | HTTP, HTTPS, static files, WebSocket routing, health |
| `server/tls-cert.js`       | the certificate and key for the HTTPS page           |
| `server/page-auth.js`      | the page secret, the typed code, and the claim       |
| `public/page-code.js`      | the sign-in code alphabet and grouping               |
| `public/page-signin.js`    | the page's code screen and stored secret             |
| `server/tmux-control.js`   | tmux control-mode protocol client                    |
| `server/tmux-session.js`   | bridges one browser connection to a tmux session     |
| `server/tracker.js`        | starts and follows recordings and tells the watcher  |
| `server/summary-store.js`  | appends every summary of a tracked tab, for good     |
| `server/mcp.js`            | `dtmux mcp`, stored summaries for an MCP client      |
| `server/tab-commands.js`   | `dtmux tabs` and `dtmux tab`, tabs from a terminal   |
| `server/local-models.js`   | `dtmux models`, what is there and getting the rest   |
| `server/session-recap.js`  | `dtmux tab recap`, a terminal told by two models     |
| `server/recap-final.js`    | `--final`, one recap from the two by a hosted model  |
| `server/tab-view.js`       | which view a tracked tab shows, kept in tmux         |
| `server/mcp-control.js`    | `dtmux mcp --control`, one tab to read and operate   |
| `server/cast-recorder.js`  | writes a tracked tab's output as asciicast files     |
| `server/cast-reader.js`    | reads those files while they are written             |
| `server/remote-recorder.py` | records a tracked remote tab, on its machine         |
| `server/remote-recording.js` | how that recorder gets there and is started        |
| `server/readiness.js`      | how far the machine of a tracked remote tab is       |
| `server/remote-follow.js`  | follows such a recording over SSH and catches up     |
| `server/remote-mirror.js`  | the copy of it on this computer                      |
| `server/agent-report.js`   | reads a coding agent's report, model and quota       |
| `public/tab-history.js`    | folds repeated summaries                             |
| `public/inline-code.js`    | shows commands and output in a summary as code       |
| `public/step-replay.js`    | plays a step next to its summary                     |
| `public/beecast/`          | the beecast player, with its version and license     |
| `server/agent-exit.js`     | tells how a coding agent's session ended             |
| `server/steps.js`          | measures each step by the output of the recording    |
| `server/step-replay.js`    | cuts a step out of its recording for the page        |
| `server/soft-wraps.js`     | finds the rows that the terminal broke               |
| `server/screen-text.js`    | leaves out what on an agent's screen is no news      |
| `server/opencode-screen.js`| reads what `opencode run` left on the screen         |
| `server/pane-watcher.js`   | recognizes a tracked tab's state and summarizes it   |
| `server/watcher-ollama.js` | talks to the local Ollama and starts it on demand    |
| `server/tab-control.js`    | drafts input and submits a reviewed line             |
| `server/tab-menu.js`       | reads a list on the screen and what is highlighted   |
| `server/key-plan.js`       | which keys an instruction means                      |
| `server/key-run.js`        | presses approved keys and checks each one            |
| `server/tab-input.js`      | checks a prompt, pastes one line and presses Enter   |
| `server/kitty-tracker.js`  | remembers kitty keyboard flags per pane for reattach |
| `server/pane-alerts.js`    | finds notifications, command ends and bells in pane output |
| `server/shell-integration.js` | the rc-file lines `dtmux shell-integration` prints |
| `server/tmux-bindings.js`  | spots bindings that open tmux prompts, fills them in |
| `server/pty-session.js`    | plain-shell mode                                     |
| `server/sandbox.js`        | sandboxes: made, given their proxy, deleted with their disk |
| `server/repos.js`          | repositories for a sandbox: cloned here, checked, sent |
| `server/signins.js`        | logins for a sandbox's agents, without what renews them |
| `server/dialog.js`         | a form drawn with characters, for a tab's helper     |
| `server/remote-ssh.js`     | ssh into a remote tab's machine (helper and daemon)  |
| `server/remote-keys.js`    | pane commands of a remote tab act on the machine     |
| `server/remote-agents.js`  | a remote tab's agents, written down to resume later  |
| `server/gh-check.js`       | the clean container that checks a GitHub token       |
| `server/gh-remote.js`      | gh on a remote machine: status, instrument, undo     |
| `server/settings.js`       | Settings: connectors read and saved, comments kept   |
| `public/`                  | the browser client                                   |

`npm test` runs the unit tests.
