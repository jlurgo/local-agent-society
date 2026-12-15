"""The installers speak the chosen language: `install.sh --lang es|en`,
`install.ps1 -Lang es|en`, else the OS locale — and leave it as `las lang`."""
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INSTALL = ROOT / "install.sh"
INSTALL_PS1 = ROOT / "install.ps1"


def _language_block() -> str:
    lines = INSTALL.read_text(encoding="utf-8").splitlines()
    start = next(i for i, l in enumerate(lines) if l.startswith("LAS_LANG=\"\""))
    end = next(i for i, l in enumerate(lines) if l.startswith("t() {"))
    return "\n".join(lines[start:end + 1])


def _run(tmp_path, *args, apple_locale="en_US", env_lang="C"):
    fake = tmp_path / "bin"
    fake.mkdir(exist_ok=True)
    (fake / "defaults").write_text(f"#!/bin/sh\necho {apple_locale}\n")
    (fake / "defaults").chmod(0o755)
    script = _language_block() + '\necho "$LAS_LANG $LANG_EXPLICIT $(t yes sí)"'
    return subprocess.run(["bash", "-c", script, "install.sh", *args], capture_output=True, text=True,
                          env={"PATH": f"{fake}:/usr/bin:/bin", "LANG": env_lang})


def test_install_sh_takes_lang_or_the_macs_own(tmp_path):
    assert _run(tmp_path, "--lang", "es").stdout.split() == ["es", "1", "sí"]
    assert _run(tmp_path, "--lang=en", apple_locale="es_AR").stdout.split() == ["en", "1", "yes"]
    assert _run(tmp_path, apple_locale="es_MX").stdout.split() == ["es", "0", "sí"], "no flag: the Mac's language"
    assert _run(tmp_path, apple_locale="fr_FR").stdout.split() == ["en", "0", "yes"], "anything but es*: English"
    bad = _run(tmp_path, "--lang", "fr")
    assert bad.returncode == 2 and "es or en" in bad.stderr


def test_install_sh_has_spanish_messages_and_stores_las_lang():
    text = INSTALL.read_text(encoding="utf-8")
    assert "Instalando dependencias de Python" in text and "¡Listo! Para empezar:" in text
    assert "society.set_lang" in text and "LANG_EXPLICIT" in text
    assert subprocess.run(["bash", "-n", str(INSTALL)]).returncode == 0


def test_install_ps1_takes_lang_and_keeps_its_strings_ascii():
    """No BOM (`irm | iex` must not see one) and Windows PowerShell 5.1 reads a BOM-less
    file as ANSI: outside comments the file stays ASCII; accents are {a}-style tokens."""
    raw = INSTALL_PS1.read_bytes()
    assert not raw.startswith(b"\xef\xbb\xbf")
    text = raw.decode("utf-8")
    code = [l for l in text.splitlines() if not l.lstrip().startswith("#")]
    assert all(l.isascii() for l in code), [l for l in code if not l.isascii()]
    assert '[array]::IndexOf($args, "-Lang")' in text and "(Get-Culture).Name" in text and "$env:LAS_LANG" in text
    assert "Requisitos previos" in text and "Instalando Git" in text and "society.set_lang" in text
    assert "function T(" in text and '"{n}" = [char]0xF1' in text


def test_windows_installer_keeps_git_on_the_path_and_never_builds_over_a_running_or_stale_las():
    ps1 = (Path(__file__).parent.parent / "install.ps1").read_text(encoding="utf-8")
    assert ps1.count("Save-GitPath") == 2                                   # defined and called (Joel, 2026-12-15)
    assert "checkout -q -- bridge/package-lock.json widget-electron/package-lock.json" in ps1
    assert "could not update $clone" in ps1                                 # a refused pull stops the install
    assert ps1.index("& $lasExe stop") < ps1.index('Step "1/8"')            # Windows locks the files of what runs
    assert "if ($widgetTree -and $fresh" in ps1
