"""Who is using the microphone right now — any app, not only LAS's widget.

Claude Code's and Codex's voice modes record in the terminal, outside the
widget, and fire no hook when they start; neither do Zoom, Teams or a browser
call. The OS knows, though, so this asks it directly:

- macOS (14.2+): CoreAudio's process objects (`kAudioHardwarePropertyProcessObjectList`)
  each say whether that process is capturing input right now
  (`kAudioProcessPropertyIsRunningInput`) and its pid. Plain C calls through
  ctypes — no helper binary, no permission prompt, ~1 ms per poll.
- Windows: the privacy store (the same one behind the tray's mic icon) marks
  an app that is using the mic with `LastUsedTimeStop = 0` under
  HKCU\\...\\CapabilityAccessManager\\ConsentStore\\microphone.

A process LAS owns (the widget samples the mic before speaking, and its own
dictation already holds the queue) and the OS's own listeners are ignored.
"""
from __future__ import annotations

import ctypes
import ctypes.util
import os
import struct
import subprocess
import sys
import time

# Basenames (lowercase) never counted as "the user is talking".
IGNORED = {
    "corespeechd",            # macOS speech/Siri daemon: wakes up with any capture
    "local agent society helper", "local agent society",  # the widget itself
    "electron helper", "electron",                        # the widget in dev
}


# A name the OS cut short — "(Local Agent Soci)" in `ps` on uy-mac, 2026-12-04:
# the widget's own dictation counted as "another app" — still matches by prefix.
IGNORED_PREFIXES = ("local agent soc", "electron helper")


def _basename(path: str) -> str:
    return os.path.basename(path.replace("\\", "/")).lower().removesuffix(".exe").strip("() ")


def counts(name: str, extra_ignored: set[str] | None = None) -> bool:
    base = _basename(name)
    if not base or base in IGNORED or base in (extra_ignored or set()):
        return False
    return not base.startswith(IGNORED_PREFIXES)


# ── macOS ────────────────────────────────────────────────────────────────────

_ca = None


def _fourcc(s: str) -> int:
    return struct.unpack(">I", s.encode())[0]


class _Addr(ctypes.Structure):
    _fields_ = [("sel", ctypes.c_uint32), ("scope", ctypes.c_uint32), ("elem", ctypes.c_uint32)]


def _mac_get(obj: int, sel: str, ctype, array: bool = False):
    addr = _Addr(_fourcc(sel), _fourcc("glob"), 0)
    size = ctypes.c_uint32(0)
    if not array:
        buf = ctype()
        size.value = ctypes.sizeof(buf)
        status = _ca.AudioObjectGetPropertyData(obj, ctypes.byref(addr), 0, None, ctypes.byref(size), ctypes.byref(buf))
        return buf.value if status == 0 else None
    if _ca.AudioObjectGetPropertyDataSize(obj, ctypes.byref(addr), 0, None, ctypes.byref(size)) != 0:
        return []
    arr = (ctype * (size.value // ctypes.sizeof(ctype)))()
    if _ca.AudioObjectGetPropertyData(obj, ctypes.byref(addr), 0, None, ctypes.byref(size), arr) != 0:
        return []
    return list(arr)


def _proc_name(pid: int) -> str:
    try:
        return subprocess.run(["ps", "-o", "comm=", "-p", str(pid)], capture_output=True, text=True, timeout=2).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def _mac_capturing() -> list[tuple[int, str]]:
    global _ca
    if _ca is None:
        _ca = ctypes.CDLL(ctypes.util.find_library("CoreAudio"))
    out = []
    for proc in _mac_get(1, "prs#", ctypes.c_uint32, array=True):  # 1 = the system object
        if _mac_get(proc, "piri", ctypes.c_uint32):
            pid = _mac_get(proc, "ppid", ctypes.c_int32)
            if pid:
                out.append((pid, _proc_name(pid)))
    return out


# ── Windows ──────────────────────────────────────────────────────────────────

_WIN_STORE = r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone"


def _win_capturing() -> list[tuple[int, str]]:
    import winreg
    out = []

    def walk(key, depth):
        i = 0
        while True:
            try:
                sub = winreg.EnumKey(key, i)
            except OSError:
                return
            i += 1
            try:
                with winreg.OpenKey(key, sub) as k:
                    try:
                        stop, _ = winreg.QueryValueEx(k, "LastUsedTimeStop")
                        start, _ = winreg.QueryValueEx(k, "LastUsedTimeStart")
                        if stop == 0 and start:
                            out.append((0, sub.replace("#", "\\")))
                    except OSError:
                        pass
                    if depth < 1:
                        walk(k, depth + 1)
            except OSError:
                continue

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, _WIN_STORE) as root:
            walk(root, 0)
    except OSError:
        pass
    return out


def capturing() -> list[tuple[int, str]]:
    """(pid, name) of every process recording from a mic right now (pid 0 when unknown)."""
    try:
        if sys.platform == "darwin":
            return _mac_capturing()
        if sys.platform == "win32":
            return _win_capturing()
    except Exception:
        return []
    return []


# A voice mode that keeps the mic open for as long as it is on, talking or not.
# Left on in a terminal it looked like a dictation with no end: two of them on
# uy-mac silenced both Macs for 80 minutes, with nothing to say why
# (2026-12-16). Past OPEN_MIC_MAX_S in one stretch it stops counting, until that
# process closes the mic and opens it again. A call is never cut short: its apps
# are not here.
OPEN_MIC_APPS = {"codex-voice-host"}
OPEN_MIC_MAX_S = 600.0
_open_since: dict[tuple[int, str], float] = {}
# Where each open mic's start is kept (wall clock), so a backend restart (every `las update`) doesn't count its
# 10 minutes again from zero and silence the Macs once more (uy-mac, 2026-12-17). Set by the backend.
STATE_FILE = None
_loaded = False


def _load(clock) -> None:
    global _loaded
    _loaded = True
    try:
        import json
        saved = json.loads(STATE_FILE.read_text()) if STATE_FILE else {}
        wall, now = time.time(), clock()
        for key, since in saved.items():
            pid, _, app = key.partition(":")
            _open_since[(int(pid), app)] = now - max(0.0, wall - float(since))
    except Exception:
        pass


def _save(clock) -> None:
    if not STATE_FILE:
        return
    try:
        import json
        wall, now = time.time(), clock()
        STATE_FILE.write_text(json.dumps({f"{pid}:{app}": wall - (now - since) for (pid, app), since in _open_since.items()
                                          if app in OPEN_MIC_APPS}))
    except Exception:
        pass


def talking_apps(extra_ignored: set[str] | None = None, clock=time.monotonic) -> list[str]:
    """Names of the apps whose mic use means "the user is talking"."""
    if not _loaded:
        _load(clock)
    now = clock()
    on = {(pid, _basename(name)) for pid, name in capturing() if counts(name, extra_ignored)}
    before = {k for k in _open_since if k[1] in OPEN_MIC_APPS}
    for gone in set(_open_since) - on:
        del _open_since[gone]
    for key in on:
        _open_since.setdefault(key, now)
    if {k for k in _open_since if k[1] in OPEN_MIC_APPS} != before:
        _save(clock)
    return sorted({app for pid, app in on
                   if app not in OPEN_MIC_APPS or now - _open_since[(pid, app)] < OPEN_MIC_MAX_S})
