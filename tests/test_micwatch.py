import sys

import backend.micwatch as mw


def test_the_widget_and_the_os_listeners_do_not_count():
    assert not mw.counts("/System/Library/PrivateFrameworks/CoreSpeech.framework/corespeechd")
    assert not mw.counts("/x/Local Agent Society.app/Contents/Frameworks/Local Agent Society Helper.app/Contents/MacOS/Local Agent Society Helper")
    assert not mw.counts("")


def test_a_terminal_voice_mode_or_a_call_counts():
    assert mw.counts("/Users/x/.local/bin/claude")
    assert mw.counts("/Users/x/.codex/packages/standalone/current/bin/codex")
    assert mw.counts("C:\\Program Files\\Zoom\\bin\\Zoom.exe")
    assert not mw.counts("C:\\Program Files\\Zoom\\bin\\Zoom.exe", {"zoom"})


def test_capturing_never_raises(monkeypatch):
    monkeypatch.setattr(mw, "_mac_capturing", lambda: 1 / 0)
    monkeypatch.setattr(mw, "_win_capturing", lambda: 1 / 0)
    assert mw.capturing() == []


def test_talking_apps_names_each_app_once(monkeypatch):
    monkeypatch.setattr(mw, "capturing", lambda: [(1, "/bin/claude"), (2, "/bin/claude"), (3, "corespeechd")])
    assert mw.talking_apps() == ["claude"]


def test_a_truncated_widget_name_is_still_the_widget():
    # uy-mac, 2026-12-04: ps printed "(Local Agent Soci)" for the widget's own dictation
    assert not mw.counts("(Local Agent Soci)")
    assert not mw.counts("/Applications/Local Agent Society.app/Contents/Frameworks/Local Agent Society Helper (Renderer)")
    assert mw.counts("claude")


def test_a_voice_mode_left_on_stops_silencing_everyone(monkeypatch):
    # uy-mac, 2026-12-16: two Codex voice modes left on silenced both Macs for 80 minutes
    now = [0.0]
    on = [(1, "/x/codex-voice-host"), (2, "/x/zoom.us")]
    monkeypatch.setattr(mw, "capturing", lambda: list(on))
    monkeypatch.setattr(mw, "_open_since", {})
    monkeypatch.setattr(mw, "_loaded", True)
    apps = lambda: mw.talking_apps(clock=lambda: now[0])
    assert apps() == ["codex-voice-host", "zoom.us"]
    now[0] = mw.OPEN_MIC_MAX_S - 1
    assert apps() == ["codex-voice-host", "zoom.us"]
    now[0] = mw.OPEN_MIC_MAX_S + 1
    assert apps() == ["zoom.us"], "a long call still keeps the voices quiet"
    on.append((3, "/x/codex-voice-host"))
    assert "codex-voice-host" in apps(), "one just opened counts, whatever an older one does"
    del on[0], on[-1]
    apps()
    on.append((1, "/x/codex-voice-host"))
    assert "codex-voice-host" in apps(), "closed and opened again: it counts again"


def test_an_open_mic_keeps_its_count_across_a_restart(monkeypatch, tmp_path):
    # uy-mac, 2026-12-17: every `las update` restarted the 10 minutes and silenced the Mac again
    state = tmp_path / "open.json"
    on = [(7, "/x/codex-voice-host")]
    monkeypatch.setattr(mw, "capturing", lambda: list(on))
    monkeypatch.setattr(mw, "STATE_FILE", state)
    monkeypatch.setattr(mw, "_open_since", {})
    monkeypatch.setattr(mw, "_loaded", False)
    wall = [1000.0]
    monkeypatch.setattr(mw.time, "time", lambda: wall[0])
    assert mw.talking_apps(clock=lambda: 50.0) == ["codex-voice-host"]
    assert state.exists()
    # the backend restarts 11 minutes later: a new monotonic clock, the same open mic
    wall[0] += mw.OPEN_MIC_MAX_S + 60
    monkeypatch.setattr(mw, "_open_since", {})
    monkeypatch.setattr(mw, "_loaded", False)
    assert mw.talking_apps(clock=lambda: 3.0) == []
