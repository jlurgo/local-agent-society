"""A live page (docs: las-agent §12): the setting, machine-wide or per agent, and `las page live`."""
import json
from click.testing import CliRunner

from cli import society
from cli.commands import page as page_cmd


def test_the_setting_is_off_unless_set_and_an_agent_can_decide_for_itself(tmp_path):
    f = tmp_path / "settings.json"
    assert society.live_page_setting(f) is False
    assert society.live_page_on({}, f) is False
    assert society.set_live_page(True, f) is True
    assert society.live_page_on({}, f) is True
    assert society.live_page_on({"live_page": False}, f) is False
    assert society.live_page_on({"live_page": True}, tmp_path / "none.json") is True
    assert society.live_page_on({"live_page": "yes"}, f) is True, "anything but a bool follows the machine"
    assert json.loads(f.read_text())["live_page"] is True


def test_las_page_live_sets_the_agent_or_the_machine(tmp_path, monkeypatch):
    settings = tmp_path / "settings.json"
    monkeypatch.setattr(society, "SETTINGS_FILE", settings)
    d = tmp_path / "Alpha"
    d.mkdir()
    cfg = d / ".las-agent.json"
    cfg.write_text(json.dumps({"name": "Alpha", "locale": "es-MX"}))
    monkeypatch.setattr(page_cmd, "session_agent_dir", lambda: d)
    run = lambda *a: CliRunner().invoke(page_cmd.page, ["live", *a])
    assert "auto (off" in run().output
    assert "live page on" in run("on").output and json.loads(cfg.read_text())["live_page"] is True
    assert "live page off" in run("off").output and json.loads(cfg.read_text())["live_page"] is False
    assert "auto (off" in run("auto").output and "live_page" not in json.loads(cfg.read_text())
    assert "on this machine: on" in run("on", "--all").output and society.live_page_setting(settings) is True
    assert "auto (on" in run().output
    assert run("auto", "--all").exit_code != 0
