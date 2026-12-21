"""Windows services: the backend and vortexia at logon, kept alive (docs/WINDOWS.md step 4).

The macOS equivalent is two launchd LaunchAgents (docs/adr/0002). Windows has
no per-user launchd, so one supervisor does that job:

- A Task Scheduler task, `LocalAgentSociety`, runs `pythonw -m cli.winservice
  supervise` at logon, in the user's own desktop session. That session is the
  one the widget's windows, audio and mic will need.
- The supervisor starts the backend (uvicorn on 127.0.0.1:8700) and the
  vortexia broker with no console window. It restarts either one if it dies,
  as launchd's KeepAlive would.
- `las stop` drops a stop file. The supervisor then ends both children and
  exits. `las start` runs the task again.

It is stdlib only and cross-checked by tests/test_winservice.py on any OS.
"""
from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
TASK = "LocalAgentSociety"
STATE = Path(os.environ.get("LAS_HOME") or Path.home() / ".las")
STOP_FILE = STATE / "winservice.stop"
PID_FILE = STATE / "winservice.pid"
LOG_DIR = REPO / "backend" / "logs"
CHECK_S = 2
BACKOFF_S = (1, 2, 5, 10, 30)

CREATE_NO_WINDOW = 0x08000000
DETACHED = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP


def venv_python(windowless: bool = False) -> Path:
    scripts = REPO / "backend" / ".venv" / "Scripts"
    exe = scripts / ("pythonw.exe" if windowless else "python.exe")
    return exe if exe.exists() else Path(sys.executable)


def vortexia_dir() -> Path:
    return Path(os.environ.get("VORTEXIA_ROOT") or REPO.parent / "vortexia")


def node_exe() -> str:
    import shutil
    return shutil.which("node") or r"C:\Program Files\nodejs\node.exe"


def env_name() -> str | None:
    """VORTEXIA_ENV_NAME from vortexia.env, if this machine is federated."""
    try:
        for line in (vortexia_dir() / "vortexia.env").read_text(encoding="utf-8").splitlines():
            key, _, value = line.strip().partition("=")
            if key == "VORTEXIA_ENV_NAME" and value.strip():
                return value.strip()
    except OSError:
        pass
    return None


def children() -> dict[str, dict]:
    """What the supervisor keeps alive: name → argv, cwd, env."""
    env = dict(os.environ, PYTHONUTF8="1", PYTHONPATH=str(REPO),
               LAS_REGISTRY_URL=os.environ.get("LAS_REGISTRY_URL", "http://127.0.0.1:8700"))
    # This machine's federation name: on macOS the backend's launchd plist carries
    # it; here vortexia.env is the one place it is written, and both read it.
    name = env_name()
    if name and not env.get("VORTEXIA_ENV_NAME"):
        env["VORTEXIA_ENV_NAME"] = name
    host = os.environ.get("LAS_BACKEND_HOST", "127.0.0.1")
    return {
        "backend": {"argv": [str(venv_python()), "-m", "uvicorn", "main:app", "--host", host, "--port", "8700"],
                    "cwd": REPO / "backend", "env": env},
        "vortexia": {"argv": [node_exe(), "src/index.js", "start"], "cwd": vortexia_dir(), "env": env},
    }


def _spawn(name: str, spec: dict) -> subprocess.Popen:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    log = open(LOG_DIR / f"{name}.win.log", "ab")
    return subprocess.Popen(spec["argv"], cwd=spec["cwd"], env=spec["env"], stdin=subprocess.DEVNULL,
                            stdout=log, stderr=subprocess.STDOUT,
                            creationflags=CREATE_NO_WINDOW if sys.platform == "win32" else 0)


def _end(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)
    else:
        proc.terminate()
    try:
        proc.wait(10)
    except subprocess.TimeoutExpired:
        proc.kill()


def supervise(specs: dict | None = None, *, max_loops: int | None = None, sleep=time.sleep) -> None:
    """Keep every child alive until the stop file appears. `max_loops` is for tests."""
    specs = specs or children()
    STATE.mkdir(parents=True, exist_ok=True)
    STOP_FILE.unlink(missing_ok=True)
    PID_FILE.write_text(str(os.getpid()))
    procs = {n: _spawn(n, s) for n, s in specs.items()}
    fails = dict.fromkeys(specs, 0)
    loops = 0
    try:
        while not STOP_FILE.exists() and (max_loops is None or loops < max_loops):
            loops += 1
            for n, p in procs.items():
                if p.poll() is not None:
                    sleep(BACKOFF_S[min(fails[n], len(BACKOFF_S) - 1)])
                    fails[n] += 1
                    procs[n] = _spawn(n, specs[n])
                    continue
                fails[n] = 0
            sleep(CHECK_S)
    finally:
        for p in procs.values():
            _end(p)
        PID_FILE.unlink(missing_ok=True)


def supervisor_pid() -> int | None:
    try:
        pid = int(PID_FILE.read_text().strip())
    except (OSError, ValueError):
        return None
    out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH"], capture_output=True, text=True, errors="replace").stdout
    return pid if str(pid) in out else None


def task_command() -> str:
    return f'"{venv_python(windowless=True)}" -m cli.winservice supervise'


def task_xml(command, arguments: str) -> str:
    """A logon task in the user's own desktop session, built to run for as long as
    the session lasts. schtasks' /Create defaults would not start it on battery,
    would kill it when the laptop is unplugged, and would end it after 72 hours."""
    from xml.sax.saxutils import escape
    return f"""<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>{escape(_current_user())}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>{escape(_current_user())}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <StartWhenAvailable>true</StartWhenAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>{escape(str(command))}</Command><Arguments>{escape(arguments)}</Arguments></Exec></Actions>
</Task>
"""


def _current_user() -> str:
    """DOMAIN\\user as Windows resolves it — not %USERDOMAIN%, which an SSH
    session sets to the workgroup name, an account Task Scheduler can't map."""
    out = subprocess.run(["whoami"], capture_output=True, text=True, errors="replace").stdout.strip()
    return out or os.environ.get("USERNAME", "")


def _create_logon_task(name: str, command, arguments: str) -> subprocess.CompletedProcess:
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".xml", delete=False, encoding="utf-16") as f:
        f.write(task_xml(command, arguments))
    try:
        return subprocess.run(["schtasks", "/Create", "/F", "/TN", name, "/XML", f.name],
                              capture_output=True, text=True, errors="replace")
    finally:
        os.unlink(f.name)


def install_task() -> subprocess.CompletedProcess:
    """Register the logon task, running in the user's session, no elevation.

    pythonw.exe straight, no `cmd /c` wrapper: a wrapper is a console window the
    user sees at every logon. The venv has LAS installed editable, so
    `-m cli.winservice` resolves from any working directory (schtasks' is System32)."""
    return _create_logon_task(TASK, venv_python(windowless=True), "-m cli.winservice supervise")


def remove_task() -> None:
    subprocess.run(["schtasks", "/Delete", "/F", "/TN", TASK], capture_output=True)


def start() -> str:
    if supervisor_pid():
        return "running"
    STOP_FILE.unlink(missing_ok=True)
    r = subprocess.run(["schtasks", "/Run", "/TN", TASK], capture_output=True, text=True, errors="replace")
    if r.returncode != 0:
        install_task()
        subprocess.run(["schtasks", "/Run", "/TN", TASK], capture_output=True, text=True, errors="replace")
    for _ in range(40):
        if _backend_up():
            return "started"
        time.sleep(0.5)
    return "starting"


def stop() -> str:
    pid = supervisor_pid()
    if not pid:
        return "not running"
    STATE.mkdir(parents=True, exist_ok=True)
    STOP_FILE.write_text("stop")
    for _ in range(40):
        if not supervisor_pid():
            return "stopped"
        time.sleep(0.5)
    subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True)
    return "stopped"


WIDGET_TASK = "LocalAgentSocietyWidget"
WIDGET_EXE_NAME = "Local Agent Society.exe"


def widget_exe() -> Path:
    return REPO / "widget-electron" / "dist" / "win-unpacked" / WIDGET_EXE_NAME


def widget_running() -> bool:
    out = subprocess.run(["tasklist", "/FI", f"IMAGENAME eq {WIDGET_EXE_NAME}", "/NH"],
                         capture_output=True, text=True, errors="replace").stdout
    return WIDGET_EXE_NAME.lower() in out.lower()


def install_widget_task() -> subprocess.CompletedProcess:
    """The widget at logon, in the user's desktop: an SSH or service session has no screen."""
    return _create_logon_task(WIDGET_TASK, widget_exe(), "")


def start_widget() -> str:
    if not widget_exe().exists():
        return "not built (npm run build:win in widget-electron)"
    if widget_running():
        return "running"
    if subprocess.run(["schtasks", "/Run", "/TN", WIDGET_TASK], capture_output=True).returncode != 0:
        install_widget_task()
        subprocess.run(["schtasks", "/Run", "/TN", WIDGET_TASK], capture_output=True)
    return "launched"


def stop_widget() -> str:
    if not widget_running():
        return "not running"
    (REPO / "session" / "widget.running").unlink(missing_ok=True)
    subprocess.run(["taskkill", "/IM", WIDGET_EXE_NAME, "/T", "/F"], capture_output=True)
    return "stopped"


def _backend_up() -> bool:
    import urllib.request
    try:
        with urllib.request.urlopen("http://127.0.0.1:8700/health", timeout=1):
            return True
    except OSError:
        return False


if __name__ == "__main__":
    if sys.argv[1:] == ["supervise"]:
        supervise()
    else:
        print({"start": start, "stop": stop}.get((sys.argv[1:] or ["?"])[0], lambda: "usage: supervise|start|stop")())
