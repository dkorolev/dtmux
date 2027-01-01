# Runs on the machine of a tracked remote tab. Standard Python 3 only.
#
#   record <recording> <cols>x<rows> <pane>
#       tmux pipes the pane's output into it (see remote-recording.js). It
#       needs no connection and nothing of the computer that watches.
#   follow
#       Read-only. Sends what was recorded, and then what comes, to stdout,
#       one JSON object per line. What the other side has already comes as one
#       line on stdin, and after it an empty line now and then: silence or the
#       end of it ends this too.
#
#   ~/.dtmux/tracked/<recording>/000001.cast ...    asciicast v2, output and sizes
#   ~/.dtmux/tracked/<recording>/moments-000001.jsonl ...
#
# A moment is the screen as text at a time that may matter later: output came
# to rest, another program took over, the screen was cleared, or a while went
# by. They tell what happened to someone who was not connected, when the screen
# shows nothing of it any more. Nothing here judges what is on the screen.
import base64
import codecs
import fcntl
import hashlib
import json
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import time

ROOT = os.path.expanduser('~/.dtmux/tracked')
REC = re.compile(r'^(\d{1,10})-(\d{9,11})-(\d{1,10})$')
CAST = re.compile(r'^(\d{6,9})\.cast$')
MOMENTS = re.compile(r'^moments-(\d{6,9})\.jsonl$')
SIZE = re.compile(r'^([1-9]\d{0,3})x([1-9]\d{0,3})\s*$')

MAX_CAST = int(os.environ.get('DTMUX_TRACKED_MAX_CAST') or 4 * 1024 * 1024)
KEEP_CASTS = 16
MAX_MOMENTS = 512 * 1024
KEEP_MOMENTS = 8
KEEP_RECORDINGS = 8  # of earlier shells on this machine
KEEP_BYTES = 192 * 1024 * 1024  # and all of them together
MAX_TEXT = 6000

FLUSH = 0.05  # what comes within it is written together
BURST = 256 * 1024  # but no more than this
RETRY = 5.0  # after a failed write
LOOK = 2.0  # between looks at the screen while there is output
REST = 1.0  # without output: it came to rest
WHILE = (30.0, 300.0)  # between moments while the same goes on, doubling


def number_files(where, pattern):
    try:
        names = os.listdir(where)
    except OSError:
        return []
    return sorted((int(m.group(1)), os.path.join(where, m.group(0))) for m in map(pattern.match, names) if m)


def recordings():
    """The recordings here, the oldest first."""
    try:
        names = [n for n in os.listdir(ROOT) if REC.match(n) and os.path.isdir(os.path.join(ROOT, n))]
    except OSError:
        return []
    return sorted(names, key=lambda n: (int(REC.match(n).group(2)), os.stat(os.path.join(ROOT, n)).st_ctime))


def tmux(*args):
    # -u: or a machine without a UTF-8 locale gets "_" for each tab in the answer.
    try:
        done = subprocess.run(('tmux', '-u') + args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3)
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout.decode('utf-8', 'replace') if done.returncode == 0 else None


FORMAT = '\t'.join('#{%s}' % f for f in ('pane_current_command', 'pane_width', 'pane_height', 'alternate_on', 'pane_dead', 'cursor_x', 'pane_current_path', 'pane_title'))


def screen(pane):
    """What the pane shows, with a little of what scrolled off."""
    out = tmux('display-message', '-p', '-t', pane, FORMAT, ';', 'capture-pane', '-p', '-S', '-20', '-t', pane)
    if not out:
        return None
    head, _, text = out.partition('\n')
    parts = head.split('\t', 7)
    if len(parts) < 8 or not parts[1].isdigit() or not parts[2].isdigit():
        return None
    return {
        'at': int(time.time() * 1000), 'command': parts[0][:200], 'cols': int(parts[1]), 'rows': int(parts[2]),
        'alternate': parts[3] == '1', 'dead': parts[4] == '1', 'cwd': parts[6][:1000], 'title': parts[7][:200],
        'midline': parts[5] != '0',
        'text': text.rstrip()[-MAX_TEXT:],
    }


ESCAPES = re.compile(r'\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|\[[0-?]*[ -/]*[@-~]|[ -/]*[0-~])')
CONTROLS = re.compile(r'[\x00-\x08\x0b-\x1f\x7f]')
CLEAR = re.compile(r'\x1b\[[23]J|\x1b\[H\x1b\[J|\x1bc|\x1b\[\?1049h')


CLEARING = re.compile(r'^(?:.*[$%#>] ?)?(?:clear|reset)$')  # the command itself
CLEARS = 10  # moments of cleared output in a row, then one every 5s


def plain(raw):
    """Output as the lines it leaves behind, good enough without a terminal."""
    text = ESCAPES.sub('', raw).replace('\r\n', '\n')
    lines = [CONTROLS.sub('', line.rstrip('\r').rpartition('\r')[2]).rstrip() for line in text.split('\n')]
    return '\n'.join(line for line in lines if line)[-MAX_TEXT:]


class Moments:
    def __init__(self, where):
        self.where = where
        self.seq = 0
        self.number = 1
        self.text = None
        files = number_files(where, MOMENTS)
        if files:
            self.number, last = files[-1]
            whole = 0
            with open(last, 'rb') as f:
                for line in f:
                    if line.endswith(b'\n'):
                        whole += len(line)
                        try:
                            self.seq = max(self.seq, int(json.loads(line)['seq']))
                        except (ValueError, KeyError, TypeError):
                            pass
            if whole < os.path.getsize(last):
                os.truncate(last, whole)
            if not self.seq:  # an empty file: go on after the one before
                self.seq = max([m['seq'] for _, f in files[:-1] for m in read_moments(f)] or [0])

    def add(self, why, shown):
        key = (shown['command'], shown['text'], shown['dead'])
        if key == self.text or (not shown['text'].strip() and not shown['dead']):
            return
        shown = {k: v for k, v in shown.items() if k != 'midline'}
        line = json.dumps(dict(shown, seq=self.seq + 1, why=why), ensure_ascii=False).encode('utf-8', 'replace') + b'\n'
        name = os.path.join(self.where, 'moments-%06d.jsonl' % self.number)
        if os.path.exists(name) and os.path.getsize(name) + len(line) > MAX_MOMENTS:
            self.number += 1
            name = os.path.join(self.where, 'moments-%06d.jsonl' % self.number)
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            size = os.fstat(fd).st_size
            if os.write(fd, line) != len(line):
                os.ftruncate(fd, size)
                return
        finally:
            os.close(fd)
        self.seq += 1
        self.text = key
        for _, old in number_files(self.where, MOMENTS)[:-KEEP_MOMENTS]:
            remove(old)


def read_moments(file):
    out = []
    try:
        with open(file, 'rb') as f:
            for line in f:
                try:
                    m = json.loads(line)
                    if line.endswith(b'\n') and isinstance(m['seq'], int):
                        out.append(m)
                except (ValueError, KeyError, TypeError):
                    pass
    except OSError:
        pass
    return out


def remove(file):
    try:
        os.remove(file)
    except OSError:
        pass


class Recorder:
    def __init__(self, rec, cols, rows, pane):
        self.dir = os.path.join(ROOT, rec)
        self.pane = pane
        self.cols, self.rows = cols, rows
        os.makedirs(self.dir, 0o700, exist_ok=True)
        files = number_files(self.dir, CAST)
        self.number = files[-1][0] if files else 0
        self.fd = None
        self.bytes = 0
        self.failed = 0.0
        self.error = None
        self.lost = False  # output was dropped since the last file
        self.size_seen = 0
        self.decoder = codecs.getincrementaldecoder('utf-8')('replace')
        self.moments = Moments(self.dir)
        self.tail = ''  # output since the screen was last cleared or looked at
        self.line_before = ''  # what it started with, that was there already
        self.shown = None  # the last look
        self.looked = 0.0
        self.output = 0.0  # when it last came
        self.fresh = False  # output since the last look
        self.kept = 0.0
        self.clears = float(CLEARS)
        self.cleared = 0.0
        self.wait = WHILE[0]

    def tell(self, error):
        if error == self.error:
            return
        self.error = error
        if error:
            tmux('set-option', '-p', '-t', self.pane, '@dtmux_rec_error', re.sub(r'\s+', ' ', error)[:200])
        else:
            tmux('set-option', '-pu', '-t', self.pane, '@dtmux_rec_error')

    def fail(self, err):
        self.failed = time.time()
        self.lost = True
        if self.fd is not None:
            try:
                os.ftruncate(self.fd, self.bytes)
            except OSError:
                pass
            os.close(self.fd)
            self.fd = None
        self.tell(err.strerror or str(err))

    def line(self, value):
        data = json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8', 'replace') + b'\n'
        done = 0
        while done < len(data):
            done += os.write(self.fd, data[done:])
        self.bytes += len(data)

    def event(self, at, kind, data):
        self.last = max(self.last, at - self.started)
        self.line([round(self.last, 3), kind, data])

    def read_size(self):
        try:
            name = os.path.join(self.dir, 'size')
            seen = os.stat(name).st_mtime_ns
            if seen == self.size_seen:
                return False
            with open(name) as f:
                m = SIZE.match(f.read(32))
        except OSError:
            return False
        if not m:
            return False
        self.size_seen = seen
        size = int(m.group(1)), int(m.group(2))
        if size == (self.cols, self.rows):
            return False
        self.cols, self.rows = size
        return True

    def open(self, at):
        # A later file starts with the screen, so that it can be played alone.
        redraw = ''
        if self.number:
            out = tmux('display-message', '-p', '-t', self.pane, '#{alternate_on} #{cursor_x} #{cursor_y}', ';', 'capture-pane', '-p', '-e', '-t', self.pane)
            head, _, body = (out or '').partition('\n')
            m = re.match(r'^([01]) (\d+) (\d+)$', head)
            if m:
                body = body[:-1] if body.endswith('\n') else body
                redraw = '%s\x1b[H\x1b[2J%s\x1b[0m\x1b[%d;%dH' % ('\x1b[?1049h' if m.group(1) == '1' else '', body.replace('\n', '\r\n'), int(m.group(3)) + 1, int(m.group(2)) + 1)
        self.read_size()
        self.number += 1
        name = os.path.join(self.dir, '%06d.cast' % self.number)
        self.fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        self.started, self.last, self.bytes = at, 0.0, 0
        header = {'version': 2, 'width': self.cols, 'height': self.rows, 'timestamp': int(at), 'dtmux_at': int(at * 1000), 'env': {'TERM': 'xterm-256color'}}
        if redraw:
            header['dtmux_redraw'] = True
        try:
            self.line(header)
            if redraw:
                self.line([0, 'o', redraw])
            if self.lost:
                self.line([0, 'm', 'dtmux: output before this was lost'])
        except OSError:
            # No stub is left behind: it would count as one of the files to keep.
            self.fail_open(name)
            raise
        self.lost = False
        self.failed = 0.0
        self.tell(None)
        for _, old in number_files(self.dir, CAST)[:-KEEP_CASTS]:
            remove(old)

    def fail_open(self, name):
        os.close(self.fd)
        self.fd = None
        self.number -= 1
        remove(name)

    def write(self, data):
        now = time.time()
        if self.fd is None and self.failed and now - self.failed < RETRY:
            self.lost = self.lost or bool(data)
            return
        try:
            if self.fd is None:
                if not data and self.number and not self.failed:
                    return
                self.open(now)
            if self.read_size():
                self.event(now, 'r', '%dx%d' % (self.cols, self.rows))
            # In parts, so that no line is long.
            for i in range(0, len(data), 16384):
                self.event(now, 'o', data[i:i + 16384])
            if self.bytes >= MAX_CAST:
                os.close(self.fd)
                self.fd = None
        except OSError as err:
            self.fail(err)

    # Moments never stand in the way of the recording.
    def keep(self, why, shown):
        self.kept = time.time()
        try:
            self.moments.add(why, shown)
        except (OSError, ValueError):
            pass

    def notice(self, data):
        self.output = time.time()
        self.fresh = True
        self.tail += data
        cut = None
        for cut in CLEAR.finditer(self.tail):
            pass
        if cut:
            # What was there before is gone from the screen.
            before = plain(self.tail[:cut.start()])
            self.tail = self.tail[cut.end():]
            before_was, self.line_before = self.line_before, ''
            if self.shown is None:
                self.shown = screen(self.pane) or {'command': '', 'cwd': '', 'title': '', 'cols': self.cols, 'rows': self.rows, 'alternate': False, 'dead': False, 'text': ''}
            # A program that redraws all the time says it on the screen as well.
            self.clears = min(CLEARS, self.clears + (self.output - self.cleared) / 5)
            self.cleared = self.output
            if self.clears >= 1 and not self.shown['alternate']:
                known = self.shown['text']
                new = [line for line in before.split('\n') if line.strip() and line.strip() not in known and not CLEARING.match(line)
                       and not (before_was and line.startswith(before_was))]
                if known and (self.moments.text is None or self.moments.text[1] != known):
                    self.keep('cleared', dict(self.shown, at=self.shown.get('at', int(self.output * 1000))))
                if new:
                    self.clears -= 1
                    self.keep('cleared', dict(self.shown, at=int(self.output * 1000), text=before))
            self.wait = WHILE[0]
        if len(self.tail) > 65536:
            self.tail = self.tail[-32768:]

    def look(self):
        """Called often. Looks at the screen when it is time to."""
        now = time.time()
        resting = self.fresh and now - self.output >= REST
        if not resting and not (self.fresh and now - self.looked >= LOOK):
            return
        before = self.shown
        self.looked = now
        if resting:
            self.fresh = False
        shown = screen(self.pane)
        if not shown:
            return
        self.shown = shown
        if before and before['command'] != shown['command']:
            self.keep('command', before)
            self.wait = WHILE[0]
        if resting:
            self.keep('rest', shown)
            self.wait = WHILE[0]
            # What comes next goes on in this line: a command after its prompt.
            lines = shown['text'].split('\n')
            self.line_before = lines[-1].rstrip() if shown['midline'] else ''
            self.tail = self.line_before + ' ' if self.line_before else ''
        elif now - self.kept >= self.wait:
            self.keep('while', shown)
            self.wait = min(WHILE[1], self.wait * 2)

    def drain(self, source):
        """A burst of output, and whether there can be more."""
        parts, size, until = [], 0, time.monotonic() + FLUSH
        while size < BURST:
            chunk = os.read(source, 65536)
            if not chunk:
                return b''.join(parts), False
            parts.append(chunk)
            size += len(chunk)
            left = until - time.monotonic()
            if left <= 0 or not select.select([source], [], [], left)[0]:
                break
        return b''.join(parts), True

    def run(self):
        source = sys.stdin.fileno()
        self.write('')
        self.looked = self.kept = time.time()
        while True:
            busy = self.fresh or self.failed
            ready, _, _ = select.select([source], [], [], 0.25 if busy else 1.0)
            if ready:
                chunk, open_ = self.drain(source)
                data = self.decoder.decode(chunk)
                if data:
                    self.write(data)
                    self.notice(data)
                if not open_:
                    break
            else:
                self.write('')
            self.look()
        rest = self.decoder.decode(b'', True)
        if rest:
            self.write(rest)
        shown = screen(self.pane) or self.shown
        if shown:
            left = plain(self.tail)
            self.keep('end', dict(shown, at=int(time.time() * 1000), dead=True, text=left or shown['text']))


def make_room(current):
    """Forget the oldest recordings of shells that are gone."""
    others = [r for r in recordings() if r != current]
    sizes = {}
    for r in others:
        where = os.path.join(ROOT, r)
        sizes[r] = sum(os.path.getsize(f) for _, f in number_files(where, CAST) + number_files(where, MOMENTS))
    while others and (len(others) > KEEP_RECORDINGS or sum(sizes[r] for r in others) > KEEP_BYTES):
        shutil.rmtree(os.path.join(ROOT, others.pop(0)), ignore_errors=True)


def record(rec, size, pane):
    m = SIZE.match(size)
    if not REC.match(rec) or not m or not re.match(r'^%\d+$', pane):
        sys.exit(2)
    # It ends when tmux closes the pipe, after the last output.
    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, signal.SIG_IGN)
    os.set_blocking(sys.stdin.fileno(), True)
    os.umask(0o077)
    os.makedirs(os.path.join(ROOT, rec), 0o700, exist_ok=True)
    # One writer, whoever starts a second.
    lock = os.open(os.path.join(ROOT, rec, 'lock'), os.O_WRONLY | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        sys.exit(3)
    make_room(rec)
    Recorder(rec, int(m.group(1)), int(m.group(2)), pane).run()


# --- follow ------------------------------------------------------------------

CHUNK = 192 * 1024
BUDGET = 1024 * 1024  # of recording between two looks at the screen
SILENCE = 60.0
BEAT = 10.0


def send(kind, **fields):
    fields['t'] = kind
    sys.stdout.write(json.dumps(fields, separators=(',', ':')) + '\n')


class Position:
    """How far the other side has one recording."""

    def __init__(self, rec, have):
        self.rec = rec
        self.dir = os.path.join(ROOT, rec)
        have = have if isinstance(have, dict) else {}
        whole = lambda key: have[key] if isinstance(have.get(key), int) and have[key] >= 0 else 0
        self.seq, self.n, self.off = whole('seq'), whole('n'), whole('off')
        self.tail = have.get('tail')
        self.checked = False
        self.moment_at = (0, 0)  # file, offset

    def moments(self):
        """Those not sent yet."""
        out = []
        for n, file in number_files(self.dir, MOMENTS):
            if n < self.moment_at[0]:
                continue
            start = self.moment_at[1] if n == self.moment_at[0] else 0
            try:
                with open(file, 'rb') as f:
                    f.seek(start)
                    data = f.read(MAX_MOMENTS * 2)
            except OSError:
                continue
            end = data.rfind(b'\n') + 1
            self.moment_at = (n, start + end)
            for line in data[:end].splitlines():
                try:
                    m = json.loads(line)
                    if m['seq'] > self.seq:
                        self.seq = m['seq']
                        out.append(m)
                except (ValueError, KeyError, TypeError):
                    pass
        return out

    def check(self, file):
        """Is what they have the start of what is here?"""
        self.checked = True
        try:
            with open(file, 'rb') as f:
                start = max(0, self.off - 4096)
                f.seek(start)
                same = hashlib.sha256(f.read(self.off - start)).hexdigest() == self.tail and os.path.getsize(file) >= self.off
        except OSError:
            return
        if not same:
            self.off = 0
            send('reset', rec=self.rec, n=self.n)

    def data(self):
        """Send the next whole lines. How many bytes: 0 when there are none."""
        files = number_files(self.dir, CAST)
        for i, (n, file) in enumerate(files):
            if n < self.n:
                continue
            if n > self.n:
                missing = n > self.n + 1 or (i == 0 and self.n > 0)
                if missing:
                    send('gap', rec=self.rec, n=n)
                self.n, self.off, self.checked = n, 0, True
            elif not self.checked and self.off:
                self.check(file)
            try:
                with open(file, 'rb') as f:
                    f.seek(self.off)
                    data = f.read(CHUNK)
                    if data and b'\n' not in data:
                        data += f.readline(1024 * 1024)
            except OSError:
                return 0
            data = data[:data.rfind(b'\n') + 1]
            if data:
                send('data', rec=self.rec, n=n, off=self.off, b64=base64.b64encode(data).decode('ascii'))
                self.off += len(data)
                return len(data)
        return 0

    def written(self):
        files = number_files(self.dir, CAST)
        try:
            st = os.stat(files[-1][1])
            return files[-1][0], st.st_size, int(st.st_mtime * 1000)
        except (IndexError, OSError):
            return 0, 0, None


LIST = '\t'.join(('#{@dtmux_rec}', '#{pane_id}', '#{pane_pipe}', '#{pane_dead}', '#{@dtmux_rec_error}'))


def pane_of(rec):
    for line in (tmux('list-panes', '-a', '-F', LIST) or '').split('\n'):
        parts = line.split('\t', 4)
        if len(parts) == 5 and parts[0] == rec:
            return {'pane': parts[1], 'recording': parts[2] == '1', 'dead': parts[3] == '1', 'error': parts[4] or None}
    return None


class Input:
    def __init__(self):
        self.fd = sys.stdin.fileno()
        self.buf = b''
        self.heard = time.time()

    def wait(self, seconds):
        """False once the other side is gone."""
        ready, _, _ = select.select([self.fd], [], [], seconds)
        if ready:
            chunk = os.read(self.fd, 65536)
            if not chunk:
                return False
            self.heard = time.time()
            if len(self.buf) < 65536:
                self.buf += chunk
        return time.time() - self.heard < SILENCE

    def line(self):
        while b'\n' not in self.buf:
            if len(self.buf) >= 65536 or not self.wait(5.0):
                return None
        line, _, self.buf = self.buf.partition(b'\n')
        return line


def follow():
    # Whoever started this may have made them non-blocking. A slow reader is to
    # be waited for.
    os.set_blocking(sys.stdin.fileno(), True)
    os.set_blocking(sys.stdout.fileno(), True)
    source = Input()
    line = source.line()
    try:
        have = json.loads(line or b'')['have']
    except (ValueError, KeyError, TypeError):
        sys.exit(2)
    have = have if isinstance(have, dict) else {}
    known = [r for r in recordings()]
    first = min([known.index(r) for r in have if r in known] or [0])
    followed = []
    send('hello', v=1, now=int(time.time() * 1000))

    def take_up(rec):
        p = Position(rec, have.get(rec))
        moments = number_files(p.dir, MOMENTS)
        oldest = read_moments(moments[0][1])[:1] if moments else []
        lost = bool(oldest) and p.seq > 0 and oldest[0]['seq'] > p.seq + 1
        # A gap in the recording is told first, before what came after it.
        casts = number_files(p.dir, CAST)
        later = [n for n, _ in casts if n >= p.n]
        gap = later[0] if later and (later[0] > p.n + 1 or (p.n and later[0] == casts[0][0] > p.n)) else None
        send('rec', rec=rec, lost=lost, gap=gap)
        for m in p.moments():
            send('moment', rec=rec, **m)
        send('synced', rec=rec)
        followed.append(p)

    for rec in known[first:][-KEEP_RECORDINGS - 1:]:
        take_up(rec)
    told = None
    looked = 0.0
    beat = time.time()
    live = False
    sent = (0, 0, None)
    while True:
        now = time.time()
        if now - looked >= 1.0:
            looked = now
            for rec in recordings():
                if rec not in [p.rec for p in followed] and (not followed or recordings().index(rec) > recordings().index(followed[-1].rec)):
                    take_up(rec)
                    live, sent, told = False, (0, 0, None), None
            for p in followed:
                for m in p.moments():
                    send('moment', rec=p.rec, **m)
            state = {'rec': None, 'recording': False}
            if followed:
                p = followed[-1]
                at = pane_of(p.rec)
                written = p.written()
                state = {'rec': p.rec, 'gone': at is None, 'recording': bool(at and at['recording'] and not at['dead']), 'error': at and at['error'], 'dead': at is None or at['dead'], 'output': written[2]}
                if at and (written != sent or told is None or state['dead'] != told['dead'] or now - beat >= BEAT):
                    shown = screen(at['pane'])
                    if shown:
                        state.update(shown, dead=state['dead'] or shown['dead'])
                        sent = written
                elif told:
                    state = dict(told, **state)
            if told is None or {k: v for k, v in state.items() if k != 'at'} != {k: v for k, v in told.items() if k != 'at'}:
                told = state
                send('now', **state)
        if now - beat >= BEAT:
            beat = now
            send('beat')
        left = BUDGET
        for p in followed:
            while left > 0:
                n = p.data()
                if not n:
                    break
                left -= n
        if left > 0 and not live:
            live = True
            send('live', rec=followed[-1].rec if followed else None)
        sys.stdout.flush()
        if not source.wait(0.25 if left > 0 else 0):
            return
        source.buf = b''


def main(args):
    if args[:1] == ['record'] and len(args) == 4:
        record(*args[1:])
    elif args == ['follow']:
        try:
            follow()
        except BrokenPipeError:
            os._exit(0)
    else:
        sys.exit('usage: record <recording> <cols>x<rows> <pane> | follow')


if __name__ == '__main__':
    main(sys.argv[1:])
