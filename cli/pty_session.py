"""Run an interactive CLI (Codex's TUI, anything) inside a pseudo-terminal
owned by `las`, and type mailbox messages into it.

Why: a TUI has no API to receive a message from outside — Codex has no
equivalent of Claude Code's channels — but every TUI reads its keyboard.
So `las codex` puts `codex --yolo` behind a PTY that `las` controls: the
human's real terminal is forwarded byte for byte in both directions
(raw mode, window size, resize), and whenever the bridge hands over a
mailbox message, it is written into the PTY as a bracketed paste followed
by Enter — exactly what the TUI sees when a person pastes and submits.
Stdlib only (pty/tty/termios/select), no native module, no AppleScript,
works for any interactive program.

A message never lands in the middle of what the human is typing: `las`
watches the keystrokes it forwards (DraftTracker) and holds mailbox messages
while the input line has a draft in it or a key was pressed in the last
moment, typing them in once the human submits or clears the line (or after
`max_hold` seconds of an abandoned draft, so nothing waits forever).

Limits, stated plainly: this is one-way (what the TUI answers stays on
screen; nothing is sent back to the sender), and the draft is estimated from
keystrokes, not read from the TUI — an edit `las` can't size (Ctrl-W, a
mouse selection) can leave it thinking a draft remains until `max_hold`. The
two-way, thread-aware integration is Codex's experimental app-server
(docs/adr/0004 phase 3); this is the terminal the user asked for today.
"""
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time
import tty

BRACKETED_PASTE_START = b"\x1b[200~"
BRACKETED_PASTE_END = b"\x1b[201~"


def format_injection(envelope: dict) -> str:
    """What the TUI receives for one mailbox message: who said it, then the text."""
    sender = envelope.get("from") or "?"
    origin = envelope.get("source") or "agent"
    who = "mic" if origin == "human" else sender
    audio = envelope.get("audio") if isinstance(envelope.get("audio"), dict) else {}
    path = audio.get("path") if isinstance(audio.get("path"), str) else ""
    tail = f" [audio: {path}]" if path and path not in str(envelope.get("text") or "") else ""
    return f"[LAS message from {who}] {envelope.get('text', '')}{tail}"


def _copy_winsize(src_fd: int, dst_fd: int) -> None:
    try:
        size = fcntl.ioctl(src_fd, termios.TIOCGWINSZ, struct.pack("HHHH", 0, 0, 0, 0))
        fcntl.ioctl(dst_fd, termios.TIOCSWINSZ, size)
    except OSError:
        pass


ENTER_DELAY_S = 0.05


def paste_segments(text: str, enter_delay: float = ENTER_DELAY_S) -> list:
    """One mailbox message as what gets typed: the bracketed paste (newlines don't submit early), then Enter a
    moment after the paste has gone in. [(bytes, delay after the previous segment is fully written)]."""
    return [(BRACKETED_PASTE_START + text.encode("utf-8", "replace") + BRACKETED_PASTE_END, 0.0), (b"\r", enter_delay)]


class _Outbox:
    """Bytes waiting to go to one non-blocking fd, written only as fast as it takes them.

    The loop must never block on a write: the PTY's input buffer is ~1 KB on macOS, so pasting a long message with
    a blocking write while the TUI is itself blocked writing its output (which nobody reads meanwhile) deadlocked
    both (seen on uy-mac, 2026-12-14: `las codex` frozen in os.write, codex frozen writing to the PTY)."""

    def __init__(self, fd: int):
        self.fd, self.segments, self.not_before = fd, [], 0.0

    def put(self, data: bytes, delay: float = 0.0) -> None:
        if data:
            self.segments.append([data, delay])

    def wants(self, now: float) -> bool:
        return bool(self.segments) and now >= self.not_before

    def flush(self, now: float) -> None:
        while self.segments and now >= self.not_before:
            data, delay = self.segments[0]
            if delay:   # this segment waits `delay` after the previous one went out
                self.segments[0][1] = 0.0
                self.not_before = now + delay
                return
            try:
                n = os.write(self.fd, data)
            except (BlockingIOError, InterruptedError):
                return
            if n < len(data):
                self.segments[0][0] = data[n:]
                return
            self.segments.pop(0)


def _nonblocking(fd: int) -> int | None:
    """Set O_NONBLOCK on `fd`; return the old flags to put back, None if it can't be changed."""
    try:
        flags = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)
        return flags
    except OSError:
        return None


def type_into(master_fd: int, text: str, enter_delay: float = ENTER_DELAY_S) -> None:
    """Paste `text` into the PTY and press Enter, blocking (for callers outside run_in_pty's loop)."""
    for data, delay in paste_segments(text, enter_delay):
        time.sleep(delay)
        os.write(master_fd, data)


class DraftTracker:
    """Estimates, from the raw keystrokes forwarded to the TUI, whether the
    human has something half-typed on the input line."""

    def __init__(self):
        self.chars = 0
        self.last_key = 0.0
        self.submitted = False  # the human pressed Enter at least once
        self._esc = False      # inside an escape sequence (arrows, bracketed-paste markers)
        self._csi = False

    def feed(self, data: bytes, now: float) -> None:
        self.last_key = now
        for b in data:
            if self._esc:
                if self._csi:
                    if 0x40 <= b <= 0x7E:  # final byte of a CSI sequence
                        self._esc = self._csi = False
                elif b == 0x5B:  # ESC [
                    self._csi = True
                else:
                    self._esc = False
                continue
            if b == 0x1B:
                self._esc = True
            elif b in (0x0D, 0x0A, 0x03, 0x15):  # Enter submits; Ctrl-C / Ctrl-U clear
                self.chars = 0
                if b in (0x0D, 0x0A):
                    self.submitted = True
            elif b in (0x7F, 0x08):  # backspace
                self.chars = max(0, self.chars - 1)
            elif b >= 0x20 and not (0x80 <= b <= 0xBF):  # printable; skip UTF-8 continuation bytes
                self.chars += 1

    def busy(self, now: float, quiet: float, max_hold: float) -> bool:
        idle = now - self.last_key
        if idle < quiet:
            return True
        return self.chars > 0 and idle < max_hold


# Signals that end `las` while the human's terminal is in raw mode. Without a
# handler Python dies on the spot, the `finally` never runs, and the shell
# that gets the terminal back stair-steps (OPOST/ONLCR off) — `exec zsh`
# doesn't help, the state lives on the tty itself (seen 2026-10-14).
RESTORE_ON_SIGNALS = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGQUIT)

# How long, after the TUI itself exited, to keep copying what is left in the
# PTY before giving it up. A process the TUI started (an MCP server, a shell
# job) can keep the PTY open long after it — waiting for EOF would leave
# `las` hanging with the terminal still raw.
EXIT_DRAIN_S = 0.3

# What a TUI prints on the way out to tell you how to come back — the bare
# binary, which would lose LAS (and, for a second account, use the wrong one).
RESUME_PATTERNS = (
    re.compile(r"claude --resume ([0-9A-Za-z][0-9A-Za-z-]{7,})"),
    re.compile(r"codex resume ([0-9A-Za-z][0-9A-Za-z-]{7,})"),
)
ANSI_RE = re.compile(r"\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\\\)|\x1b[@-Z\\\\-_]")


def resume_id(output: str) -> str | None:
    """The session id in the last "resume with" line a TUI printed, if any."""
    text = ANSI_RE.sub("", output)
    found = None
    for pattern in RESUME_PATTERNS:
        for match in pattern.finditer(text):
            if found is None or match.start() > found[0]:
                found = (match.start(), match.group(1))
    return found[1] if found else None


class TerminalGuard:
    """Puts the human's terminal in raw mode and guarantees it comes back:
    on a normal return, on an exception, and on any signal in
    RESTORE_ON_SIGNALS (which also ends the TUI, then re-delivers the
    signal with its default action so `las` still dies of it)."""

    def __init__(self, fd: int, child_pid: int):
        self.fd = fd
        self.child_pid = child_pid
        self.saved = termios.tcgetattr(fd) if os.isatty(fd) else None
        self.previous = {}

    def __enter__(self):
        if self.saved is None:
            return self
        try:
            for sig in RESTORE_ON_SIGNALS:
                self.previous[sig] = signal.signal(sig, self._on_signal)
        except ValueError:  # not the main thread: no handlers, the finally still restores
            self.previous = {}
        tty.setraw(self.fd)
        return self

    def restore(self) -> None:
        if self.saved is not None:
            try:
                termios.tcsetattr(self.fd, termios.TCSAFLUSH, self.saved)
            except termios.error:
                pass

    def _on_signal(self, signum, _frame):
        self.restore()
        self._release_handlers()
        try:
            os.kill(self.child_pid, signal.SIGHUP if signum == signal.SIGHUP else signal.SIGTERM)
        except OSError:
            pass
        os.kill(os.getpid(), signum)

    def _release_handlers(self) -> None:
        for sig, handler in self.previous.items():
            signal.signal(sig, handler if handler is not None else signal.SIG_DFL)
        self.previous = {}

    def __exit__(self, *exc):
        self.restore()
        self._release_handlers()
        return False


def run_in_pty(argv, *, inject_fd=None, stdin_fd=None, stdout_fd=None, on_inject=None, cwd=None, env=None,
               quiet: float = 1.5, max_hold: float = 120.0, hold_until_submit: bool = False,
               resume_command: str | None = None) -> int:
    """Run `argv` in a PTY, forwarding stdin/stdout, typing each JSON line read
    from `inject_fd` (the bridge's stdout) into it. Returns the child's exit code.

    `hold_until_submit`: the TUI opens on a picker (`codex resume` with no
    session id) — a paste + Enter there would CHOOSE a session, not send a
    message. Hold every message until the human has pressed Enter once.

    `resume_command`: how to come back through `las` ("las claudeRelay",
    "las codex"). When the TUI's goodbye names a session to resume, a line
    with this command is printed after it.

    `stdin_fd`/`stdout_fd` default to the real terminal; tests pass pipes."""
    stdin_fd = sys.stdin.fileno() if stdin_fd is None else stdin_fd
    stdout_fd = sys.stdout.fileno() if stdout_fd is None else stdout_fd
    on_inject = on_inject or format_injection

    pid, master_fd = pty.fork()
    if pid == 0:  # child: become the TUI
        if cwd:
            os.chdir(cwd)
        os.execvpe(argv[0], argv, env or os.environ)

    interactive = os.isatty(stdin_fd)
    previous_winch = None
    if interactive:
        _copy_winsize(stdin_fd, master_fd)
        try:
            previous_winch = signal.signal(signal.SIGWINCH, lambda *_: _copy_winsize(stdin_fd, master_fd))
        except ValueError:
            pass

    pending = b""
    held = []  # messages waiting for the human to finish typing
    draft = DraftTracker()
    tail = b""  # the last output, to find the TUI's "resume with" line
    status = None
    exited_at = None
    fds = [master_fd, stdin_fd] + ([inject_fd] if inject_fd is not None else [])
    # Every write goes through an outbox and select's write set: nothing in this single loop ever blocks.
    to_child, to_term = _Outbox(master_fd), _Outbox(stdout_fd)
    restore_flags = [(fd, _nonblocking(fd)) for fd in (master_fd, stdout_fd)]
    with TerminalGuard(stdin_fd, pid):
        try:
            while True:
                if status is None:
                    reaped, wait_status = os.waitpid(pid, os.WNOHANG)
                    if reaped:
                        status, exited_at = wait_status, time.monotonic()
                if exited_at is not None and time.monotonic() - exited_at > EXIT_DRAIN_S:
                    break  # the TUI is gone; whatever still holds its PTY is not ours to wait for
                now = time.monotonic()
                writers = [o.fd for o in (to_child, to_term) if o.wants(now)]
                waiting = [o.not_before - now for o in (to_child, to_term) if o.segments and not o.wants(now)]
                timeout = min([0.05 if exited_at is not None else 0.25] + [max(0.0, w) for w in waiting])
                # The TUI's output is read only while the terminal keeps up (bounded backlog): its own writes then
                # wait in the kernel, never ours.
                readers = [fd for fd in fds if fd != master_fd or len(to_term.segments) < 64]
                try:
                    ready, writable, _ = select.select(readers, writers, [], timeout)
                except InterruptedError:
                    continue
                now = time.monotonic()
                if to_term.fd in writable or to_term.wants(now):
                    to_term.flush(now)
                if to_child.fd in writable or to_child.wants(now):
                    to_child.flush(now)
                if master_fd in ready:
                    try:
                        data = os.read(master_fd, 65536)
                    except BlockingIOError:
                        data = None
                    except OSError:
                        data = b""
                    if data == b"":
                        break  # TUI exited
                    if data:
                        to_term.put(data)
                        to_term.flush(now)
                        tail = (tail + data)[-4096:]
                if stdin_fd in ready:
                    data = os.read(stdin_fd, 65536)
                    if not data:
                        fds.remove(stdin_fd)  # test pipes close; a real terminal never does
                    else:
                        draft.feed(data, time.monotonic())
                        to_child.put(data)
                        to_child.flush(time.monotonic())
                if inject_fd is not None and inject_fd in ready:
                    chunk = os.read(inject_fd, 65536)
                    if not chunk:
                        fds.remove(inject_fd)
                        inject_fd = None
                        continue
                    pending += chunk
                    while b"\n" in pending:
                        line, pending = pending.split(b"\n", 1)
                        if not line.strip():
                            continue
                        try:
                            envelope = json.loads(line.decode("utf-8"))
                        except (ValueError, UnicodeDecodeError):
                            continue
                        held.append(on_inject(envelope))
                # One message at a time: the next is queued only once the previous paste and its Enter are out.
                if exited_at is None and held and not to_child.segments and (draft.submitted or not hold_until_submit) \
                        and not draft.busy(time.monotonic(), quiet, max_hold):
                    for data, delay in paste_segments(held.pop(0)):
                        to_child.put(data, delay)
                    to_child.flush(time.monotonic())
        finally:
            # What the terminal still owes is written out (blocking again, briefly) before the session ends.
            for fd, flags in restore_flags:
                if flags is not None and fd != master_fd:
                    try:
                        fcntl.fcntl(fd, fcntl.F_SETFL, flags)
                    except OSError:
                        pass
            for data, _ in to_term.segments:
                try:
                    while data:
                        data = data[os.write(stdout_fd, data):]
                except OSError:
                    break
            if previous_winch is not None:
                signal.signal(signal.SIGWINCH, previous_winch)
            os.close(master_fd)
    if status is None:
        _, status = os.waitpid(pid, 0)
    session = resume_id(tail.decode("utf-8", "replace")) if resume_command else None
    if session:
        os.write(stdout_fd, f"\r\nWith LAS: {resume_command} {_resume_verb(resume_command)} {session}\r\n".encode())
    return os.waitstatus_to_exitcode(status)


def _resume_verb(command: str) -> str:
    """Claude takes `--resume <id>`, Codex a `resume <id>` subcommand."""
    return "resume" if command.split()[-1:] == ["codex"] else "--resume"
