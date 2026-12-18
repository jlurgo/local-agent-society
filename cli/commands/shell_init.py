import shutil
import subprocess
import sys
from pathlib import Path
import click

SHELL_DIR = Path(__file__).resolve().parents[2] / "shell"
SNIPPET = SHELL_DIR / "las-shell-init.zsh"
PS_SNIPPET = SHELL_DIR / "las-shell-init.ps1"
MARKER = "# las shell-init"


def _source_line() -> str:
    return f'[ -f "{SNIPPET}" ] && source "{SNIPPET}"  {MARKER}'


def _ps_source_line() -> str:
    return f"if (Test-Path '{PS_SNIPPET}') {{ . '{PS_SNIPPET}' }}  {MARKER}"


def _add_line(profile: Path, line: str) -> None:
    text = profile.read_text(encoding="utf-8-sig") if profile.exists() else ""
    kept = [l for l in text.splitlines() if not l.rstrip().endswith(MARKER)]
    kept.append(line)
    profile.parent.mkdir(parents=True, exist_ok=True)
    profile.write_text("\n".join(kept) + "\n", encoding="utf-8")


def powershell_profiles() -> list[Path]:
    """$PROFILE of every PowerShell here (5.1 and 7), asked to each one: Documents may live in OneDrive."""
    found = []
    for exe in ("powershell", "pwsh"):
        if not shutil.which(exe):
            continue
        try:
            out = subprocess.run([exe, "-NoProfile", "-NonInteractive", "-Command", "$PROFILE.CurrentUserCurrentHost"],
                                 capture_output=True, text=True, timeout=20).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            continue
        if out and Path(out) not in found:
            found.append(Path(out))
    return found


def execution_policy() -> str:
    try:
        return subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", "Get-ExecutionPolicy"],
                              capture_output=True, text=True, timeout=20).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


@click.command("shell-init")
@click.option("--install", is_flag=True, help="Load it from the shell's profile (~/.zshrc, or PowerShell's $PROFILE on Windows). Idempotent.")
@click.option("--powershell", is_flag=True, help="Print the PowerShell snippet instead of the zsh one.")
def shell_init(install, powershell):
    """Shell integration: tints the terminal background with the agent's color (zsh, and PowerShell on Windows).

    Without options, prints the snippet. --install adds one line to the profile that
    loads shell/las-shell-init.zsh (or .ps1) straight from this checkout, so `las update`
    updates it. See the snippet's header for LAS_TINT=0 and friends.
    """
    windows = sys.platform == "win32"
    if not install:
        click.echo((PS_SNIPPET if powershell or windows else SNIPPET).read_text(encoding="utf-8"), nl=False)
        return
    if not windows:
        zshrc = Path.home() / ".zshrc"
        _add_line(zshrc, _source_line())
        click.echo(f"{zshrc}: sources {SNIPPET}. Open a new terminal (or `source ~/.zshrc`).")
        return
    profiles = powershell_profiles()
    if not profiles:
        raise click.ClickException("no PowerShell found to install into.")
    for p in profiles:
        _add_line(p, _ps_source_line())
        click.echo(f"{p}: loads {PS_SNIPPET}.")
    if execution_policy() in ("Restricted", "AllSigned", "Undefined"):
        click.echo("PowerShell won't run profile scripts with this execution policy. Once:\n"
                   "  Set-ExecutionPolicy -Scope CurrentUser RemoteSigned")
    click.echo("Open a new Windows Terminal tab. (The old console window ignores the tint; Windows Terminal shows it.)")
