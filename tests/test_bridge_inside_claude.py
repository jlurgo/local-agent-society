"""`inside_claude_session`: CLAUDECODE alone is not proof — a terminal app started from a Claude session
hands the variable to every later window (Ghostty, 2026-12-14)."""
from cli.commands import bridge


def test_no_variable_means_outside(monkeypatch):
    monkeypatch.delenv("CLAUDECODE", raising=False)
    assert bridge.inside_claude_session() is False


def test_inherited_variable_without_a_claude_ancestor_is_outside(monkeypatch):
    monkeypatch.setenv("CLAUDECODE", "1")
    monkeypatch.setattr(bridge, "_ancestor_names", lambda: ["zsh", "login", "ghostty"])
    assert bridge.inside_claude_session() is False


def test_variable_with_a_claude_ancestor_is_inside(monkeypatch):
    monkeypatch.setenv("CLAUDECODE", "1")
    monkeypatch.setattr(bridge, "_ancestor_names", lambda: ["zsh", "claude", "zsh", "login", "ghostty"])
    assert bridge.inside_claude_session() is True


def test_unknown_tree_falls_back_to_the_variable(monkeypatch):
    monkeypatch.setenv("CLAUDECODE", "1")
    monkeypatch.setattr(bridge, "_ancestor_names", lambda: None)
    assert bridge.inside_claude_session() is True


def test_windows_tree_is_walked_from_one_cim_query(monkeypatch):
    import os
    import subprocess
    me = os.getppid()
    out = f"{me} 200 powershell.exe\n200 300 claude.exe\n300 4 explorer.exe\n"
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, stdout=out, stderr=""))
    assert bridge._ancestor_names_windows() == ["powershell.exe", "claude.exe", "explorer.exe"]
