"""`las update` / `las changelog` news: conventional-commit subjects grouped into a changelog."""
from pathlib import Path

from cli import updater


def _fake_log(monkeypatch, subjects):
    lines = "\n".join(f"abc{i:04d}\x1f{s}\x1f2026-11-04" for i, s in enumerate(subjects))
    monkeypatch.setattr(updater, "git", lambda *a: lines)


def test_commits_are_parsed_and_bookkeeping_is_dropped(monkeypatch):
    _fake_log(monkeypatch, [
        "feat(widget): ⌨ keyboard",
        "fix: a bubble can be dismissed",
        "refactor!: one case only",
        "docs: boarding test results — 330/330 passing",
        "Merge-less plain subject",
    ])
    commits = updater.commits_between("a", "b")
    assert [c["type"] for c in commits] == ["feat", "fix", "refactor", "other"]
    assert commits[0]["scope"] == "widget" and commits[0]["text"] == "⌨ keyboard"
    assert commits[2]["breaking"] is True
    assert commits[3]["text"] == "Merge-less plain subject"


def test_changelog_groups_in_order_with_counts(monkeypatch):
    monkeypatch.setattr(updater, "_COLOR", False)
    _fake_log(monkeypatch, ["fix: b", "feat(cli): a", "chore: c", "feat: d"])
    out = updater.render_changelog(updater.commits_between("a", "b"))
    assert out.index("✨ New (2)") < out.index("🐛 Fixed (1)") < out.index("🔧 Maintenance (1)")
    assert "cli: a" in out and "• d" in out
    assert "\033[" not in out, "no escape codes when color is off"


def test_empty_changelog_is_empty():
    assert updater.render_changelog([]) == ""


def test_long_subjects_wrap_inside_the_terminal():
    lines = updater._wrap("word " * 60, 20, 80)
    assert len(lines) > 1 and all(len(l) <= 60 for l in lines)


def test_color_follows_claude_code_and_force_vars_but_no_color_wins(monkeypatch):
    import importlib, sys as _sys
    def color_with(**env):
        for k in ("FORCE_COLOR", "CLICOLOR_FORCE", "CLAUDECODE", "NO_COLOR", "TERM"):
            monkeypatch.delenv(k, raising=False)
        for k, v in env.items():
            monkeypatch.setenv(k, v)
        monkeypatch.setattr(_sys.stdout, "isatty", lambda: False)
        return importlib.reload(updater)._COLOR
    assert color_with() is False
    assert color_with(CLAUDECODE="1") is True
    assert color_with(FORCE_COLOR="1") is True
    assert color_with(CLAUDECODE="1", NO_COLOR="1") is False
    assert color_with(FORCE_COLOR="0") is False
    importlib.reload(updater)


def test_a_copy_off_main_is_told_why_its_pull_brings_nothing(monkeypatch):
    def fake(branch, behind):
        answers = {"rev-parse": branch, "rev-list": behind, "fetch": ""}
        monkeypatch.setattr(updater, "git", lambda *a: answers[a[0]])
    fake("main", "0")
    assert updater.off_main_warning() is None
    fake("feature/x", "40")
    msg = updater.off_main_warning()
    assert "on branch feature/x, 40 commit(s) behind origin/main" in msg and "git switch main" in msg
    fake("main", "3")
    assert "on main, 3 commit(s) behind" in updater.off_main_warning()


def _repo_pair(tmp_path):
    """An upstream with package files and a clone of it."""
    import subprocess

    def git(cwd, *args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=cwd, check=True, capture_output=True)

    up, copy = tmp_path / "up", tmp_path / "copy"
    up.mkdir()
    git(up, "init", "-q", "-b", "main")
    (up / "package.json").write_text("{}\n")
    (up / "package-lock.json").write_text('{"node": ">=18"}\n')
    git(up, "add", ".")
    git(up, "commit", "-qm", "one")
    git(tmp_path, "clone", "-q", str(up), str(copy))
    (up / "package-lock.json").write_text('{"node": ">=20"}\n')
    git(up, "commit", "-qam", "two")
    return copy, git


def test_a_lock_rewritten_by_npm_does_not_refuse_the_pull(tmp_path):
    copy, git = _repo_pair(tmp_path)
    (copy / "package-lock.json").write_text('{"node": ">=20", "npm": 1}\n')
    assert updater.discard_npm_lock_noise(copy) == ["package-lock.json"]
    git(copy, "pull", "-q")
    assert updater.vortexia_behind(copy) == 0


def test_a_lock_changed_with_its_package_json_is_someones_work(tmp_path):
    copy, _ = _repo_pair(tmp_path)
    (copy / "package.json").write_text('{"dependencies": {}}\n')
    (copy / "package-lock.json").write_text("mine\n")
    assert updater.discard_npm_lock_noise(copy) == []
    assert (copy / "package-lock.json").read_text() == "mine\n"


def test_a_vortexia_left_behind_is_counted(tmp_path):
    copy, _ = _repo_pair(tmp_path)
    assert updater.vortexia_behind(copy) == 1
    assert updater.vortexia_behind(tmp_path / "nothing") == 0


def test_install_sh_restores_vortexias_lock_before_pulling():
    from pathlib import Path
    sh = (Path(updater.__file__).resolve().parents[1] / "install.sh").read_text()
    assert sh.index("checkout -q -- package-lock.json") < sh.index("git pull -q --no-rebase --no-edit")


def test_update_reloads_the_open_pages_after_syncing_them():
    """The app restarts before `las page sync --all`, so its windows hold the old pages until reloaded (uy-mac, 2026-12-21)."""
    src = (Path(__file__).resolve().parents[1] / "cli" / "updater.py").read_text()
    sync = src.index('"page", "sync", "--all"')
    assert src.index('"widgets", "--reload"', sync) > sync


def test_windows_console_output_never_breaks_the_update():
    """joel-win, 2026-12-21: tasklist answered "INFORMACIÓN: …" in the console's code page and `las update` died decoding it."""
    root = Path(__file__).resolve().parents[1] / "cli"
    for name in ("winservice.py", "updater.py"):
        src = (root / name).read_text()
        assert src.count("text=True") == src.count('text=True, errors="replace"'), name
