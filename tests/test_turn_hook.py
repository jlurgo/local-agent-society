"""The end-of-turn hook: when an agent didn't speak its closing report, the hook
speaks it from the agent's own final message (quietly, no blocked stop); only a
turn with no final text gets the old one-time nudge."""
import json
from pathlib import Path

from cli import turn_hook as th


def agent_dir(tmp_path, locale="es-MX", **more):
    d = tmp_path / "Alpha"
    d.mkdir()
    (d / ".las-agent.json").write_text(json.dumps({"name": "Alpha", "locale": locale, **more}))
    return d


def stale_page(d, at=1_700_000_000):
    """A communication.html saved before the turn's prompt (the transcripts here start at 2026-11-27 10:05; 2023 by default)."""
    import os
    f = d / "communication.html"
    f.write_text("<html></html>")
    os.utime(f, (at, at))
    return f


def transcript(tmp_path, prompt):
    t = tmp_path / "t.jsonl"
    rows = [
        {"type": "user", "timestamp": "2026-11-27T10:00:00Z", "message": {"content": "old prompt"}},
        {"type": "user", "timestamp": "2026-11-27T10:05:00.000Z", "message": {"content": [{"type": "text", "text": prompt}]}},
        {"type": "assistant", "timestamp": "2026-11-27T10:05:05Z", "message": {"content": [{"type": "tool_use"}]}},
        {"type": "user", "timestamp": "2026-11-27T10:05:09Z", "message": {"content": [{"type": "tool_result", "content": "x"}]}},
    ]
    t.write_text("\n".join(json.dumps(r) for r in rows))
    return t


def chat(*kinds):
    return lambda _url: {"messages": [{"kind": k} for k in kinds]}


def test_turn_without_speak_speaks_the_final_message_instead_of_blocking(tmp_path):
    d = agent_dir(tmp_path)
    t = transcript(tmp_path, "fix the bug")
    t.write_text(t.read_text() + "\n" + json.dumps({"type": "assistant", "timestamp": "2026-11-27T10:05:20Z",
        "message": {"content": [{"type": "text", "text": "## Hecho\n\nArreglé el **bug** en `cli/x.py`. Tests en verde."}]}}))
    spoken = []
    p = {"cwd": str(d), "transcript_path": str(t)}
    assert th.claude_stop(p, fetch=chat("message"), speak_post=spoken.append) is None
    assert spoken == [{"text": "Reportando: Arreglé el bug en cli/x.py. Alpha.", "name": "Alpha"}]
    # Claude's own field wins over the transcript
    th.claude_stop({**p, "last_assistant_message": "Listo, reporte hablado."}, fetch=chat(), speak_post=spoken.append)
    assert spoken[-1]["text"] == "Reportando: Listo, reporte hablado. Alpha."


def test_turn_without_speak_or_final_text_is_blocked_once(tmp_path):
    d = agent_dir(tmp_path)
    p = {"cwd": str(d / "sub"), "transcript_path": str(transcript(tmp_path, "fix the bug"))}
    (d / "sub").mkdir()
    got = th.claude_stop(p, fetch=chat("message"))
    assert got["decision"] == "block" and "Reportando" in got["reason"] and "--name Alpha" in got["reason"]
    assert th.claude_stop({**p, "stop_hook_active": True}, fetch=chat()) is None


def test_the_turn_starts_at_the_last_prompt_not_a_tool_result(tmp_path):
    seen = []
    th.claude_stop({"cwd": str(agent_dir(tmp_path)), "transcript_path": str(transcript(tmp_path, "go"))},
                   fetch=lambda url: seen.append(url) or {"messages": []})
    assert "after=1795773900000" in seen[0]


def test_a_turn_that_spoke_is_left_alone(tmp_path):
    p = {"cwd": str(agent_dir(tmp_path)), "transcript_path": str(transcript(tmp_path, "go"))}
    assert th.claude_stop(p, fetch=chat("message", "speak")) is None


def test_housekeeping_and_unknowns_never_nudge(tmp_path):
    d = agent_dir(tmp_path)
    for prompt in ['<channel source="las" kind="probe">[las-channel-probe] x</channel>', "<task-notification>done</task-notification>", th.NUDGE_MARK + " speak"]:
        assert th.claude_stop({"cwd": str(d), "transcript_path": str(transcript(tmp_path, prompt))}, fetch=chat()) is None
    t = str(transcript(tmp_path, "go"))
    assert th.claude_stop({"cwd": str(tmp_path / "nowhere"), "transcript_path": t}, fetch=chat()) is None   # not an agent
    def down(_url):
        raise OSError("backend down")
    assert th.claude_stop({"cwd": str(d), "transcript_path": t}, fetch=down) is None


def test_codex_turn_without_speak_is_nudged_through_its_session(tmp_path, monkeypatch):
    monkeypatch.setattr(th, "STATE_FILE", tmp_path / "state.json")
    d = agent_dir(tmp_path, locale="en-US")
    sent = []
    turn = {"type": "agent-turn-complete", "thread-id": "t1", "cwd": str(d), "input-messages": ["fix it"]}
    posted = []
    assert th.codex_notify(turn, fetch=chat(), send=sent.append, now=lambda: 1000.0, post=posted.append)
    assert posted and posted[0].endswith('/agents/Alpha/terminal-input')
    assert sent[0]["to"] == "Alpha" and sent[0]["session"] == "codex" and "Reporting" in sent[0]["message"]
    nudge_turn = {**turn, "input-messages": [sent[0]["message"]]}
    assert not th.codex_notify(nudge_turn, fetch=chat(), send=sent.append, now=lambda: 1010.0, post=posted.append)
    assert not th.codex_notify(turn, fetch=chat("speak"), send=sent.append, now=lambda: 1020.0, post=posted.append)
    assert len(sent) == 1
    spoken = []
    assert not th.codex_notify({**turn, "last-assistant-message": "Done: fixed it.\nMore."}, fetch=chat(), send=sent.append,
                               now=lambda: 1030.0, post=posted.append, speak_post=spoken.append)
    assert spoken == [{"text": "Reporting: Done: fixed it. More. Alpha.", "name": "Alpha"}] and len(sent) == 1


def test_installers_are_idempotent_and_keep_what_is_there(tmp_path):
    s = tmp_path / "settings.json"
    s.write_text(json.dumps({"model": "x", "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "other"}]}]}}))
    assert th.ensure_claude_hook(s, las="/bin/las") and th.ensure_claude_hook(s, las="/bin/las")
    data = json.loads(s.read_text())
    assert data["model"] == "x" and len(data["hooks"]["Stop"]) == 2
    assert data["hooks"]["Stop"][1]["hooks"][0]["command"] == "/bin/las hook claude-stop"
    assert data["hooks"]["UserPromptSubmit"][0]["hooks"][0]["command"] == "/bin/las hook claude-prompt"

    c = tmp_path / "codex" / "config.toml"
    c.parent.mkdir()
    c.write_text('model = "gpt"\n\n[projects."/x"]\ntrust_level = "trusted"\n')
    assert th.ensure_codex_notify(c, las="/bin/las") and th.ensure_codex_notify(c, las="/bin/las")
    text = c.read_text()
    assert text.count("notify =") == 1 and text.index("notify =") < text.index("[projects")
    other = tmp_path / "codex" / "other.toml"
    other.write_text('notify = ["my-notifier"]\n')
    assert not th.ensure_codex_notify(other, las="/bin/las") and "my-notifier" in other.read_text()


def test_a_typed_prompt_brings_the_voice_back_to_the_mac(tmp_path):
    d = agent_dir(tmp_path)
    posted = []
    assert th.claude_prompt({"cwd": str(d), "prompt": "yo no escuché nada"}, post=posted.append)
    assert posted == [f"{th.BACKEND}/agents/Alpha/terminal-input"]
    for p in ['<channel source="las" kind="message">dictado del teléfono</channel>', "/rename x", ""]:
        assert not th.claude_prompt({"cwd": str(d), "prompt": p}, post=posted.append)
    assert not th.claude_prompt({"cwd": str(tmp_path / "nowhere"), "prompt": "hola"}, post=posted.append)
    assert len(posted) == 1


def test_windows_repins_a_bare_las_hook_to_the_absolute_las_exe(tmp_path, monkeypatch):
    import json as _json
    import cli.turn_hook as h
    path = tmp_path / "settings.json"
    path.write_text(_json.dumps({"hooks": {
        "Stop": [{"hooks": [{"type": "command", "command": "las hook claude-stop", "timeout": 10}]}],
        "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "las hook claude-prompt", "timeout": 5}]}]}}))
    monkeypatch.setattr(h.sys, "platform", "win32")
    assert h.ensure_claude_hook(path, las="C:/Users/u/.las/bin/las.exe")
    hooks = _json.loads(path.read_text())["hooks"]
    assert hooks["Stop"][0]["hooks"][0]["command"] == "C:/Users/u/.las/bin/las.exe hook claude-stop"
    assert hooks["UserPromptSubmit"][0]["hooks"][0]["command"] == "C:/Users/u/.las/bin/las.exe hook claude-prompt"
    assert len(hooks["Stop"]) == 1, "repinned, not duplicated"


def test_a_speak_still_in_the_queue_counts_as_spoken():
    # DataLake, 2026-12-04: the agent's `las speak` waited 33 s in the queue,
    # the hook saw no speak in the chat and spoke a second report.
    def fetch(url):
        return {"count": 1} if "/queue/pending/" in url else {"messages": []}
    assert th.spoke_since("Alpha", 1000, fetch) is True
    assert th.spoke_since("Alpha", 1000, lambda u: {"count": 0} if "/queue/pending/" in u else {"messages": []}) is False


def test_an_older_backend_without_the_pending_endpoint_falls_back_to_the_chat():
    def fetch(url):
        if "/queue/pending/" in url:
            raise OSError("404")
        return {"messages": []}
    assert th.spoke_since("Alpha", 1000, fetch) is False


def test_the_report_is_the_opening_paragraph_up_to_the_length_hint():
    msg = ("| a | b |\n|---|---|\n| 1 | 2 |\n\n```\ncode\n```\n"
           "Arreglé el doble aviso. Ahora el hook mira la cola. Pasan los tests.\n\n## Detalle\n- uno")
    assert th.opening(msg, 40) == "Arreglé el doble aviso", "a table and a code block are never spoken"
    assert th.opening(msg, 280) == "Arreglé el doble aviso. Ahora el hook mira la cola. Pasan los tests"
    assert th.opening("Uno. Dos.\n\nOtro párrafo.", 280) == "Uno. Dos", "only the first paragraph"
    assert th.opening("# Solo un título", 40) == "Solo un título"
    assert th.report_text("X", {"locale": "es-MX", "response_length_hint": 280}, "Hecho. Todo bien.") == "Reportando: Hecho. Todo bien. X."


def test_a_silent_reaction_counts_as_the_turns_report():
    fetch = lambda u: {"messages": [{"kind": "react", "text": "👍"}]} if "/chat" in u else {"count": 0}
    assert th.spoke_since("Alpha", 1000, fetch) is True


def test_a_message_from_the_page_or_another_agent_starts_a_turn_too(tmp_path):
    """Claude Code writes a channel event as a meta entry; it is still the prompt the turn answers."""
    d = agent_dir(tmp_path)
    t = transcript(tmp_path, "an earlier typed prompt")
    rows = [{"type": "user", "isMeta": True, "timestamp": "2026-11-27T10:06:00Z", "message": {"content": "Base directory for this skill"}},
            {"type": "user", "isMeta": True, "timestamp": "2026-11-27T10:07:00Z",
             "message": {"content": '<channel source="las" kind="message" origin="human">¿me leés?</channel>'}},
            {"type": "assistant", "timestamp": "2026-11-27T10:07:30Z", "message": {"content": [{"type": "text", "text": "Sí, te leo entero."}]}}]
    t.write_text(t.read_text() + "\n" + "\n".join(json.dumps(r) for r in rows))
    assert th.turn_prompt(t)[1].startswith('<channel source="las" kind="message"')
    spoken, seen = [], []
    th.claude_stop({"cwd": str(d), "transcript_path": str(t)}, fetch=lambda u: seen.append(u) or {"messages": []}, speak_post=spoken.append)
    assert "after=1795774020000" in seen[0]
    assert spoken == [{"text": "Reportando: Sí, te leo entero. Alpha.", "name": "Alpha"}]


def test_a_claude_session_reports_as_the_agent_it_was_opened_as_wherever_it_cds(tmp_path, monkeypatch):
    # coach@uy-mac, 2026-12-18: a session opened in a repo's agent cd'd into a worktree with no config and its
    # reports went to the grouping agent above. The agent `las claude` pinned wins; Codex never reads it.
    group = tmp_path / "Group"
    (group / "relay-infra" / ".worktrees" / "p3").mkdir(parents=True)
    (group / ".las-agent.json").write_text(json.dumps({"name": "Group"}))
    (group / "relay-infra" / ".las-agent.json").write_text(json.dumps({"name": "relay-infra"}))
    elsewhere = str(group / "relay-infra" / ".worktrees" / "p3")
    monkeypatch.setenv("LAS_SESSION_AGENT_DIR", str(group / "relay-infra"))
    assert th.agent_here(str(group), session=True)[0] == "relay-infra"
    assert th.agent_here(str(group))[0] == "Group"
    monkeypatch.delenv("LAS_SESSION_AGENT_DIR")
    assert th.agent_here(elsewhere, session=True)[0] == "relay-infra"


def test_las_commands_speak_as_the_pinned_agent_from_any_folder(tmp_path, monkeypatch):
    from cli.commands._agent_common import _agent_name_from_cwd
    from cli.path_utils import session_agent_dir
    home = tmp_path / "relay-infra"
    other = tmp_path / "Other"
    for d, n in ((home, "relay-infra"), (other, "Other")):
        d.mkdir()
        (d / ".las-agent.json").write_text(json.dumps({"name": n}))
    monkeypatch.chdir(other)
    assert _agent_name_from_cwd() == "Other"
    monkeypatch.setenv("LAS_SESSION_AGENT_DIR", str(home))
    assert _agent_name_from_cwd() == "relay-infra" and session_agent_dir() == str(home)


def test_shell_init_installs_one_line_per_powershell_profile_and_keeps_the_rest(tmp_path, monkeypatch):
    from click.testing import CliRunner
    from cli.commands import shell_init as si
    prof = tmp_path / "OneDrive" / "Documents" / "WindowsPowerShell" / "Microsoft.PowerShell_profile.ps1"
    prof.parent.mkdir(parents=True)
    prof.write_text("Set-Alias ll ls\n")
    monkeypatch.setattr(si.sys, "platform", "win32")
    monkeypatch.setattr(si, "powershell_profiles", lambda: [prof])
    monkeypatch.setattr(si, "execution_policy", lambda: "RemoteSigned")
    for _ in range(2):
        assert CliRunner().invoke(si.shell_init, ["--install"]).exit_code == 0
    lines = prof.read_text().splitlines()
    assert lines[0] == "Set-Alias ll ls" and sum(l.endswith(si.MARKER) for l in lines) == 1
    assert "las-shell-init.ps1" in lines[-1]


# ── the live page ─────────────────────────────────────────────────────────────

def test_a_live_page_left_untouched_holds_the_stop_once_then_the_report_is_spoken(tmp_path):
    d = agent_dir(tmp_path, live_page=True)
    stale_page(d)
    p = {"cwd": str(d), "transcript_path": str(transcript(tmp_path, "fix the bug")), "last_assistant_message": "Arreglado el bug.\n\nDetalle."}
    spoken = []
    got = th.claude_stop(p, fetch=chat("message"), speak_post=spoken.append)
    assert got["decision"] == "block" and got["reason"].startswith(th.LIVE_MARK)
    assert "estado" in got["reason"] and 'class=\"now\"' in got["reason"] and 'class=\"icon\"' in got["reason"]
    # the report is spoken FIRST, from the work's own words — the human never hears about the page
    assert spoken == [{"text": "Reportando: Arreglado el bug. Alpha.", "name": "Alpha"}]
    assert "ALREADY spoken" in got["reason"] and "say nothing about the page" in got["reason"] and "las speak" not in got["reason"]
    # the continued turn: never held again, and its words are never spoken
    assert th.claude_stop({**p, "stop_hook_active": True, "last_assistant_message": "Página al día."},
                          fetch=chat("message"), speak_post=spoken.append) is None
    assert th.claude_stop({**p, "stop_hook_active": True, "last_assistant_message": ""}, fetch=chat("message"), speak_post=spoken.append) is None
    assert len(spoken) == 1
    # no words to report from: the page is not asked for; the old one-time report nudge instead
    assert th.claude_stop({**p, "last_assistant_message": ""}, fetch=chat("message"))["reason"].startswith(th.NUDGE_MARK)


def test_a_page_saved_during_the_turn_or_missing_is_not_asked_for(tmp_path):
    d = agent_dir(tmp_path, live_page=True)
    p = {"cwd": str(d), "transcript_path": str(transcript(tmp_path, "fix the bug")), "last_assistant_message": "Listo."}
    spoken = []
    assert th.claude_stop(p, fetch=chat("message"), speak_post=spoken.append) is None, "no page at all: nothing to keep"
    (d / "communication.html").write_text("<html>fresh</html>")   # saved now: after the 2026-11-27 prompt
    assert th.claude_stop(p, fetch=chat("message"), speak_post=spoken.append) is None
    assert len(spoken) == 2, "the report is spoken as always"


def test_the_machines_switch_counts_unless_the_agent_decided(tmp_path, monkeypatch):
    from cli import society
    settings = tmp_path / "settings.json"
    monkeypatch.setattr(society, "SETTINGS_FILE", settings)
    d = agent_dir(tmp_path)
    stale_page(d)
    p = {"cwd": str(d), "transcript_path": str(transcript(tmp_path, "go")), "last_assistant_message": "Listo."}
    assert th.claude_stop(p, fetch=chat("message"), speak_post=lambda _b: None) is None, "off by default"
    society.set_live_page(True)
    assert th.claude_stop(p, fetch=chat("message"))["reason"].startswith(th.LIVE_MARK)
    (d / ".las-agent.json").write_text(json.dumps({"name": "Alpha", "locale": "es-MX", "live_page": False}))
    assert th.claude_stop(p, fetch=chat("message"), speak_post=lambda _b: None) is None, "its own no wins"


def test_a_codex_turn_with_a_live_page_is_asked_for_the_page_and_speaks_its_own_report(tmp_path, monkeypatch):
    monkeypatch.setattr(th, "STATE_FILE", tmp_path / "state.json")
    d = agent_dir(tmp_path, locale="en-US", live_page=True)
    stale_page(d, at=100)   # the Codex clock here is now=1000 s, and the turn began 10 min before
    sent = []
    turn = {"type": "agent-turn-complete", "thread-id": "t1", "cwd": str(d), "input-messages": ["fix it"], "last-assistant-message": "Done."}
    spoken = []
    assert th.codex_notify(turn, fetch=chat(), send=sent.append, now=lambda: 1000.0, post=lambda _u: None, speak_post=spoken.append)
    assert spoken == [{"text": "Reporting: Done. Alpha.", "name": "Alpha"}], "the report first, about the work"
    assert sent[0]["to"] == "Alpha" and sent[0]["message"].startswith(th.LIVE_MARK) and "las speak" not in sent[0]["message"]
    nudge_turn = {**turn, "input-messages": [sent[0]["message"]]}
    assert not th.codex_notify(nudge_turn, fetch=chat(), send=sent.append, now=lambda: 1010.0, post=lambda _u: None)
    assert len(sent) == 1


def test_a_turn_las_itself_started_never_asks_for_the_page(tmp_path):
    d = agent_dir(tmp_path, live_page=True)
    stale_page(d)
    spoken = []
    for prompt in ('<channel source="las" kind="message" sender="LAS" origin="system" msg_id="1" ts="1" agent="Alpha">LAS ahora está en castellano.</channel>',
                   "[speech queue] 2 of your voice messages piled up unplayed"):
        p = {"cwd": str(d), "transcript_path": str(transcript(tmp_path, prompt)), "last_assistant_message": "Entendido."}
        assert th.claude_stop(p, fetch=chat("message"), speak_post=spoken.append) is None, prompt[:20]
    human = '<channel source="las" kind="message" sender="LasDev" origin="human" msg_id="2" ts="2" agent="Alpha">dale</channel>'
    p = {"cwd": str(d), "transcript_path": str(transcript(tmp_path, human)), "last_assistant_message": "Listo."}
    assert th.claude_stop(p, fetch=chat("message"))["reason"].startswith(th.LIVE_MARK), "the human's words still do"
