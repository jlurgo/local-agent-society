"""
Serialization tests for the TTS speak queue — backend/main.py's _drain_one()
and POST /queue/ack.

The queue exists so two agents never talk over each other. Playback happens
inside each agent's own widget process, so the drainer has to pace itself on
the widget's ack: publish one envelope, block until that clip is reported
done (or skipped), only then publish the next. These tests drive
_drain_one() directly — no background thread, no vortexia (_vortexia_publish
is captured) — and check that ordering, plus the two safety valves that keep
an absent or stalled widget from freezing everyone else's speech.

Regression for 2026-09-28: the drainer used to pop-and-publish as fast as it
could, so N agents reporting in the same second produced N overlapping
voices (four clips synthesized within 2s in session/widget.log).
"""
import json
import re
import sys
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient


class _NoStartThread(threading.Thread):
    """Import backend.main without its module-level drainer thread running."""

    def start(self):
        pass


@pytest.fixture
def app_module(tmp_path, monkeypatch):
    sys.path.insert(0, str(Path(__file__).parent.parent))
    if "backend.main" in sys.modules:
        del sys.modules["backend.main"]

    monkeypatch.setattr(threading, "Thread", _NoStartThread)
    import backend.main as main
    monkeypatch.undo()

    monkeypatch.setattr(main, "QUEUE_FILE", tmp_path / "queue.json")
    monkeypatch.setattr(main, "MUTED_FILE", tmp_path / "muted.json")
    # This machine's own switches must not leak in: mute-all, nearby machines, apps on the mic.
    monkeypatch.setattr(main, "MUTE_ALL_FILE", tmp_path / "mute_all.json")
    monkeypatch.setattr(main, "_neighbors", main.nb.NeighborList(tmp_path / "nearby.json", main.load_json, main.save_json))
    monkeypatch.setattr(main, "_apps_talking", [])
    monkeypatch.setattr(main, "_remote_speakers", main.nb.RemoteHolds(main.nb.SPEAKING_TTL_S))
    monkeypatch.setattr(main, "SPEECH_SETTINGS_FILE", tmp_path / "speech_settings.json")
    monkeypatch.setattr(main, "SPEAK_INFLIGHT_FILE", tmp_path / "speak-inflight.json")
    main._micwatch_ready.set()
    # Short grace / no inter-clip gap so the "nobody claimed it" valve and the
    # happy path both run in well under a second.
    monkeypatch.setattr(main, "SPEAK_PICKUP_GRACE_S", 0.2)
    monkeypatch.setattr(main, "SPEAK_GAP_S", 0.0)

    published = []

    def capture_publish(topic, envelope, retain=False):
        published.append((topic, envelope))
        return True

    monkeypatch.setattr(main, "_vortexia_publish", capture_publish)
    main._published = published
    return main


@pytest.fixture
def client(app_module):
    return TestClient(app_module.app)


def _enqueue(client, name, text="Reporting: done."):
    resp = client.post("/queue/speak", json={"text": text, "voice": "Samantha", "name": name})
    assert resp.status_code == 200


def _drain_in_thread(app_module, times=1):
    def run():
        for _ in range(times):
            app_module._drain_one()

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return t


def _wait_published(app_module, count, timeout=2.0):
    deadline = time.time() + timeout
    while len(app_module._published) < count and time.time() < deadline:
        time.sleep(0.01)
    assert len(app_module._published) >= count, (
        f"expected {count} published envelope(s), got {len(app_module._published)}"
    )
    return app_module._published[count - 1][1]


def _ack(client, speak_id, phase, reason=None, duration_ms=None):
    body = {"id": speak_id, "phase": phase}
    if reason:
        body["reason"] = reason
    if duration_ms is not None:
        body["duration_ms"] = duration_ms
    return client.post("/queue/ack", json=body)


# ── the serialization itself ──────────────────────────────────────────────────

def test_speak_envelope_carries_an_id_and_drainer_waits_for_done(app_module, client):
    _enqueue(client, "A")
    t = _drain_in_thread(app_module)

    env = _wait_published(app_module, 1)
    assert app_module._published[0][0] == app_module.SPEAK_TOPIC
    assert env["kind"] == "speak" and env["to"] == "A"
    assert "voice" not in env, "the widget speaks with the agent's own Kokoro voice"
    assert env["id"], "every speak envelope must carry an id the widget can ack"

    assert _ack(client, env["id"], "started").json() == {"ok": True, "known": True}
    time.sleep(app_module.SPEAK_PICKUP_GRACE_S + 0.2)
    assert t.is_alive(), "after 'started' the drainer must keep waiting for 'done', well past the pickup grace"

    assert _ack(client, env["id"], "done").json() == {"ok": True, "known": True}
    t.join(timeout=2)
    assert not t.is_alive(), "'done' must release the drainer"
    assert env["id"] not in app_module._speak_acks, "finished clips must not stay tracked"


def test_second_agent_is_not_published_until_first_reports_done(app_module, client):
    """The regression: two agents reporting at once must come out one after the other."""
    _enqueue(client, "A", "first agent's report")
    _enqueue(client, "B", "second agent's report")
    t = _drain_in_thread(app_module, times=2)

    first = _wait_published(app_module, 1)
    assert first["to"] == "A"
    _ack(client, first["id"], "started")
    time.sleep(app_module.SPEAK_PICKUP_GRACE_S + 0.3)
    assert len(app_module._published) == 1, "B was published while A was still playing — voices would overlap"

    _ack(client, first["id"], "done")
    second = _wait_published(app_module, 2)
    assert second["to"] == "B"
    assert second["id"] != first["id"]
    _ack(client, second["id"], "done")
    t.join(timeout=2)
    assert not t.is_alive()


def test_skipped_ack_releases_the_queue_immediately(app_module, client):
    """A muted (or voiceless, or failed) widget must free the speaker at once —
    not sit on the full per-clip timeout for a clip that never plays."""
    _enqueue(client, "Quiet", "x" * 2000)  # long text → long ceiling if it waited for 'done'
    t = _drain_in_thread(app_module)
    env = _wait_published(app_module, 1)
    _ack(client, env["id"], "started")
    _ack(client, env["id"], "skipped", reason="muted")
    t.join(timeout=1)
    assert not t.is_alive()


# ── safety valves ─────────────────────────────────────────────────────────────

def test_unclaimed_speak_is_dropped_after_the_pickup_grace(app_module, client):
    """No widget for that agent (closed, stale build, vortexia down): move on
    after the short grace instead of the long playback timeout."""
    _enqueue(client, "Ghost")
    started = time.time()
    assert app_module._drain_one() is True
    elapsed = time.time() - started
    assert app_module.SPEAK_PICKUP_GRACE_S <= elapsed < app_module.SPEAK_PICKUP_GRACE_S + 1.0
    assert app_module._speak_acks == {}


def test_stalled_widget_hits_the_per_clip_ceiling(app_module, client, monkeypatch):
    """Playing but never reported done (widget died mid-clip): the ceiling fires."""
    monkeypatch.setattr(app_module, "SPEAK_PLAY_SLACK_S", 0.2)
    _enqueue(client, "A")
    t = _drain_in_thread(app_module)
    env = _wait_published(app_module, 1)
    _ack(client, env["id"], "started")
    assert _ack(client, env["id"], "playing", duration_ms=100).json()["known"] is True
    t.join(timeout=2)
    assert not t.is_alive(), "drainer must give up on a playing clip once its real duration + slack passes"
    assert app_module._speak_acks == {}


def test_speak_timeout_follows_the_real_duration_and_is_capped(app_module):
    short = app_module._speak_timeout_for("Reporting: done. X.")
    long = app_module._speak_timeout_for("x" * 5000)
    assert short < long
    assert long == app_module.SPEAK_MAX_WAIT_S
    assert app_module._speak_timeout_for("x" * 5000, duration_s=4.0) == 4.0 + app_module.SPEAK_PLAY_SLACK_S, \
        "the widget's measured duration beats the text estimate"


# ── the speaker lock: a clip plays only during its own turn ────────────────────

def test_slow_synthesis_keeps_the_turn_instead_of_releasing_the_next_voice(app_module, client, monkeypatch):
    """Regression 2026-10-14: synthesis took 27-82s, the old text-length timeout
    (~20s) released the next agent mid-synthesis, and four clips played at once.
    Synthesis has its own budget now: the next agent waits."""
    monkeypatch.setattr(app_module, "SPEAK_SYNTH_MAX_S", 5.0)
    _enqueue(client, "A", "short")
    _enqueue(client, "B", "short")
    t = _drain_in_thread(app_module, times=2)
    first = _wait_published(app_module, 1)
    _ack(client, first["id"], "started")
    time.sleep(1.0)   # well past the pickup grace, synthesis still running
    assert len(app_module._published) == 1, "B must not start while A is still synthesizing"
    assert _ack(client, first["id"], "playing", duration_ms=500).json()["known"] is True
    _ack(client, first["id"], "done")
    second = _wait_published(app_module, 2)
    _ack(client, second["id"], "skipped", reason="muted")
    t.join(timeout=2)
    assert not t.is_alive()


def test_a_clip_whose_turn_ended_is_refused_when_it_finally_wants_to_play(app_module, client, monkeypatch):
    """When synthesis outlives its budget the turn moves on — and the late clip
    must NOT play over the next one: its `playing` request is refused."""
    monkeypatch.setattr(app_module, "SPEAK_SYNTH_MAX_S", 0.2)
    _enqueue(client, "A")
    t = _drain_in_thread(app_module)
    env = _wait_published(app_module, 1)
    _ack(client, env["id"], "started")
    t.join(timeout=2)
    assert not t.is_alive(), "the synthesis budget releases the turn"
    assert _ack(client, env["id"], "playing", duration_ms=1000).json() == {"ok": True, "known": False}, \
        "late clip refused — the widget drops it instead of talking over the current turn"


def test_a_grant_racing_the_synthesis_timeout_keeps_the_turn(app_module):
    speak_id = "race"
    import threading as _t
    app_module._speak_acks[speak_id] = {"started": _t.Event(), "playing": _t.Event(), "done": _t.Event(),
                                        "granted": False, "duration_s": None, "name": "A"}
    assert app_module._ack_speak(speak_id, "playing", 1500) is True
    assert app_module._retire_unless_granted(speak_id) is False, "granted in the same instant: the clip is playing, keep waiting for done"
    assert app_module._speak_acks[speak_id]["duration_s"] == 1.5
    app_module._speak_acks.pop(speak_id)


def test_only_one_drainer_per_machine(app_module, tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "TTS_DRAINER_LOCK", tmp_path / "tts-drainer.lock")
    first = app_module._acquire_drainer_lock()
    assert first is not None
    assert app_module._acquire_drainer_lock() is None, "a second backend process must not drain the same queue"
    first.close()
    again = app_module._acquire_drainer_lock()
    assert again is not None, "the stand-by takes over once the holder is gone"
    again.close()


def test_failed_publish_does_not_wait(app_module, client, monkeypatch):
    monkeypatch.setattr(app_module, "_vortexia_publish", lambda *a, **k: False)
    monkeypatch.setattr(app_module, "SPEAK_RETRY_S", 0)
    _enqueue(client, "A")
    started = time.time()
    assert app_module._drain_one() is False
    assert time.time() - started < app_module.SPEAK_PICKUP_GRACE_S
    assert app_module._speak_acks == {}


# ── filters that never reach vortexia ─────────────────────────────────────────

def test_muted_agent_goes_out_silent_for_its_bubble_without_a_turn(app_module, client):
    """Muting is not hiding: the words still reach the widget, flagged muted, so the agent's speech bubble
    shows them. No voice plays, so the drainer does not wait for an ack (2026-12-21)."""
    app_module.save_json(app_module.MUTED_FILE, ["Quiet"])
    _enqueue(client, "Quiet")
    t0 = time.time()
    assert app_module._drain_one() is True
    assert time.time() - t0 < 0.15, "a silent clip holds no turn"
    assert len(app_module._published) == 1
    topic, env = app_module._published[0]
    assert topic == app_module.SPEAK_TOPIC
    assert env["kind"] == "speak" and env["to"] == "Quiet" and env["text"] == "Reporting: done." and env["muted"] is True
    assert app_module._speak_acks == {}, "nothing to ack: no turn was opened"


def test_mute_all_goes_out_silent_too(app_module, client):
    app_module.save_json(app_module.MUTE_ALL_FILE, {"on": True})
    _enqueue(client, "Loud")
    assert app_module._drain_one() is True
    assert [e["muted"] for _t, e in app_module._published] == [True]


def test_speak_needs_no_voice_and_ignores_a_legacy_one(app_module, client):
    assert client.post("/queue/speak", json={"text": "hi", "name": "X"}).status_code == 200
    assert client.post("/queue/speak", json={"text": "hi", "voice": "Paulina", "name": "Y"}).status_code == 200
    assert [m.get("voice") for m in app_module.load_json(app_module.QUEUE_FILE, [])] == [None, None]


def test_empty_queue_reports_idle(app_module):
    assert app_module._drain_one() is False


# ── POST /queue/ack contract ──────────────────────────────────────────────────

def test_ack_for_unknown_id_is_harmless(client):
    resp = client.post("/queue/ack", json={"id": "deadbeef", "phase": "done"})
    assert resp.status_code == 200
    assert resp.json() == {"ok": True, "known": False}


@pytest.mark.parametrize("body", [
    {"id": "x", "phase": "maybe"},
    {"id": "", "phase": "done"},
    {"phase": "done"},
])
def test_ack_validates_its_input(client, body):
    assert client.post("/queue/ack", json=body).status_code == 422


# ── the mic hold: nothing speaks over a dictation ────────────────────────────
#
# 2026-10-20: LAS voices played over the user's dictation, contaminating the
# audio — and a long dictation may be impossible to repeat. While a widget
# records, the queue is held: no new turn, the clip in flight pauses in its
# widget and its budgets stop counting, nothing is dropped.

def test_a_held_queue_starts_no_turn_and_keeps_every_request(app_module, client):
    _enqueue(client, "A")
    assert client.post("/queue/hold", json={"holding": True}).json()["held"] is True
    assert app_module._drain_one() is False
    assert app_module._published == [] and len(client.get("/queue").json()) == 1, "held, not dropped"
    assert client.post("/queue/hold", json={"holding": False}).json()["held"] is False
    t = _drain_in_thread(app_module)
    env = _wait_published(app_module, 1)
    _ack(client, env["id"], "skipped", reason="test")
    t.join(timeout=2)


def test_the_hold_freezes_the_budget_of_the_clip_in_flight(app_module, client, monkeypatch):
    monkeypatch.setattr(app_module, "SPEAK_PLAY_SLACK_S", 0.2)
    _enqueue(client, "A")
    t = _drain_in_thread(app_module)
    env = _wait_published(app_module, 1)
    _ack(client, env["id"], "started")
    assert _ack(client, env["id"], "playing", duration_ms=10).json()["known"] is True
    client.post("/queue/hold", json={"holding": True})   # the user starts dictating mid-clip
    time.sleep(0.8)
    assert t.is_alive(), "the paused clip keeps its turn while the mic holds the queue"
    client.post("/queue/hold", json={"holding": False})
    _ack(client, env["id"], "done")
    t.join(timeout=2)
    assert not t.is_alive()


def test_an_unrenewed_hold_lapses_so_a_crashed_widget_cannot_silence_everyone(app_module, client, monkeypatch):
    monkeypatch.setattr(app_module, "MIC_HOLD_TTL_S", 0.1)
    client.post("/queue/hold", json={"holding": True})
    assert app_module._mic_held()
    time.sleep(0.2)
    assert not app_module._mic_held()


# ── backlog digest ────────────────────────────────────────────────────────────

def test_a_backlog_that_waited_is_replaced_by_a_request_for_one_summary(app_module, monkeypatch):
    main = app_module
    old = time.time() - 60
    main.save_json(main.QUEUE_FILE, [
        {"text": "lo encendí", "name": "A", "ts": old},
        {"text": "hola", "name": "B", "ts": old},
        {"text": "lo apagué", "name": "A", "ts": old + 1},
        {"text": "lo encendí otra vez", "name": "A", "ts": old + 2},
    ])
    sent = []
    monkeypatch.setattr(main, "_route_send", lambda **kw: sent.append(kw) or {"injected": True, "relayed": False})
    main._digest_backlogs_once()
    assert [i["name"] for i in main.load_json(main.QUEUE_FILE, [])] == ["B"]
    assert len(sent) == 1 and sent[0]["to"] == "A"
    msg = sent[0]["message"]
    assert "1. lo encendí\n2. lo apagué\n3. lo encendí otra vez" in msg
    assert "las speak" in msg and "--name A" in msg


def test_a_fresh_backlog_waits_and_the_threshold_is_configurable(app_module, monkeypatch):
    main = app_module
    now = time.time()
    main.save_json(main.QUEUE_FILE, [{"text": str(i), "name": "A", "ts": now} for i in range(5)])
    sent = []
    monkeypatch.setattr(main, "_route_send", lambda **kw: sent.append(kw))
    main.save_json(main.SPEECH_SETTINGS_FILE, {"summarize_after": 3, "summarize_wait_s": 30})
    main._digest_backlogs_once()
    assert not sent and len(main.load_json(main.QUEUE_FILE, [])) == 5
    main.save_json(main.SPEECH_SETTINGS_FILE, {"summarize_after": 0})
    main.save_json(main.QUEUE_FILE, [{"text": str(i), "name": "A", "ts": now - 100} for i in range(5)])
    main._digest_backlogs_once()
    assert not sent, "0 turns the digest off"
    main.save_json(main.SPEECH_SETTINGS_FILE, {"summarize_after": 6})
    main._digest_backlogs_once()
    assert not sent, "5 clips < 6"


def test_queue_settings_endpoint_clamps(app_module):
    main = app_module
    c = TestClient(main.app)
    assert c.get("/queue/settings").json()["summarize_after"] == 2
    r = c.put("/queue/settings", json={"summarize_after": 1, "summarize_wait_s": 99999}).json()
    assert r["summarize_after"] == 2 and r["summarize_wait_s"] == 3600
    assert c.put("/queue/settings", json={"summarize_wait_s": 45}).json() == {**r, "summarize_wait_s": 45}


def test_queue_pending_counts_an_agents_queued_speech_after_a_time(app_module):
    main = app_module
    c = TestClient(main.app)
    main.save_json(main.QUEUE_FILE, [
        {"text": "a", "name": "A", "ts": 100.0},
        {"text": "b", "name": "A", "ts": 200.0},
        {"text": "c", "name": "B", "ts": 300.0},
    ])
    assert c.get("/queue/pending/A?after=150000").json()["count"] == 1
    assert c.get("/queue/pending/A").json()["count"] == 2
    assert c.get("/queue/pending/C").json()["count"] == 0


def test_nothing_new_starts_while_a_neighbors_agent_is_speaking(app_module, client):
    main = app_module
    main._neighbors.add("uy-mac")
    _enqueue(client, "A", "espero mi turno")
    main._on_env_signal(json.dumps({"from": "uy-mac", "signal": {"type": "speaking", "on": True}}).encode())
    assert main._drain_one() is False
    assert len(main.load_json(main.QUEUE_FILE, [])) == 1, "still queued, not dropped"
    main._on_env_signal(json.dumps({"from": "uy-mac", "signal": {"type": "speaking", "on": False}}).encode())
    assert not main._remote_speakers.held()


def test_a_stranger_cannot_take_the_floor(app_module):
    main = app_module
    main._on_env_signal(json.dumps({"from": "far-away", "signal": {"type": "speaking", "on": True}}).encode())
    assert not main._remote_speakers.held()


def test_a_silent_reaction_is_published_at_once_and_never_queued(app_module, client):
    assert client.post("/queue/react", json={"text": " 👍 ", "name": "Robo"}).status_code == 200
    assert client.get("/queue").json() == []
    topic, env = app_module._published[-1]
    assert topic == app_module.SPEAK_TOPIC and env["kind"] == "react" and env["to"] == "Robo" and env["text"] == "👍"
    assert client.post("/queue/react", json={"text": "  ", "name": "Robo"}).status_code == 422


def test_the_agents_page_is_served_with_its_files_and_nothing_else(app_module, client, tmp_path, monkeypatch):
    folder = tmp_path / "robo"
    (folder / "communication-files").mkdir(parents=True)
    (folder / "communication.html").write_text("<html>page</html>")
    (folder / "communication-files" / "stamp.js").write_text("lasStamp({})")
    (folder / "secret.txt").write_text("no")
    (folder / ".las-agent.json").write_text('{"name": "Robo"}')
    monkeypatch.setattr(app_module, "REGISTRY_FILE", tmp_path / "registry.json")
    (tmp_path / "registry.json").write_text(json.dumps({"Robo": {"path": str(folder)}}))
    assert client.get("/agents/Robo/page", follow_redirects=False).status_code == 307
    r = client.get("/agents/Robo/page/")
    assert r.status_code == 200 and "page" in r.text and r.headers["cache-control"] == "no-store"
    assert client.get("/device/agents/Robo/page/communication-files/stamp.js").text == "lasStamp({})"
    for bad in ("secret.txt", ".las-agent.json", "communication-files/../secret.txt"):
        assert client.get(f"/agents/Robo/page/{bad}").status_code == 404
    assert client.get("/agents/Nobody/page/").status_code == 404


def test_voice_from_the_page_is_kept_and_delivered_as_audio_only_from_this_machine(app_module, client, tmp_path, monkeypatch):
    import struct
    folder = tmp_path / "robo"; folder.mkdir()
    (folder / ".las-agent.json").write_text(json.dumps({"name": "Robo", "locale": "es-MX"}))
    monkeypatch.setattr(app_module, "REGISTRY_FILE", tmp_path / "registry.json")
    monkeypatch.setattr(app_module.audio_store, "AUDIO_DIR", tmp_path / "audio")
    monkeypatch.setattr(app_module, "_maintain_audio_later", lambda agent: None)
    (tmp_path / "registry.json").write_text(json.dumps({"Robo": {"path": str(folder)}}))
    data = b"\x00\x00\x00" * 4800
    body = b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, 48000, 144000, 3, 24) + b"data" + struct.pack("<I", len(data)) + data
    ok = client.post("/agents/Robo/voice?origin=home&lang=es", content=body, headers={"content-type": "audio/wav", "origin": "http://localhost:8700"})
    assert ok.status_code == 200, ok.text
    audio = ok.json()["audio"]
    assert audio["path"].startswith(str(tmp_path / "audio" / "Robo")) and audio["duration_ms"] == 100 and audio["lang"] == "es"
    side = json.loads(Path(audio["meta"]).read_text())
    assert side["type"] == "las-audio" and side["origin"] == "home" and side["to"] == "Robo"
    [(topic, env)] = [(t, e) for t, e in app_module._published if e.get("kind") == "audio"]
    assert env["source"] == "human" and env["from"] == env["to"] == "Robo" and env["audio"]["path"] == audio["path"]
    assert env["text"].startswith("🎙 Mensaje de audio") and audio["path"] in env["text"], "no transcript: a pointer to the sound"
    assert client.post("/agents/Robo/voice", content=b"x", headers={"content-type": "audio/wav", "origin": "https://evil.example"}).status_code == 403
    assert client.post("/agents/Robo/voice", content=b"x", headers={"content-type": "text/plain"}).status_code == 415
    # the widget's own recordings go through /audio, and only from the audio folder
    assert client.post("/agents/Robo/audio", json={"path": str(tmp_path / "registry.json")}).status_code == 422
    again = client.post("/agents/Robo/audio", json={"path": audio["path"], "origin": "widget", "duration_ms": 100})
    assert again.status_code == 200 and again.json()["injected"]


def test_short_addresses_lead_to_the_society_and_to_an_agent(app_module, client, tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "REGISTRY_FILE", tmp_path / "registry.json")
    (tmp_path / "registry.json").write_text(json.dumps({"dev-LAS": {"path": str(tmp_path)}}))
    root = client.get("/", follow_redirects=False)
    assert root.status_code == 200 and "Local Agent Society" in root.text   # the society itself, at the bare root
    (tmp_path / "communication.html").write_text("<html>dev</html>")
    assert client.get("/dev-las", follow_redirects=False).headers["location"] == "/dev-las/"
    assert client.get("/dev-las/").text == "<html>dev</html>" and client.get("/DEV-LAS/communication.html").status_code == 200
    assert client.get("/dev-las/.las-agent.json").status_code == 404
    assert client.get("/nobody", follow_redirects=False).status_code == 404
    assert client.get("/front").json()["url"].startswith("http://las.localhost")
    assert re.fullmatch(app_module.LOCAL_ORIGIN, "http://las.localhost:8700") and not re.fullmatch(app_module.LOCAL_ORIGIN, "http://evil.com")


def test_page_cards_can_be_pinned_for_every_screen(app_module, client, tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "REGISTRY_FILE", tmp_path / "registry.json")
    (tmp_path / "registry.json").write_text(json.dumps({"dev-LAS": {"path": str(tmp_path)}}))
    assert client.get("/agents/dev-LAS/pins").json() == {"pins": []}
    assert client.post("/agents/dev-LAS/pins", json={"card": "front-door"}).json()["pins"] == ["front-door"]
    assert client.get("/device/agents/dev-LAS/pins").json() == {"pins": ["front-door"]}
    assert client.get("/dev-las/communication-files/pins.json").status_code == 200   # served beside the page
    assert client.post("/agents/dev-LAS/pins", json={"card": "../x"}).status_code == 422
    assert client.post("/agents/dev-LAS/pins", json={"card": "a"}, headers={"Origin": "https://evil.example"}).status_code == 403
    client.post("/agents/dev-LAS/pins", json={"card": "front-door", "pinned": False})
    assert client.get("/agents/dev-LAS/pins").json() == {"pins": []}


def test_speech_taken_by_the_digest_still_counts_for_the_turn_that_queued_it(app_module):
    # uy-mac, 2026-12-16: the digest took the agent's `las speak` before its turn
    # ended, the hook saw no speech and queued a report; that report plus the
    # summary made two clips, so another digest — four times in a row.
    c = TestClient(app_module.app)
    start = int(time.time() * 1000) - 1
    c.post("/queue/speak", json={"text": "uno", "name": "A"})
    c.post("/queue/speak", json={"text": "dos", "name": "A"})
    assert [m["text"] for m in app_module._take_due_backlogs()["A"]] == ["uno", "dos"]
    assert c.get("/queue").json() == []
    assert c.get(f"/queue/pending/A?after={start}").json()["count"] == 1
    assert c.get("/queue/pending/B").json()["count"] == 0
    later = int(time.time() * 1000) + 1000
    assert c.get(f"/queue/pending/A?after={later}").json()["count"] == 0, "the next turn still owes its own report"


def test_clips_are_synthesized_one_at_a_time(app_module, tmp_path, monkeypatch):
    import types
    monkeypatch.setitem(sys.modules, "soundfile", types.SimpleNamespace(write=lambda *a, **k: None))
    for attr in ("KOKORO_MODEL_PATH", "KOKORO_VOICES_PATH"):
        path = tmp_path / attr
        path.write_bytes(b"x")
        monkeypatch.setattr(app_module, attr, path)
    running, peak = [], []

    class FakeKokoro:
        def create(self, *a, **k):
            running.append(1)
            peak.append(len(running))
            time.sleep(0.05)
            running.pop()
            return [], 24000

    monkeypatch.setattr(app_module, "get_kokoro", lambda: FakeKokoro())
    monkeypatch.setattr(app_module, "kokoro_voice_style", lambda k, v: v)
    threads = [threading.Thread(target=lambda: app_module.tts_synthesize(app_module.TTSRequest(text="x"))) for _ in range(3)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert len(peak) == 3 and max(peak) == 1


def test_a_clip_vortexia_could_not_take_stays_first_in_the_queue(app_module, monkeypatch):
    # uy-mac, 2026-12-16: an update stopped vortexia and the drainer threw five waiting clips away
    monkeypatch.setattr(app_module, "SPEAK_RETRY_S", 0)
    monkeypatch.setattr(app_module, "_vortexia_publish", lambda *a, **k: False)
    c = TestClient(app_module.app)
    for text in ("uno", "dos"):
        c.post("/queue/speak", json={"text": text, "name": "A"})
    before = c.get("/queue").json()
    assert app_module._drain_one() is False
    assert app_module._drain_one() is False
    assert c.get("/queue").json() == before, "same clips, same order, same time queued"
    assert app_module._speak_acks == {}


def test_clips_the_digest_could_not_ask_about_go_back_to_the_queue(app_module, tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "_vortexia_publish", lambda *a, **k: False)
    monkeypatch.setattr(app_module, "REGISTRY_FILE", tmp_path / "registry.json")
    c = TestClient(app_module.app)
    for text in ("uno", "dos"):
        c.post("/queue/speak", json={"text": text, "name": "A"})
    before = c.get("/queue").json()
    app_module.save_json(app_module.REGISTRY_FILE, {"A": {"path": "/nowhere"}})
    app_module._digest_backlogs_once()
    assert c.get("/queue").json() == before


def test_a_clip_nobody_picked_up_right_after_an_outage_is_retried(app_module, monkeypatch):
    # ba-mac, 2026-12-16: vortexia came back and the clip went out before any widget had reconnected
    monkeypatch.setattr(app_module, "SPEAK_PICKUP_GRACE_S", 0.01)
    c = TestClient(app_module.app)
    c.post("/queue/speak", json={"text": "uno", "name": "A"})
    app_module._note_vortexia_outage()
    assert app_module._drain_one() is False
    assert [m["text"] for m in c.get("/queue").json()] == ["uno"]
    monkeypatch.setattr(app_module, "SPEAK_RECONNECT_S", 0)
    assert app_module._drain_one() is True
    assert c.get("/queue").json() == [], "long after the outage, no widget means nobody to speak to"


def test_a_clip_waiting_when_the_backend_stops_is_back_in_the_queue_after(app_module):
    """uy-mac, 2026-12-17: a clip taken off the queue and held by an app on the mic vanished on a backend restart."""
    main = app_module
    main.save_json(main.QUEUE_FILE, [{"name": "A", "text": "one"}, {"name": "B", "text": "two"}])
    msg = main._pop_speak_request()
    assert main.load_json(main.SPEAK_INFLIGHT_FILE, None) == msg
    # the process dies here; the next one starts
    main._restore_inflight()
    assert [c["text"] for c in main.load_json(main.QUEUE_FILE, [])] == ["one", "two"]
    assert not main.SPEAK_INFLIGHT_FILE.exists()


def test_a_clip_that_played_is_not_restored(app_module):
    main = app_module
    published = main._published
    main.save_json(main.QUEUE_FILE, [{"name": "A", "text": "hello"}])
    t = threading.Thread(target=main._drain_one)
    t.start()
    for _ in range(100):
        if published:
            break
        time.sleep(0.01)
    sid = published[-1][1]["id"]
    main._ack_speak(sid, "playing", 50)
    main._ack_speak(sid, "done")
    t.join(5)
    assert not main.SPEAK_INFLIGHT_FILE.exists()
    main._restore_inflight()
    assert main.load_json(main.QUEUE_FILE, []) == []


def test_a_fresh_backend_does_not_speak_before_micwatch_has_looked(app_module):
    main = app_module
    published = main._published
    main._micwatch_ready.clear()
    main.save_json(main.QUEUE_FILE, [{"name": "A", "text": "hello"}])
    assert main._drain_one() is False and published == []
    main._micwatch_ready.set()
