"""Open a LAS page in the browser ONCE: if a tab already shows it, go to that tab.

The agent's page and the society view are meant to be one live tab the human
keeps coming back to (they refresh themselves). Opening a new tab each time
piles up copies. On macOS the running browsers are asked over AppleScript for a
tab whose address starts with one of the page's prefixes (served under any
loopback name, or the file): found, it is brought to the front and moved to the
anchor. Elsewhere, or if the browser won't say, a new tab opens and the page
itself retires the older copy (BroadcastChannel in the templates).
"""
from __future__ import annotations

import subprocess
import sys
import webbrowser

FRONT = "http://las.localhost:8700"   # always works; https://las.<machine> once the front door is installed
LOOPBACK = ("http://las.localhost:8700", "http://las.localhost", "http://localhost:8700", "http://127.0.0.1:8700")
_front: str | None = None


def front() -> str:
    """The address to show the human: https://las.<machine> (front door installed) or FRONT."""
    global _front
    if _front is None:
        import json
        import urllib.request
        try:
            with urllib.request.urlopen("http://127.0.0.1:8700/front", timeout=1.5) as r:
                _front = json.load(r).get("url") or FRONT
        except Exception:
            _front = FRONT
    return _front
CHROMIUM = ("Google Chrome", "Brave Browser", "Microsoft Edge", "Arc", "Chromium")


def prefixes(path: str, file_uri: str | None = None) -> list[str]:
    """Every address the same page can be open at: `path` like /agents/dev-LAS/page/."""
    out = [base + path for base in dict.fromkeys((front(), *LOOPBACK))]
    if file_uri:
        out.append(file_uri)
    return out


def _script(app: str, url: str, match: list[str]) -> str:
    esc = lambda s: s.replace("\\", "\\\\").replace('"', '\\"')
    # A prefix ending in "$" is the whole address (plus any #anchor): the society lives at the bare root,
    # and "starts with https://las.ba-mac/" would also catch every agent's page.
    tests = " or ".join(f'u is "{esc(p[:-1])}" or u starts with "{esc(p[:-1])}#"' if p.endswith("$")
                        else f'u starts with "{esc(p)}"' for p in match)
    if app == "Safari":
        return f'''
if application "Safari" is running then
  tell application "Safari"
    repeat with w in windows
      repeat with t in tabs of w
        set u to URL of t
        if u is not missing value and ({tests}) then
          if u is not "{esc(url)}" then set URL of t to "{esc(url)}"
          set current tab of w to t
          set index of w to 1
          activate
          return "found"
        end if
      end repeat
    end repeat
  end tell
end if
return ""'''
    return f'''
if application "{app}" is running then
  tell application "{app}"
    repeat with w in windows
      set i to 0
      repeat with t in tabs of w
        set i to i + 1
        set u to URL of t
        if ({tests}) then
          if u is not "{esc(url)}" then set URL of t to "{esc(url)}"
          set active tab index of w to i
          set index of w to 1
          activate
          return "found"
        end if
      end repeat
    end repeat
  end tell
end if
return ""'''


# Chromium browsers are reached by process id through ScriptingBridge, not by name: AppleScript's
# `tell application "Google Chrome"` picks ONE running instance, and an automation Chrome (wavi's
# WhatsApp profile, a test browser) is often the one it picks. Only the human's own instances are
# asked: no --user-data-dir, no --remote-debugging, no helper (--type=). Those are never touched.
_JXA = r"""
ObjC.import('ScriptingBridge');
function run(argv) {
  const [pid, url, match] = [parseInt(argv[0]), argv[1], JSON.parse(argv[2])];
  const app = $.SBApplication.applicationWithProcessIdentifier(pid);
  const get = (o, k) => o.performSelector(k);
  const hit = u => match.some(p => p.endsWith('$') ? (u === p.slice(0, -1) || u.startsWith(p.slice(0, -1) + '#')) : u.startsWith(p));
  const wins = get(app, 'windows'); let kept = null; const extra = [];
  for (let i = 0; i < wins.count; i++) {
    const w = wins.objectAtIndex(i), tabs = get(w, 'tabs');
    for (let j = 0; j < tabs.count; j++) {
      const t = tabs.objectAtIndex(j), u = ObjC.unwrap(get(t, 'URL')) || '';
      if (!hit(u)) continue;
      if (kept) extra.push(t); else kept = { w, t, j, u };
    }
  }
  if (!kept) return '';
  extra.forEach(t => t.performSelector('close'));   // one page, one tab: the copies go
  if (kept.u !== url) kept.t.performSelectorWithObject('setURL:', $(url));
  kept.w.performSelectorWithObject('setActiveTabIndex:', $.NSNumber.numberWithInt(kept.j + 1));
  kept.w.performSelectorWithObject('setIndex:', $.NSNumber.numberWithInt(1));
  app.activate;
  return 'found';
}
"""


def _human_pids(app: str) -> list[int]:
    binary = f"/Applications/{app}.app/Contents/MacOS/{app}"
    try:
        out = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True, timeout=3).stdout
    except (OSError, subprocess.TimeoutExpired):
        return []
    pids = []
    for line in out.splitlines():
        pid, _, cmd = line.strip().partition(" ")
        if cmd == binary or (cmd.startswith(binary + " ") and not any(f in cmd for f in ("--user-data-dir", "--remote-debugging", "--type=", "--headless"))):
            pids.append(int(pid))
    return pids


def focus_existing(url: str, match: list[str]) -> bool:
    if sys.platform != "darwin":
        return False
    import json
    for app in CHROMIUM:
        for pid in _human_pids(app):
            try:
                r = subprocess.run(["osascript", "-l", "JavaScript", "-e", _JXA, str(pid), url, json.dumps(match)],
                                   capture_output=True, text=True, timeout=6)
            except (OSError, subprocess.TimeoutExpired):
                continue
            if r.stdout.strip() == "found":
                return True
    for app in ("Safari",):
        try:
            r = subprocess.run(["osascript", "-e", _script(app, url, match)], capture_output=True, text=True, timeout=4)
        except (OSError, subprocess.TimeoutExpired):
            continue
        if r.stdout.strip() == "found":
            return True
    return False


def open_once(url: str, match: list[str]) -> str:
    """'focused' when an open tab was reused, 'opened' when a new one was needed."""
    if focus_existing(url, match):
        return "focused"
    webbrowser.open(url)
    return "opened"
