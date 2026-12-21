"""
Local Agent Society — Backend
Port: 8700
"""

from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.responses import HTMLResponse, FileResponse, RedirectResponse, Response
from pydantic import BaseModel, Field, field_validator
from typing import Optional
import asyncio
import hashlib
import html
import json
import os
import urllib.parse
import re
import shlex
import subprocess
import tempfile
import threading
import time
import random
import signal
import socket
import uuid
from pathlib import Path
from datetime import datetime

import sys as _sys
_sys.path.insert(0, str(Path(__file__).parent))  # backend/ — for `import vortexia_client` regardless of how main.py itself was imported
import vortexia_client as vx
import neighbors as nb
import micwatch
import speech_digest as digest
from logging_config import logger
from cli.agent_config import (MAIN_SCREEN_KEY, on_main_screen, ARCHIVE_KEY, archive_of, archive_entry_id, archive_move, SECURITY_KEY, SECURITY_MODES, security_mode_of, FRIENDS_KEY, friends_of, with_friend, MAP_KEY, MAP_TYPES, map_element_id, map_elements_of, with_map_element, KIND_COMMAND, KIND_TITLE_REQUEST, TARGET_ALL, TARGET_DEFAULT, BrokenAgentConfig, accepts_only_commands,
                              descriptor_for, merge_config_patch, read_agent_config, sessions_config, title_request_text,
                              write_agent_config)
from cli.path_utils import agent_config_path
from cli import voice_catalog
from cli import audio_store
from cli.terminal import hangup_tty, ring_bell, session_title_text, set_terminal_title, tty_of_pid

app = FastAPI(title="Local Agent Society", version="1.0.0")

# A page served by this backend, under any loopback name (las.localhost: backend/front_door.py).
LOCAL_ORIGIN = r"https?://((?:[a-z0-9-]+\.)*localhost|las\.[a-z0-9-]+|127\.0\.0\.1|\[::1\])(:\d+)?"   # las.<machine>: front_door.py

DATA_DIR = Path(__file__).parent / "data"
DATA_DIR.mkdir(exist_ok=True)

REGISTRY_FILE = DATA_DIR / "registry.json"
QUEUE_FILE    = DATA_DIR / "queue.json"
PORTS_FILE       = DATA_DIR / "ports.json"
ATTRIBUTION_FILE = DATA_DIR / "attribution.json"
MUTED_FILE    = DATA_DIR / "muted.json"
MUTE_ALL_FILE = DATA_DIR / "mute_all.json"  # {"on": true}: every agent on this machine is silent
INACTIVE_FILE      = DATA_DIR / "inactive.json"
SESSIONS_FILE      = DATA_DIR / "sessions.json"
WAKE_ENABLED_FILE  = DATA_DIR / "wake_enabled.json"

# Voices: cli/voice_catalog.py — Kokoro ids, shared with the widget.


# ── helpers ───────────────────────────────────────────────────────────────────

def load_json(path: Path, default):
    if path.exists():
        try:
            return json.loads(path.read_text())
        except Exception:
            return default
    return default


def save_json(path: Path, data):
    """Write JSON atomically (tempfile + os.replace) so readers never see a partial file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(
        dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps(data, indent=2, ensure_ascii=False))
        os.replace(tmp_path, str(path))
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


# Per-file locks: hold across the full read-modify-write so concurrent requests
# (threadpool workers + the background TTS drainer thread) never interleave and
# lose or corrupt writes to these shared JSON files / in-memory structures.
_registry_lock    = threading.Lock()
_queue_lock       = threading.Lock()
_muted_lock       = threading.Lock()
_inactive_lock     = threading.Lock()
_sessions_lock     = threading.Lock()
_wake_enabled_lock = threading.Lock()
_attribution_lock = threading.Lock()
_pending_links_lock = threading.Lock()


# ── vortexia integration ──────────────────────────────────────────────────────
#
# Inter-agent messaging (agent inject) and the TTS speak queue are both
# delivered over vortexia (a sibling MQTT broker — see
# ../vortexia/PROTOCOL.md), not AppleScript/TTY injection or `say`. This
# backend is also the port registry vortexia claims its ports from, so we
# resolve vortexia's current MQTT port by reading our own PORTS_FILE rather
# than making an HTTP round-trip to ourselves.
#
# Every vortexia call below fails soft: if vortexia isn't running, we log a
# warning and keep going — :8700 must stay usable even when vortexia is down.

SPEAK_TOPIC = "las/speak"


def _vortexia_mqtt_port() -> int:
    # Precedence lives in vortexia_client.resolve_mqtt_port (port file written
    # by the live broker first, then our registry's latest claim, then 1883) —
    # shared with `las agent listen` so both sides agree on where the broker is.
    return vx.resolve_mqtt_port(load_json(PORTS_FILE, {}))


def _vortexia_publish(topic: str, envelope: dict, retain: bool = False) -> bool:
    """Fire-and-forget publish of one envelope. Fails soft if vortexia is unreachable.

    Inbox messages are plain QoS 1, NOT retained: the broker owns a persistent
    session per agent (client id las-agent-<name>, see vortexia/PROTOCOL.md
    "Mailboxes") and queues every publish while that agent's consumer isn't
    connected — in order, one entry per message. Retaining was the previous
    mechanism and kept only the latest message per recipient (a second inject
    before the first was read overwrote it). `retain=True` is still accepted
    for callers that knowingly want the legacy single-slot behaviour; nothing
    in this backend uses it for inbox traffic anymore.
    """
    try:
        import paho.mqtt.publish as _mqtt_publish
        _mqtt_publish.single(
            topic,
            payload=json.dumps(envelope),
            qos=1,
            retain=retain,
            hostname="localhost",
            port=_vortexia_mqtt_port(),
        )
        return True
    except Exception as exc:
        logger.warning(f"[vortexia] publish to {topic!r} failed (is vortexia running?): {exc}")
        return False


def _vortexia_set_presence_online(name: str) -> bool:
    """One-shot retained presence publish — the CLI/skill 'register' call can't hold
    a persistent MQTT connection open across a session, so we publish the retained
    'online' payload directly instead of keeping a VortexiaClient connected."""
    try:
        import paho.mqtt.publish as _mqtt_publish
        _mqtt_publish.single(
            vx.presence_topic(name),
            payload="online",
            qos=1,
            retain=True,
            hostname="localhost",
            port=_vortexia_mqtt_port(),
        )
        return True
    except Exception as exc:
        logger.warning(f"[vortexia] presence publish for {name!r} failed (is vortexia running?): {exc}")
        return False


def _vortexia_poll_inbox(name: str, timeout: float = 2.0) -> list[dict]:
    """Drain whatever's waiting in `name`'s mailbox. Fails soft (returns []).

    Connects as the mailbox consumer (las-agent-<name>, persistent session)
    just long enough to receive the queued backlog. Stands down with [] when
    a live `las agent listen` already holds that session — it IS the delivery
    path while it runs, and taking the session over would kick it."""
    try:
        return vx.poll_inbox(name, host="localhost", port=_vortexia_mqtt_port(), timeout=timeout)
    except Exception as exc:
        logger.warning(f"[vortexia] poll_inbox for {name!r} failed (is vortexia running?): {exc}")
        return []


# ── TTS drainer (background thread) ──────────────────────────────────────────
#
# The queue only keeps voices from colliding if draining it is paced by
# actual PLAYBACK, not by publish speed. Playback happens inside each agent's
# own Electron widget (one process per agent — see widget-electron/main.js's
# userData scoping), so nothing in this process can hear a clip end: the
# widget has to say so. Every speak envelope therefore carries an `id`, and
# the widget that picks it up acks it back over POST /queue/ack in phases:
#
#   started — "a widget has this one" (sent on receipt, before synthesis)
#   playing — "may I play it now?" sent after synthesis, right before the
#             audio starts, with the clip's real duration. This is the
#             speaker LOCK: it is granted (`known: true`) only while this id
#             is still the drainer's current turn. A clip whose turn already
#             ended — the drainer gave up on a slow synthesis — is refused
#             and the widget drops it silently instead of talking over
#             whoever holds the turn now.
#   done    — playback finished
#   skipped — muted / no voice / synthesis or playback failed: the speaker is
#             free now, same as done
#
# _drain_one() publishes ONE envelope and then blocks until done/skipped
# before it touches the next queue entry — that is the whole serialization.
# Each phase has its own budget, so one absent or broken widget can't stall
# everyone else's speech: SPEAK_PICKUP_GRACE_S to be claimed at all,
# SPEAK_SYNTH_MAX_S to get from claimed to playing (synthesis), and once
# playing, the clip's own duration plus SPEAK_PLAY_SLACK_S.
#
# History: before the handshake (2026-09-28) the loop published as fast as
# it could and N reports in the same second were N overlapping voices. The
# handshake then released a turn on a text-length estimate that also had to
# cover synthesis (15s + len/12). On 2026-10-14 Kokoro, contended, took
# 27-82s per clip; the drainer released four turns at ~20s each, each
# release started ANOTHER synthesis, they all finished at 14:00:04 and all
# four played at once (session/widget.log). Synthesis now has its own long
# budget and a late clip can never play: it needs the `playing` grant.

SPEAK_PICKUP_GRACE_S    = 2.0    # nobody claimed it → skip, don't stall the queue
SPEAK_SYNTH_MAX_S       = 120.0  # claimed → playing: Kokoro, one clip at a time, is 2–10s; contended far more
SPEAK_MAX_WAIT_S        = 180.0  # absolute ceiling for the playback phase
SPEAK_PLAY_SLACK_S      = 8.0    # playing → done: real duration + this
SPEAK_SECONDS_PER_CHAR  = 1 / 12 # ~12 spoken chars per second, when the widget sends no duration
SPEAK_RETRY_S           = 2.0    # vortexia unreachable → the clip goes back in the queue, try again after this
SPEAK_RECONNECT_S       = 30.0   # after vortexia comes back, a clip nobody picked up is retried: widgets are still reconnecting
SPEAK_GAP_S             = 0.3    # breath between two consecutive clips

_speak_acks_lock = threading.Lock()
_speak_acks: dict[str, dict] = {}   # speak id → {"started", "playing", "done": Event, "granted": bool, "duration_s", "name"}

# The MIC HOLD: while a widget is recording a dictation nothing may speak —
# a voice over the user's mic contaminates the audio, and a long dictation
# may be impossible to repeat. The widget app holds the queue while any of
# its windows records (POST /queue/hold) and renews the hold every few
# seconds; MIC_HOLD_TTL_S without a renewal releases it, so a crashed widget
# can never silence the society for good. While held, the drainer starts no
# new turn and every budget below stops counting: the clip in flight pauses
# in its widget and waits, nothing is dropped.
MIC_HOLD_TTL_S = 30.0
_mic_hold_until = 0.0   # time.monotonic() deadline; 0 = not held
_neighbors = nb.NeighborList(DATA_DIR / "nearby.json", load_json, save_json)
_remote_holds = nb.RemoteHolds(MIC_HOLD_TTL_S)
_remote_speakers = nb.RemoteHolds(nb.SPEAKING_TTL_S)   # neighbors with an agent talking right now
_apps_talking: list[str] = []   # other apps on the mic right now (backend/micwatch.py)
_micwatch_ready = threading.Event()   # set after micwatch's first look (at once where there is no micwatch)


def _mic_held() -> bool:
    """This machine's mic is open — or a neighbor's (see backend/neighbors.py)."""
    return time.monotonic() < _mic_hold_until or _remote_holds.held() or bool(_apps_talking)


def _wait_unless_held(event: threading.Event, timeout: float, step: float = 0.25) -> bool:
    """event.wait(timeout), except the clock stops while the mic holds the queue."""
    remaining = timeout
    while remaining > 0:
        if event.wait(min(step, remaining)):
            return True
        if not (_mic_held() or _remote_speakers.held()):   # a neighbor's voice: our clip waits its turn, not its budget
            remaining -= step
    return event.is_set()


def _speak_timeout_for(text: str, duration_s: float | None = None) -> float:
    """How long a clip that is PLAYING may take before the turn is released."""
    spoken = duration_s if duration_s and duration_s > 0 else len(text) * SPEAK_SECONDS_PER_CHAR
    return min(SPEAK_MAX_WAIT_S, spoken + SPEAK_PLAY_SLACK_S)


# The clip taken off the queue and not yet playing lives here too, not only in memory: a backend restart while it
# waits (an app on the mic, a neighbor's voice) puts it back at the head of the queue (uy-mac, 2026-12-17).
SPEAK_INFLIGHT_FILE = DATA_DIR / "speak-inflight.json"


def _pop_speak_request():
    with _queue_lock:
        queue = load_json(QUEUE_FILE, [])
        msg = queue.pop(0) if queue else None
        if msg is not None:
            save_json(SPEAK_INFLIGHT_FILE, msg)
            save_json(QUEUE_FILE, queue)
    return msg


def _settle_inflight() -> None:
    """The clip in flight is out of the queue's hands: playing, played, skipped, put back or given up."""
    with _queue_lock:
        SPEAK_INFLIGHT_FILE.unlink(missing_ok=True)


def _restore_inflight() -> None:
    """At start: a clip a previous backend took off the queue but never saw playing goes back to its head."""
    with _queue_lock:
        msg = load_json(SPEAK_INFLIGHT_FILE, None)
        if isinstance(msg, dict) and msg.get("text"):
            save_json(QUEUE_FILE, [msg] + load_json(QUEUE_FILE, []))
            logger.info(f"[tts] a clip for {msg.get('name')!r} that was waiting when the backend stopped is back in the queue")
        SPEAK_INFLIGHT_FILE.unlink(missing_ok=True)


_vortexia_back_at: float | None = None   # time.monotonic() of the last sign that vortexia was down


def _note_vortexia_outage() -> None:
    global _vortexia_back_at
    _vortexia_back_at = time.monotonic()


def _widgets_may_be_reconnecting() -> bool:
    return _vortexia_back_at is not None and time.monotonic() - _vortexia_back_at < SPEAK_RECONNECT_S


def _put_back_speech(clips: list[dict]) -> None:
    """Return clips to the head of the queue, in order: vortexia could not take them."""
    with _queue_lock:
        queue = load_json(QUEUE_FILE, [])
        save_json(QUEUE_FILE, clips + queue)
        SPEAK_INFLIGHT_FILE.unlink(missing_ok=True)


def _ack_speak(speak_id: str, phase: str, duration_ms: int | None = None) -> bool:
    """Record a widget's progress on one in-flight speak request. Returns
    False when the id isn't the current turn (already timed out, or it came
    from a previous backend process) — for `playing` that is a refusal: the
    widget must not play it."""
    with _speak_acks_lock:
        pending = _speak_acks.get(speak_id)
        if pending is None:
            return False
        pending["started"].set()
        if phase == "playing":
            pending["granted"] = True
            if duration_ms:
                pending["duration_s"] = duration_ms / 1000
            pending["playing"].set()
        elif phase != "started":   # done | skipped — either way the speaker is free
            pending["playing"].set()
            pending["done"].set()
    return True


def _retire_unless_granted(speak_id: str) -> bool:
    """End this turn — unless the widget was granted `playing` in the same
    instant (the grant and the timeout race under one lock). True = retired."""
    with _speak_acks_lock:
        pending = _speak_acks.get(speak_id)
        if pending is not None and pending["granted"]:
            return False
        _speak_acks.pop(speak_id, None)
    return True


def _drain_one() -> bool:
    """Pop one speak request, publish it, and block until its widget reports
    playback over (or a safety valve fires). Returns False when the queue was
    empty — or the mic holds it — so the caller can sleep instead of spinning."""
    if _mic_held() or _remote_speakers.held() or not _micwatch_ready.is_set():
        return False   # the mic is open, or a neighbor's agent has the floor: one voice at a time
    msg = _pop_speak_request()
    if msg is None:
        return False
    name = msg.get("name", "")
    with _muted_lock:
        muted = load_json(MUTED_FILE, [])
    if name in muted or _all_muted():
        return True
    text  = msg.get("text", "")
    if not text:
        return True

    speak_id = uuid.uuid4().hex
    tag = f"speak {speak_id[:8]} for {name!r}"
    pending = {"started": threading.Event(), "playing": threading.Event(), "done": threading.Event(),
               "granted": False, "duration_s": None, "name": name, "queued_ts": msg.get("ts")}
    with _speak_acks_lock:
        _speak_acks[speak_id] = pending
    t0 = time.time()
    try:
        # Published to vortexia instead of shelling out to `say`: the Electron
        # widget running for `name` picks this up off las/speak, synthesizes
        # (backend /tts/synthesize, Kokoro) and plays it — then acks (above).
        envelope = {
            "id": speak_id,
            "from": "queue",
            "to": name,
            "source": "system",
            "kind": "speak",
            "text": text,
            "ts": int(time.time() * 1000),
            # "mac" plays in this Mac's widget; "<envName>" on that phone only.
            "route": _reply_route(name),
        }
        if not _vortexia_publish(SPEAK_TOPIC, envelope):
            # vortexia is down (an update restarts it): the clip waits. Dropping it
            # emptied a queue of five in a second (uy-mac, 2026-12-16).
            _note_vortexia_outage()
            _put_back_speech([msg])
            time.sleep(SPEAK_RETRY_S)
            return False
        if not _wait_unless_held(pending["started"], SPEAK_PICKUP_GRACE_S) and _retire_unless_granted(speak_id):
            if _widgets_may_be_reconnecting():
                _put_back_speech([msg])
                return False
            logger.warning(f"[tts] no widget picked up {tag} within {SPEAK_PICKUP_GRACE_S}s — moving on")
            return True
        if not _wait_unless_held(pending["playing"], SPEAK_SYNTH_MAX_S) and _retire_unless_granted(speak_id):
            logger.warning(f"[tts] {tag} not ready to play after {SPEAK_SYNTH_MAX_S:.0f}s — "
                           f"turn released; the clip will be refused if it ever arrives")
            return True
        _settle_inflight()   # playing (or refused): from here a restart must not play it twice
        t_play = time.time()
        timeout = _speak_timeout_for(text, pending["duration_s"])
        if not _wait_unless_held(pending["done"], timeout):
            logger.warning(f"[tts] {tag} never reported done {timeout:.0f}s into playback — moving on")
        elif pending["granted"]:
            logger.info(f"[tts] {tag}: ready in {t_play - t0:.1f}s, played {time.time() - t_play:.1f}s")
        time.sleep(SPEAK_GAP_S)
        return True
    finally:
        if SPEAK_INFLIGHT_FILE.exists() and load_json(SPEAK_INFLIGHT_FILE, None) == msg:
            _settle_inflight()
        with _speak_acks_lock:
            _speak_acks.pop(speak_id, None)


# ONE drainer per machine. The thread starts at import, so a second backend
# process (a stray `backend/start.sh` next to launchd's — it has happened,
# see docs/adr/0002) or a multi-worker uvicorn would run a second drainer on
# the same queue file and two voices at once. An exclusive flock decides;
# the loser keeps trying, so it takes over if the winner dies.
TTS_DRAINER_LOCK = DATA_DIR / "tts-drainer.lock"


def _acquire_drainer_lock():
    from cli.oscompat import try_lock_exclusive
    TTS_DRAINER_LOCK.parent.mkdir(parents=True, exist_ok=True)
    handle = open(TTS_DRAINER_LOCK, "a")
    if try_lock_exclusive(handle):
        return handle
    handle.close()
    return None


def tts_drainer():
    lock = _acquire_drainer_lock()
    if lock is None:
        logger.warning(f"[tts] another backend process drains the speech queue ({TTS_DRAINER_LOCK}) — standing by")
        while lock is None:
            time.sleep(5)
            lock = _acquire_drainer_lock()
        logger.info("[tts] took over the speech queue")
    _restore_inflight()
    while True:
        try:
            busy = _drain_one()
        except Exception as exc:
            logger.error(f"[tts] drainer iteration failed: {exc}")
            busy = False
        if not busy:
            time.sleep(0.4)


import updates
if not os.environ.get("LAS_NO_UPDATE_CHECK"):
    updates.start()


# ── models ────────────────────────────────────────────────────────────────────

class AgentRegistration(BaseModel):
    name:          str
    voice:         Optional[str] = None   # legacy macOS name, ignored — the voice is `tts_voice` in .las-agent.json
    path:          str
    backend_url:   Optional[str] = "http://localhost:8700"
    frontend_url:  Optional[str] = None
    pronunciation: Optional[str] = None


class PortRegistration(BaseModel):
    port:         int
    app:          str
    local_agent:  str
    path:         str


class PortClaimRequest(BaseModel):
    port:        Optional[int] = None
    app:         str
    local_agent: str
    path:        str
    start:       int = 9000
    end:         int = 9999


class SpeakRequest(BaseModel):
    text:   str = Field(max_length=10000)
    voice:  Optional[str] = None   # legacy, ignored: the widget speaks with the agent's own Kokoro voice
    name:   str


class SpeakAckRequest(BaseModel):
    """A widget reporting progress on one speak envelope — see _drain_one()."""
    id:     str = Field(min_length=1, max_length=64)
    phase:  str = Field(pattern=r"^(started|playing|done|skipped)$")
    reason: Optional[str] = Field(default=None, max_length=200)
    duration_ms: Optional[int] = Field(default=None, ge=0, le=3_600_000)   # with `playing`: the clip's real length


class QueueHoldRequest(BaseModel):
    holding: bool


class AttributionEntry(BaseModel):
    file:      str
    agent:     str
    name:      str
    timestamp: str
    project:   str


class RenameRequest(BaseModel):
    new_name:      str
    pronunciation: Optional[str] = None


# A message is whatever an agent or a dictation has to say — a long handoff
# or a dictation of many minutes must never bounce. This only guards the
# backend against a runaway payload.
MESSAGE_MAX_CHARS = 1_000_000


def _non_blank(message: str) -> str:
    # A blank message has nothing for the recipient to act on — it used to be
    # delivered as an empty channel event, and the sender never found out its
    # text was lost (e.g. a reply call whose text argument was misnamed).
    if not message.strip():
        raise ValueError("message is empty")
    return message


class InjectRequest(BaseModel):
    message:     str = Field(max_length=MESSAGE_MAX_CHARS)
    _message_not_blank = field_validator("message")(_non_blank)
    source:      str           = "voice"   # "voice" | "agent" | "external" | "raw"
    from_agent:  Optional[str] = None
    # `tty` / `queue` are no longer meaningful — delivery is 100% vortexia now
    # (no TTY concept, no local pending-queue file). Kept out of the model on
    # purpose; any caller still sending them (e.g. an unrebuilt widget) is
    # unaffected since pydantic ignores unknown fields by default.


class AudioRef(BaseModel):
    """An audio message's recording (cli/audio_store.py): kept on disk as recorded, never transcribed by LAS."""
    path:        str = Field(max_length=1024)
    duration_ms: Optional[int] = None
    rate:        Optional[int] = None
    channels:    Optional[int] = None
    lang:        Optional[str] = Field(default=None, max_length=16)
    format:      Optional[str] = Field(default=None, max_length=32)
    meta:        Optional[str] = Field(default=None, max_length=1024)   # the sidecar JSON beside it
    parts:       Optional[list[str]] = None                             # a phone's long take, in order


class SendRequest(BaseModel):
    """Generic point-to-point OR scope-broadcast send — see send_message().
    Exactly one of `to`/`scope` must be set; pydantic doesn't express an
    XOR directly, so send_message() itself enforces it."""
    message:     str = Field(max_length=MESSAGE_MAX_CHARS)
    _message_not_blank = field_validator("message")(_non_blank)
    to:          Optional[str] = None   # exact id, optionally "name@env"
    scope:       Optional[str] = None   # free-text scope/intent for broadcast
    source:      str           = "agent"
    from_agent:  Optional[str] = None
    # Which of the recipient's connected sessions (docs/adr/0004 phase 2):
    # unset = the default one (last used) via the agent inbox; a session id
    # or a runtime name ("claude", "codex", "shell") = that one only;
    # all_sessions = every live session, one publish each (like --children).
    session:      Optional[str] = None
    all_sessions: bool          = False
    # Which medium a human input came through: unset = this Mac (the widget
    # mic, a terminal); "device:<envName>" = a paired phone (its dictation,
    # an audio message). The agent's spoken answers follow it —
    # "answer through the medium you were spoken to" (see _reply_routes).
    via:          Optional[str] = Field(default=None, pattern=r"^[A-Za-z0-9._:@-]{1,96}$")
    # Envelope kind: "message" (prose) or "command" (something a shell runs —
    # ShellSink only ever runs kind=command). Unset: prose, except that a
    # child which accepts nothing but commands (its runtime descriptor) is
    # handed everything as a command.
    kind:         Optional[str] = None
    # Also hand the recipient's DEFAULT session a for-the-record copy
    # (kind "cc") when the message went to another session — e.g. a command
    # sent to the shell that the Claude session should know about. The
    # recipient's own `sessions.cc_default` (its .las-agent.json) turns this
    # on for every send; this flag turns it on for this one.
    cc:           bool          = False
    # A dictation's own sound: where its recording is kept, so the recipient can go back to it.
    audio:        Optional[AudioRef] = None


class SessionRegisterRequest(BaseModel):
    """A bridge announcing one connected runtime session for an agent."""
    sid:     str = Field(min_length=1, max_length=120)
    runtime: str = Field(min_length=1, max_length=40)   # claude | codex | shell | stdout | exec
    pid:     int
    cwd:     str = ""
    detached: Optional[dict] = None   # {command, log} — a session with no terminal (docs/adr/0006)
    title:   str = Field(default="", max_length=144)   # a command session's initial title: its command line


class SessionTitleRequest(BaseModel):
    """What one session is working on — rung 0 of the scope ladder one level down (soft target 34 chars, never truncated)."""
    title: str = Field(max_length=144)


class TerminalRequest(BaseModel):
    model:    str            = "Default"
    model_id: Optional[str] = None        # claude --model flag value
    bare:     bool           = False       # open plain shell, no claude
    resume:   bool           = False       # run `claude --resume`


# ── routes ────────────────────────────────────────────────────────────────────

@app.get("/health")
def health():
    return {"status": "ok", "time": datetime.now().isoformat()}


@app.get("/update/status")
def update_status():
    """Is this checkout behind its upstream? From memory — refreshed in the background (backend/updates.py)."""
    return updates.status()


@app.post("/update/check")
def update_check():
    """Fetch the upstream now instead of waiting for the next background check."""
    return updates.check_now()



def _voice_users() -> dict[str, list[dict]]:
    """Kokoro id → the local agents speaking with it ({agent, how: pinned|hashed, inactive})."""
    registry = load_json(REGISTRY_FILE, {})
    inactive = set(load_json(INACTIVE_FILE, []))
    users: dict[str, list[dict]] = {}
    for name in sorted(registry, key=str.lower):
        voice, how = voice_catalog.voice_of(name, _agent_config(name, registry))
        if voice:
            users.setdefault(voice, []).append({"agent": name, "how": how, "inactive": name in inactive})
    return users


def _voice_row(v: dict, users: dict) -> dict:
    return {"name": v["name"], "lang": v["lang"], "gender": voice_catalog.gender(v["name"]),
            "pin_only": bool(v.get("pinOnly")), "agents": users.get(v["name"], [])}


@app.get("/voices/random")
def random_voice(locale: str = "en-US", gender: Optional[str] = None):
    """A Kokoro voice of `locale`'s language that no local agent speaks with yet (repeats once all are taken)."""
    users = _voice_users()
    lang = locale.split("-")[0].lower()
    pool = [v["name"] for v in voice_catalog.catalog() if v["lang"].lower().startswith(lang)
            and (not gender or voice_catalog.gender(v["name"]) == gender)]
    if not pool:
        raise HTTPException(status_code=404, detail=f"No {gender or ''} voice for {locale}".replace("  ", " "))
    free = [v for v in pool if v not in users]
    return {"voice": random.choice(free or pool)}


@app.get("/voices")
def list_voices():
    """Every Kokoro voice, with the local agents speaking with each."""
    users = _voice_users()
    return {"voices": [_voice_row(v, users) for v in voice_catalog.catalog()]}


@app.get("/voices/{name}")
def get_voice(name: str):
    voice = voice_catalog.find(name)
    if not voice:
        raise HTTPException(status_code=404, detail="Voice not found")
    return _voice_row(voice, _voice_users())


# ── local text-to-speech (Kokoro-82M via kokoro-onnx) ───────────────────────
#
# widget-electron used to run Kokoro in-process (kokoro-js, in Electron's
# main/Node process). That broke when packaged: electron-builder's own
# native-module rebuild step re-flattens node_modules, collapsing the
# onnxruntime-common version Kokoro needs back down to the older one Whisper
# (@xenova/transformers) pins, which crashes Kokoro's tokenizer at runtime.
# Moving synthesis here sidesteps that packaging conflict entirely — one
# Python process, one onnxruntime — and as a bonus, kokoro-onnx's espeak-ng
# phonemizer is a real native binary (via espeakng-loader), not the WASM
# build kokoro-js uses, which is what made Spanish voices (ef_/em_) crash in
# Node but work fine here.
#
# Model files are NOT bundled in the repo (~340MB) — download once with:
#   curl -L -o backend/data/kokoro/kokoro-v1.0.onnx \
#     https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
#   curl -L -o backend/data/kokoro/voices-v1.0.bin \
#     https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
KOKORO_DIR = DATA_DIR / "kokoro"
KOKORO_MODEL_PATH = KOKORO_DIR / "kokoro-v1.0.onnx"
KOKORO_VOICES_PATH = KOKORO_DIR / "voices-v1.0.bin"

_kokoro = None
_kokoro_lock = threading.Lock()
# A voice must not take the Mac over. onnxruntime's default is one thread per
# performance core, each spinning while it waits: 284% CPU for a 10 s clip on an
# M1 Pro (3.8 s to make). Two threads that sleep instead: 132%, 5.8 s — still
# faster than it plays (measured 2026-12-16, reported by System@uy-mac). One clip
# at a time, so previews and several widgets can't add up to more than that.
KOKORO_THREADS = 2
_synthesis_lock = threading.Lock()


def get_kokoro():
    """Lazily create (and memoize) the Kokoro instance — first call pays
    model-load time, every call after is just inference."""
    global _kokoro
    if _kokoro is None:
        with _kokoro_lock:
            if _kokoro is None:
                from kokoro_onnx import Kokoro
                logger.info(f"tts: loading kokoro model from {KOKORO_MODEL_PATH}")
                import onnxruntime
                options = onnxruntime.SessionOptions()
                options.intra_op_num_threads = KOKORO_THREADS
                options.add_session_config_entry("session.intra_op.allow_spinning", "0")
                session = onnxruntime.InferenceSession(str(KOKORO_MODEL_PATH), options, providers=["CPUExecutionProvider"])
                _kokoro = Kokoro.from_session(session, str(KOKORO_VOICES_PATH))
                logger.info("tts: kokoro model loaded")
    return _kokoro


def kokoro_voice_style(kokoro, voice: str):
    """A plain id ("ef_dora") passes through; "ef_dora+em_alex" is the
    equal-weight average of those voices' style vectors — a new, stable voice.
    Kokoro ships only three Spanish voices, so blends are how a society of
    dozens of Spanish-speaking agents gets more than three distinct voices."""
    if "+" not in voice:
        return voice
    parts = [p.strip() for p in voice.split("+") if p.strip()]
    styles = [kokoro.get_voice_style(p) for p in parts]
    return sum(styles) / len(styles)


class TTSRequest(BaseModel):
    text: str
    voice: str = "af_heart"
    lang: str = "en-us"
    speed: float = 1.0


@app.post("/tts/synthesize")
def tts_synthesize(req: TTSRequest):
    if not KOKORO_MODEL_PATH.exists() or not KOKORO_VOICES_PATH.exists():
        raise HTTPException(
            status_code=503,
            detail=f"Kokoro model files not found under {KOKORO_DIR} — see the download instructions in main.py",
        )
    try:
        kokoro = get_kokoro()
        # Kokoro asserts 0.5 <= speed <= 2.0; a bad value speaks at normal rate.
        speed = req.speed if 0.5 <= req.speed <= 2.0 else 1.0
        style = kokoro_voice_style(kokoro, req.voice)
        with _synthesis_lock:
            samples, sample_rate = kokoro.create(req.text, voice=style, speed=speed, lang=req.lang)
    except Exception as e:
        logger.error(f"tts: synthesis failed (voice={req.voice!r} lang={req.lang!r}): {e}")
        raise HTTPException(status_code=500, detail=str(e))
    import io
    import soundfile as sf
    from fastapi.responses import Response as FastResponse
    buf = io.BytesIO()
    sf.write(buf, samples, sample_rate, format="WAV")
    return FastResponse(content=buf.getvalue(), media_type="audio/wav")


# ── agents ────────────────────────────────────────────────────────────────────

@app.get("/agents")
def list_agents():
    with _registry_lock:
        registry = load_json(REGISTRY_FILE, {})
    with _inactive_lock:
        inactive = load_json(INACTIVE_FILE, [])
    with _wake_enabled_lock:
        wake_enabled = load_json(WAKE_ENABLED_FILE, [])
    return {
        name: {**info, "inactive": name in inactive, "wake_enabled": name in wake_enabled}
        for name, info in registry.items()
    }


@app.post("/agents")
def register_agent(agent: AgentRegistration):
    with _registry_lock:
        registry = load_json(REGISTRY_FILE, {})
        data = agent.model_dump()
        data.pop("voice", None)   # legacy macOS name — the voice lives in .las-agent.json (tts_voice)
        data["backend_url"] = "http://localhost:8700"
        data["frontend_url"] = f"http://localhost:8700/widget/{agent.name}"
        registry[agent.name] = {**data, "registered_at": datetime.now().isoformat()}
        save_json(REGISTRY_FILE, registry)
    return {"ok": True, "name": agent.name}


@app.delete("/agents/{name}")
def unregister_agent(name: str):
    with _registry_lock:
        registry = load_json(REGISTRY_FILE, {})
        if name not in registry:
            raise HTTPException(status_code=404, detail="Agent not found")
        del registry[name]
        save_json(REGISTRY_FILE, registry)
    # Off the society's archive too: a deleted agent is not "put away".
    with _archived_agents_lock:
        rows = load_json(ARCHIVED_AGENTS_FILE, [])
        kept = [a for a in rows if not (isinstance(a, dict) and a.get("name") == name)]
        if len(kept) != len(rows):
            save_json(ARCHIVED_AGENTS_FILE, kept)
    return {"ok": True}


# ── connected sessions (docs/adr/0004, phase 2) ──────────────────────────────
#
# One agent, several runtimes at once: a Claude session, a Codex session, a
# plain shell — each registered here by its bridge (bridge/) with a session
# id, runtime, pid and cwd. The DEFAULT session is the last one used
# (highest lastActiveAt); it is the one that holds the agent-level mailbox,
# so a plain `send --to Name` reaches it. The backend publishes the default's
# id, retained, on las/agent/<name>/default-session every time it changes:
# that is how a bridge learns whether to hold or release the agent mailbox
# without any bridge talking to another. Sessions whose process is gone are
# pruned on every read — a crashed bridge can't hold the default forever.

def _pid_alive(pid) -> bool:
    from cli.oscompat import pid_alive
    return pid_alive(pid)


MAILBOX_DROP_TOPIC = "vortexia/control/mailbox/drop"


def _drop_session_mailbox(name: str, sid: str, *, force: bool) -> bool:
    """Ask the broker to drop a gone session's persistent mailbox (vortexia/PROTOCOL.md "Dropping a mailbox").

    Without this, every closed terminal left its queue behind until the
    30-day TTL. Fire-and-forget: the answer comes on .../drop/result and
    nothing here depends on it. `force` only when the session itself said it
    is leaving (its bridge may still be connected for a moment); a pruned
    dead process never forces — if something reconnected, the broker keeps it.
    """
    client_id = vx.session_mailbox_client_id(name, sid)
    return _vortexia_publish(MAILBOX_DROP_TOPIC, {"clientId": client_id, "id": f"drop-{client_id}-{int(time.time() * 1000)}", "force": force})


def _load_sessions(name: str) -> dict:
    """{sid: session}, pruned of dead processes (caller holds _sessions_lock)."""
    all_sessions = load_json(SESSIONS_FILE, {})
    sessions = all_sessions.get(name, {})
    live = {sid: s for sid, s in sessions.items() if _pid_alive(s.get("pid"))}
    if live != sessions:
        all_sessions[name] = live
        save_json(SESSIONS_FILE, all_sessions)
        for sid in set(sessions) - set(live):
            _drop_session_mailbox(name, sid, force=False)
    return live


def _save_sessions(name: str, sessions: dict) -> None:
    all_sessions = load_json(SESSIONS_FILE, {})
    if sessions:
        all_sessions[name] = sessions
    else:
        all_sessions.pop(name, None)
    save_json(SESSIONS_FILE, all_sessions)


def _default_sid(sessions: dict) -> str | None:
    if not sessions:
        return None
    return max(sessions.values(), key=lambda s: (s.get("lastActiveAt", 0), s.get("startedAt", 0)))["sid"]


def _publish_default_session(name: str, sessions: dict) -> bool:
    sid = _default_sid(sessions)
    payload = {"sid": sid, "runtime": sessions[sid]["runtime"] if sid else None, "ts": int(time.time() * 1000)}
    return _vortexia_publish(vx.default_session_topic(name), payload, retain=True)


def _resolve_session(sessions: dict, selector: str) -> dict | None:
    """`selector` is a session id, or a runtime name (the most recently used session of that runtime)."""
    if selector in sessions:
        return sessions[selector]
    of_runtime = [s for s in sessions.values() if s.get("runtime") == selector]
    return max(of_runtime, key=lambda s: s.get("lastActiveAt", 0)) if of_runtime else None


# ── the agent's own file: .las-agent.json (cli/agent_config.py) ─────────────
#
# The backend never owns this file — the agent's folder does — but it is the
# one process that knows every agent's path, so the widget and `las agent
# target` read and patch it through here instead of each finding the file.

def _agent_config_file(name: str, registry: dict | None = None) -> Path | None:
    registry = load_json(REGISTRY_FILE, {}) if registry is None else registry
    path = registry.get(name, {}).get("path")
    return agent_config_path(path) if path else None


def _agent_config(name: str, registry: dict | None = None) -> dict:
    file = _agent_config_file(name, registry)
    return read_agent_config(file) if file else {}


def _config_view(name: str) -> dict:
    file = _agent_config_file(name)
    config = read_agent_config(file) if file else {}
    return {"agent": name, "file": str(file) if file else None, "config": config, "sessions": sessions_config(config),
            "security_mode": security_mode_of(config), "main_screen": on_main_screen(config)}


@app.get("/agents/{name}/config")
def get_agent_config(name: str):
    """`name`'s .las-agent.json as written, plus its effective `sessions` section (defaults filled in)."""
    if name not in load_json(REGISTRY_FILE, {}):
        raise HTTPException(status_code=404, detail="Agent not found")
    return _config_view(name)


@app.patch("/agents/{name}/config")
def patch_agent_config(name: str, patch: dict):
    """Merge `patch` into `name`'s .las-agent.json (top-level keys replaced, `sessions` merged one level deep)."""
    file = _agent_config_file(name)
    if file is None:
        raise HTTPException(status_code=404, detail="Agent not found, or it has no .las-agent.json")
    if "name" in patch:
        raise HTTPException(status_code=422, detail="rename with `las agent rename`, not a config patch")
    if "color" in patch and not _is_hex_color(patch["color"]):
        raise HTTPException(status_code=422, detail="color must be #rrggbb")
    if REPLY_OUTPUT_KEY in patch and not (isinstance(patch[REPLY_OUTPUT_KEY], str) and _REPLY_OUTPUT_RE.match(patch[REPLY_OUTPUT_KEY])):
        raise HTTPException(status_code=422, detail=f"{REPLY_OUTPUT_KEY} must be auto, mac or a phone's envName")
    if MAIN_SCREEN_KEY in patch and not isinstance(patch[MAIN_SCREEN_KEY], bool):
        raise HTTPException(status_code=422, detail=f"{MAIN_SCREEN_KEY} must be true or false")
    if "tts_speed" in patch and not (isinstance(patch["tts_speed"], (int, float)) and not isinstance(patch["tts_speed"], bool) and 0.5 <= patch["tts_speed"] <= 2.0):
        raise HTTPException(status_code=422, detail="tts_speed must be a number from 0.5 to 2.0 (1 = normal)")
    if SECURITY_KEY in patch and patch[SECURITY_KEY] not in SECURITY_MODES:
        raise HTTPException(status_code=422, detail=f"{SECURITY_KEY} must be one of: {', '.join(SECURITY_MODES)}")
    if "response_length_hint" in patch and not (isinstance(patch["response_length_hint"], int) and not isinstance(patch["response_length_hint"], bool) and 20 <= patch["response_length_hint"] <= 4000):
        raise HTTPException(status_code=422, detail="response_length_hint must be a whole number of characters, 20 to 4000")
    sessions = patch.get("sessions")
    if sessions is not None and (not isinstance(sessions, dict) or ("target" in sessions and not (isinstance(sessions["target"], str) and sessions["target"]))):
        raise HTTPException(status_code=422, detail="sessions.target must be a non-empty string: default, all, a runtime or a session id")
    if isinstance(sessions, dict) and "mic_to" in sessions and not isinstance(sessions["mic_to"], str):
        raise HTTPException(status_code=422, detail="sessions.mic_to must be a string: \"\" (this agent) or a friend's name")
    with _sessions_lock:
        try:
            current = read_agent_config(file, strict=True)
        except BrokenAgentConfig as exc:
            # Never replace a hand-edited file with the patch alone.
            raise HTTPException(status_code=409, detail=f"{exc} — fix it by hand, then retry")
        merged = merge_config_patch(current, patch)
        write_agent_config(file, merged)
    if "color" in patch and merged.get("color") != current.get("color"):
        _repaint(file.parent, merged)
    return _config_view(name)


_looks_turn = 0   # bumped when an agent's color changes: the LAS page (/live, no page) repaints its cards


def _repaint(folder: Path, config: dict) -> None:
    """A new color reaches everything that shows the agent at once: its page's file gets the new head (an open tab
    or widget repaints by itself, cli/page_template.html live) and the LAS page is told."""
    global _looks_turn
    _looks_turn += 1
    from cli.commands.page import PAGE, _sync
    if (folder / PAGE).is_file():
        try:
            _sync(folder, config)
        except Exception as exc:   # a page with its markers lost: the color still is in .las-agent.json
            logger.warning(f"[page] {config.get('name')}: not repainted ({exc})")


# ── las-friends: linked agents, declared in each agent's own file ───────────

def _friends_view(name: str) -> dict:
    """`name`'s friends, each with what a list/panel needs: registered?, widget open?, how many sessions, mutual?"""
    registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    with _inactive_lock:
        inactive = load_json(INACTIVE_FILE, [])
    rows = []
    with _sessions_lock:
        for friend in friends_of(_agent_config(name, registry)):
            env = _remote_env(friend)
            if env:
                # Another machine (Name@env): reached over vortex-relay like any
                # `send --to Name@env`. Its sessions, widget and friends live
                # over there — unknown here, so None, never a guess. Its color
                # comes from vortex-relay's directory, which carries each
                # agent's .las-agent.json `color` (None until it does).
                rows.append({"name": friend, "registered": True, "remote": env,
                             "inactive": False, "sessions": None, "mutual": None,
                             "color": _remote_color(friend.partition("@")[0], env)})
                continue
            known = friend in registry
            config = _agent_config(friend, registry) if known else {}
            rows.append({
                "name": friend,
                "registered": known,
                "inactive": friend in inactive,
                "sessions": len(_load_sessions(friend)) if known else 0,
                "mutual": known and name in friends_of(config),
                "color": config.get("color") if _is_hex_color(config.get("color")) else None,
            })
    # The other kind of friendship: containment, read from the folders (cli/hierarchy.py), never declared —
    # `container` is the agent whose folder holds this one, `contained` the agents directly inside it.
    from cli.hierarchy import parent_of, children_of
    return {"agent": name, "friends": [{**r, "kind": "peer"} for r in rows],
            "container": parent_of(name, registry), "contained": children_of(name, registry)}


_HEX_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")


def _is_hex_color(value) -> bool:
    return isinstance(value, str) and bool(_HEX_COLOR.match(value))


# vortex-relay's merged, all-environments directory, as vortexia publishes it
# retained on the local broker — the only place this Mac learns anything
# about an agent on another machine. One long-lived subscriber keeps the
# latest copy in memory, so the friends panel never waits on the broker:
# answering is a dictionary read.
RELAY_DIRECTORY_TOPIC = "vortex-relay/directory"
_relay_directory_cache: dict = {"entries": []}
_relay_directory_watcher: dict = {"client": None}
_relay_directory_lock = threading.Lock()


def _on_relay_directory(payload: bytes) -> None:
    try:
        data = json.loads(payload.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return
    entries = data.get("entries") if isinstance(data, dict) else None
    if isinstance(entries, list):
        _relay_directory_cache["entries"] = entries


def _watch_relay_directory() -> None:
    """Start (once) the background subscriber that keeps `_relay_directory_cache` current."""
    with _relay_directory_lock:
        if _relay_directory_watcher["client"] is not None:
            return
        try:
            import paho.mqtt.client as mqtt
            client = mqtt.Client(client_id=f"las-directory-{uuid.uuid4().hex[:8]}", clean_session=True, protocol=mqtt.MQTTv311)
            # Subscribed again on every (re)connect: the retained copy comes with it.
            client.on_connect = lambda c, *_a: c.subscribe(RELAY_DIRECTORY_TOPIC, qos=1)
            client.on_message = lambda _c, _u, msg: _on_relay_directory(msg.payload)
            client.reconnect_delay_set(min_delay=1, max_delay=30)
            client.connect_async("localhost", _vortexia_mqtt_port(), keepalive=30)
            client.loop_start()
            _relay_directory_watcher["client"] = client
        except Exception as exc:
            logger.warning(f"[relay-directory] could not watch {RELAY_DIRECTORY_TOPIC}: {exc}")


def _relay_directory() -> list:
    _watch_relay_directory()
    return _relay_directory_cache["entries"]


# Watching from startup: the first panel opened already has the directory.
threading.Thread(target=_watch_relay_directory, daemon=True).start()


def _remote_color(agent: str, env: str) -> str | None:
    """`agent@env`'s widget color as vortex-relay's directory carries it, or None."""
    for entry in _relay_directory():
        if isinstance(entry, dict) and entry.get("agentName") == agent and entry.get("envName") == env:
            color = entry.get("color")
            return color if _is_hex_color(color) else None
    return None


# ── Chat history (backend/chat_history.py) ───────────────────────────────
# A passive observer of every inbox and of las/speak — QoS 0, clean session,
# never a mailbox client id, so it consumes nothing — keeps what each widget
# shows in its three bubble kinds, for the phone app's agent card.
import chat_history as _chat_history

CHAT_HISTORY_DIR = DATA_DIR / "chat-history"
_chat = _chat_history.ChatHistory(CHAT_HISTORY_DIR)
_chat_watcher: dict = {"client": None}
_chat_watcher_lock = threading.Lock()
_CHAT_TOPICS = [("las/agent/+/inbox", 0), ("las/agent/+/sessions/+/inbox", 0), (SPEAK_TOPIC, 0)]


# "Answer through the medium you were spoken to": per agent, where its last
# HUMAN input came from — "mac" (widget mic, terminal) or a phone's envName.
# Its speech goes there and only there (the speak envelope's `route`).
REPLY_ROUTES_FILE = DATA_DIR / "reply-routes.json"
_reply_routes_lock = threading.Lock()


def _route_of_input(envelope: dict) -> str | None:
    """The medium a message came through, or None if it is not a human input."""
    if not isinstance(envelope, dict) or envelope.get("source") != "human":
        return None
    via = envelope.get("via")
    if isinstance(via, str) and via.startswith("device:") and via[7:]:
        return via[7:]
    if via == "device" and isinstance(envelope.get("from"), str):
        return envelope["from"]   # typed on the phone: from = its envName
    return "mac"


def _note_reply_route(envelope: dict) -> None:
    route = _route_of_input(envelope)
    to = envelope.get("to") if isinstance(envelope, dict) else None
    if not route or not isinstance(to, str) or envelope.get("kind") in ("cc", "probe", "title-request"):
        return
    with _reply_routes_lock:
        routes = load_json(REPLY_ROUTES_FILE, {})
        if routes.get(to) != route:
            routes[to] = route
            save_json(REPLY_ROUTES_FILE, routes)


class TerminalInput(BaseModel):
    runtime: Optional[str] = None


@app.post("/agents/{name}/terminal-input")
def note_terminal_input(name: str, body: TerminalInput | None = None):
    """The human typed (or dictated with the runtime's own voice input) into
    this agent's terminal — a human input on the Mac, invisible to vortexia.
    Auto routing learns it like a widget-mic dictation: the voice comes out
    on the Mac again (cli/turn_hook.py, Claude's UserPromptSubmit hook)."""
    if name not in load_json(REGISTRY_FILE, {}):
        raise HTTPException(status_code=404, detail="Agent not found")
    _note_reply_route({"source": "human", "to": name, "kind": "message"})
    return {"agent": name, "learned": _learned_route(name)}


def _learned_route(name: str) -> str:
    with _reply_routes_lock:
        return load_json(REPLY_ROUTES_FILE, {}).get(name, "mac")


# `reply_output` in .las-agent.json pins where the agent's voice comes out:
# "auto" (default: the medium of the last human input, above), "mac", or a
# phone's envName. A pinned value wins over what was learned.
REPLY_OUTPUT_KEY = "reply_output"
_REPLY_OUTPUT_RE = re.compile(r"^[A-Za-z0-9._@:-]{1,64}$")


def _reply_output_of(config: dict) -> str:
    v = config.get(REPLY_OUTPUT_KEY) if isinstance(config, dict) else None
    return v if isinstance(v, str) and _REPLY_OUTPUT_RE.match(v) else "auto"


def _reply_route(name: str) -> str:
    try:
        mode = _reply_output_of(_agent_config(name))
    except Exception:
        mode = "auto"
    return _learned_route(name) if mode == "auto" else mode


def _known_phones() -> list[str]:
    """Phones that ever spoke to an agent here (their envNames) — the choices besides the Mac."""
    with _reply_routes_lock:
        routes = load_json(REPLY_ROUTES_FILE, {})
    return sorted({r for r in routes.values() if isinstance(r, str) and r and r != "mac"})


def _voice_output_view(name: str, config: dict) -> dict:
    mode = _reply_output_of(config)
    return {"mode": mode, "effective": _learned_route(name) if mode == "auto" else mode}


@app.get("/agents/{name}/reply-output")
@app.get("/device/agents/{name}/reply-output")
def get_reply_output(name: str):
    """Where `name`'s voice comes out: the setting (`mode`), what auto learned, the effective route, and the choices."""
    if name not in load_json(REGISTRY_FILE, {}):
        raise HTTPException(status_code=404, detail="Agent not found")
    mode = _reply_output_of(_agent_config(name))
    phones = _known_phones()
    if mode not in ("auto", "mac") and mode not in phones:
        phones.append(mode)
    return {"agent": name, "mode": mode, "learned": _learned_route(name), "effective": _reply_route(name), "phones": phones}


def _on_chat_message(topic: str, payload: bytes) -> None:
    try:
        envelope = json.loads(payload.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return
    try:
        _note_reply_route(envelope)
    except Exception as exc:
        logger.warning(f"[reply-route] {topic}: {exc}")
    parts = topic.split("/")
    session = parts[4] if len(parts) == 6 and parts[3] == "sessions" else None
    if isinstance(envelope, dict) and "[las-card] " in str(envelope.get("text") or ""):
        threading.Thread(target=_receive_card, args=(envelope,), daemon=True).start()
    try:
        _chat.record(envelope, session)
    except Exception as exc:  # a bad envelope must never stop the observer
        logger.warning(f"[chat-history] {topic}: {exc}")


_cards_seen: dict[str, float] = {}
_cards_lock = threading.Lock()
# One card at a time: each install reads the page and writes it back, so two at once (five cards arriving together
# when a relay reconnects, DataLake@joel-win 2026-12-21) lost one of them.
_cards_install_lock = threading.Lock()


def _receive_card(envelope: dict) -> None:
    """A card sent with `las page send` reached an agent of this machine: put it in its page (cli/commands/page.py
    install_card). Seen once per message, though it passes by the agent's inbox and a session's."""
    from cli.commands import page as _page
    payload = _page.parse_card_message(envelope.get("text"))
    to = envelope.get("to")
    if not payload or not isinstance(to, str) or "@" in to:
        return
    key = str(envelope.get("id") or "") + payload["id"] + str(payload.get("at"))
    with _cards_lock:
        if key in _cards_seen:
            return
        _cards_seen[key] = time.time()
        for k in [k for k, t in _cards_seen.items() if time.time() - t > 3600]:
            _cards_seen.pop(k, None)
    entry = load_json(REGISTRY_FILE, {}).get(to) or {}
    if not entry.get("path") or not Path(entry["path"]).is_dir():
        return
    sender_env = str(payload.get("sender") or "").partition("@")[2]
    label = next((f.get("label") for f in _machine_control.machines() if f.get("envName") == sender_env and f.get("label")), "")
    try:
        with _cards_install_lock:
            used, what = _page.install_card(Path(entry["path"]), payload, to, _me().get("name") or "local", label)
        logger.info(f"[cards] {to}: «{payload['id']}» from {payload.get('sender')} — {what} ({used})")
    except Exception as exc:
        logger.warning(f"[cards] {to}: could not install «{payload.get('id')}» from {payload.get('sender')}: {exc}")


def _watch_chat() -> None:
    """Start (once) the passive subscriber that feeds `_chat`."""
    with _chat_watcher_lock:
        if _chat_watcher["client"] is not None:
            return
        try:
            import paho.mqtt.client as mqtt
            client = mqtt.Client(client_id=f"las-chat-observer-{uuid.uuid4().hex[:8]}", clean_session=True, protocol=mqtt.MQTTv311)
            client.on_connect = lambda c, *_a: c.subscribe(_CHAT_TOPICS)
            client.on_message = lambda _c, _u, msg: _on_chat_message(msg.topic, msg.payload)
            client.reconnect_delay_set(min_delay=1, max_delay=30)
            client.connect_async("localhost", _vortexia_mqtt_port(), keepalive=30)
            client.loop_start()
            _chat_watcher["client"] = client
        except Exception as exc:
            logger.warning(f"[chat-history] could not watch the inboxes: {exc}")


threading.Thread(target=_watch_chat, daemon=True).start()

import widget_watchdog as _widget_watchdog
_widget_watchdog.start()  # reopen the widget app if it crashes


@app.get("/agents/{name}/chat")
@app.get("/device/agents/{name}/chat")
def agent_chat(name: str, after: Optional[int] = None, limit: int = 100):
    """`name`'s conversation, chronological: mic dictations (source human,
    from == to == name), its own speech (from "queue", kind "speak"), what
    other agents sent it and what it sent them. `after` (a ts) returns only
    newer messages — poll with the last ts seen. The last `limit` (max 500)."""
    if name not in load_json(REGISTRY_FILE, {}):
        raise HTTPException(404, f"no agent named {name}")
    return {"agent": name, "messages": _chat.query(name, after=after, limit=max(0, min(limit, _chat_history.MAX_PER_AGENT)))}


@app.get("/conversation")
@app.get("/device/conversation")
def conversation(agents: str = "", after: Optional[int] = None, limit: int = 200):
    """Many agents' conversations as one, in time: every message of each agent in `agents` (comma-separated; empty:
    every agent of this computer), each once, oldest first, the last `limit`. Each carries `agent`: whose log it came
    from (a speak's speaker, a mic dictation's listener). The conversation view of a page (cli/panel.js) polls it."""
    registry = load_json(REGISTRY_FILE, {})
    names = [n for n in (a.strip() for a in agents.split(",")) if n in registry] if agents.strip() else list(registry)
    seen, out = set(), []
    for name in names:
        for e in _chat.query(name, after=after, limit=_chat_history.MAX_PER_AGENT):
            key = e.get("id") or f"{e.get('from')}:{e.get('ts')}:{e.get('text', '')[:40]}"
            if key in seen:
                continue
            seen.add(key)
            out.append({**e, "agent": name})
    out.sort(key=lambda e: e.get("ts") or 0)
    return {"agents": names, "messages": out[-max(1, min(limit, 1000)):]}


# ── Speech clips for the phone (backend/speech_store.py) ─────────────────
import speech_store as _speech_store

_speech = _speech_store.SpeechStore(DATA_DIR / "speech")


def _known_agent(name: str) -> None:
    if name not in load_json(REGISTRY_FILE, {}):
        raise HTTPException(404, f"no agent named {name}")


@app.put("/agents/{name}/speech/{clip_id}")
async def put_speech(name: str, clip_id: str, request: Request):
    """The widget hands over a speak it just synthesized (AAC m4a body;
    X-Speech-Ts, X-Speech-Text (URI-encoded), X-Speech-Duration-Ms headers).
    Not under /device/: the phone only reads."""
    from urllib.parse import unquote
    _known_agent(name)
    audio = await request.body()
    try:
        meta = _speech.put(
            name, clip_id, audio,
            ts=int(request.headers.get("x-speech-ts") or time.time() * 1000),
            text=unquote(request.headers.get("x-speech-text") or ""),
            duration_ms=int(request.headers["x-speech-duration-ms"]) if request.headers.get("x-speech-duration-ms", "").isdigit() else None,
            route=request.headers.get("x-speech-route") or "mac",
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    return {"ok": True, "parts": meta["parts"]}


@app.get("/speech")
@app.get("/device/speech")
def list_all_speech(after: Optional[int] = None):
    """Every agent's recent speech clips, chronological, each with its
    `agent` — one poll for a phone that plays them all (parts still come
    from /device/agents/{agent}/speech/{id}?part=N)."""
    return {"items": _speech.list_all(load_json(REGISTRY_FILE, {}).keys(), after=after)}


@app.get("/agents/{name}/speech")
@app.get("/device/agents/{name}/speech")
def list_speech(name: str, after: Optional[int] = None):
    """`name`'s recent speech clips (last 20, last hour), chronological;
    `after` (a ts) returns only newer ones. Fetch each with /speech/{id}?part=N."""
    _known_agent(name)
    return {"agent": name, "items": _speech.list(name, after=after)}


@app.get("/agents/{name}/speech/{clip_id}")
@app.get("/device/agents/{name}/speech/{clip_id}")
def get_speech_part(name: str, clip_id: str, part: int = 0):
    """One part of a clip: {id, part, parts, b64} — at most 40000 raw bytes,
    so it fits vortexia's NIP-44 envelope. Concatenate the decoded parts."""
    _known_agent(name)
    res = _speech.part(name, clip_id, part)
    if res is None:
        raise HTTPException(404, "no such clip or part")
    return res


@app.get("/agents/{name}/friends")
def list_friends(name: str):
    """The agents `name` is linked to (`friends` in its .las-agent.json), in the order they were added."""
    return _friends_view(name)


def _remote_env(friend: str) -> str | None:
    """The environment of a cross-machine friend (`Name@env`), or None for a local one."""
    return friend.partition("@")[2] or None


def _check_remote_friend(friend: str) -> str:
    """Validate a `Name@env` friend; returns it, or the bare name when env is this machine."""
    agent, _, env = friend.partition("@")
    if not agent or not env or "@" in env or "/" in friend:
        raise HTTPException(status_code=422, detail=f"{friend!r}: a friend on another machine is Name@env (e.g. coach@uy-mac)")
    own_env = os.environ.get("VORTEXIA_ENV_NAME")
    if not own_env:
        raise HTTPException(status_code=400, detail="a friend on another machine needs vortex-relay configured here (VORTEXIA_ENV_NAME)")
    if env == own_env:
        return agent
    known_envs = [e.strip() for e in os.environ.get("VORTEXIA_RELAY_ENV_NAMES", "").split(",") if e.strip()]
    trusted = [f.get("envName") for f in _machine_control.machines()]
    if known_envs and env not in known_envs and env not in trusted:
        raise HTTPException(status_code=404, detail=f"no environment named {env!r} in vortex-relay (VORTEXIA_RELAY_ENV_NAMES: {', '.join(known_envs)})")
    return friend


def _link_friend(name: str, friend: str, linked: bool, trusted: bool = False) -> dict:
    """`trusted`: a `Name@env` this computer just paired with (it may still be on its way): no env check."""
    registry = load_json(REGISTRY_FILE, {})
    if linked and "@" in friend and not trusted:
        friend = _check_remote_friend(friend)
    file = _agent_config_file(name, registry)
    if file is None:
        raise HTTPException(status_code=404, detail="Agent not found, or it has no .las-agent.json")
    if friend == name:
        raise HTTPException(status_code=422, detail="an agent can't be its own friend")
    if linked and "@" not in friend and friend not in registry:
        raise HTTPException(status_code=404, detail=f"no agent named {friend!r} is registered")
    with _sessions_lock:
        try:
            current = read_agent_config(file, strict=True)
        except BrokenAgentConfig as exc:
            raise HTTPException(status_code=409, detail=f"{exc} — fix it by hand, then retry")
        write_agent_config(file, merge_config_patch(current, {FRIENDS_KEY: with_friend(current, friend, linked=linked)}))
    return _friends_view(name)


@app.put("/agents/{name}/friends/{friend}")
def add_friend(name: str, friend: str):
    """Link `friend` to `name` (one direction; it is mutual when `friend` links back). Idempotent."""
    return _link_friend(name, friend, True)


@app.delete("/agents/{name}/friends/{friend}")
def remove_friend(name: str, friend: str):
    """Unlink `friend` from `name` — only `name`'s side. Idempotent."""
    return _link_friend(name, friend, False)


class MoveFriendRequest(BaseModel):
    to: str


@app.post("/agents/{name}/friends/{friend}/move")
def move_friend(name: str, friend: str, body: MoveFriendRequest):
    """Hand a connection to another agent of this computer (ADR 0012): it came in through `name`, `to` is the one
    who should have it. A friend on another computer keeps talking: this side's rule for that computer follows."""
    to = body.to.strip()
    registry = load_json(REGISTRY_FILE, {})
    if to not in registry:
        raise HTTPException(404, f"no agent named {to!r} is registered")
    if to == name:
        return _friends_view(name)
    remote, _, env = friend.partition("@")
    _link_friend(to, friend, True, trusted=bool(env))
    _link_friend(name, friend, False)
    if env and any(f.get("envName") == env for f in _machine_control.machines()):
        rules = _rules_for(env)
        if not _machines.allows(rules, to, remote):
            moved = [{"local": to if r["local"].casefold() == name.casefold() and r["remote"] != _machines.ANY and r["remote"].casefold() == remote.casefold() else r["local"], "remote": r["remote"]} for r in rules]
            if not _machines.allows(moved, to, remote):
                moved.append({"local": to, "remote": remote})
            rules = _machines.clean_rules(moved)
            _machine_rules.set_rules(env, rules)
            _machine_control.push_rules(env)
    return {"from": _friends_view(name), "to": _friends_view(to)}


# ── the map: elements an agent added by hand (docs/adr/0007) ────────────────

class MapElementRequest(BaseModel):
    type: str
    path: str | None = None
    url: str | None = None
    label: str | None = None


def _git(folder: Path, *args: str) -> str | None:
    try:
        out = subprocess.run(["git", "-C", str(folder), *args], capture_output=True, text=True, timeout=3)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return out.stdout.strip() if out.returncode == 0 else None


_GITHUB_REMOTE = re.compile(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?/?$")


def _map_row(element: dict, base: Path | None) -> dict:
    """One element as the map draws it: what was declared, plus what can be read about it now."""
    row = {"id": map_element_id(element), **element}
    if element["type"] == "repo":
        folder = Path(element["path"]).expanduser()
        if not folder.is_absolute() and base is not None:
            folder = base / folder
        row["abs_path"] = str(folder)
        row["exists"] = (folder / ".git").exists()
        remote = _git(folder, "config", "--get", "remote.origin.url") if row["exists"] else None
        match = _GITHUB_REMOTE.search(remote or "")
        # symbolic-ref also names the branch of a repo with no commit yet; a detached HEAD gives its short hash.
        row["branch"] = (_git(folder, "symbolic-ref", "--short", "-q", "HEAD") or _git(folder, "rev-parse", "--short", "HEAD")) if row["exists"] else None
        row["remote"] = remote
        row["github"] = match.group(1) if match else None
        row.setdefault("label", folder.name)
    else:
        row.setdefault("label", re.sub(r"^https?://(www\.)?", "", element["url"]).rstrip("/"))
    return row


def _map_view(name: str) -> dict:
    registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    file = _agent_config_file(name, registry)
    base = Path(registry[name]["path"]) if registry[name].get("path") else None
    elements = map_elements_of(read_agent_config(file) if file else {})
    return {"agent": name, "elements": [_map_row(e, base) for e in elements]}


@app.get("/agents/{name}/map")
def list_map(name: str):
    """The elements added to `name`'s map (`map` in its .las-agent.json), in the order added, with live repo info."""
    return _map_view(name)


def _edit_map(name: str, element: dict, added: bool) -> dict:
    registry = load_json(REGISTRY_FILE, {})
    file = _agent_config_file(name, registry)
    if file is None:
        raise HTTPException(status_code=404, detail="Agent not found, or it has no .las-agent.json")
    with _sessions_lock:
        try:
            current = read_agent_config(file, strict=True)
        except BrokenAgentConfig as exc:
            raise HTTPException(status_code=409, detail=f"{exc} — fix it by hand, then retry")
        write_agent_config(file, merge_config_patch(current, {MAP_KEY: with_map_element(current, element, added=added)}))
    return _map_view(name)


@app.post("/agents/{name}/map")
def add_map_element(name: str, req: MapElementRequest):
    """Add an element to `name`'s map (or update its label). A repo must be a git folder; a url must be http(s). Idempotent."""
    registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    if req.type not in MAP_TYPES:
        raise HTTPException(status_code=422, detail=f"unknown element type {req.type!r} — one of: {', '.join(MAP_TYPES)}")
    if req.type == "repo":
        if not req.path:
            raise HTTPException(status_code=422, detail="a repo needs a path")
        folder = Path(req.path).expanduser().resolve()
        if not (folder / ".git").exists():
            raise HTTPException(status_code=422, detail=f"{folder} is not a git repository")
        base = Path(registry[name].get("path") or "/").resolve()
        # Inside the agent's folder → kept relative, so moving the folder keeps the map.
        stored = str(folder.relative_to(base)) if folder.is_relative_to(base) else str(folder)
        element = {"type": "repo", "path": stored}
    else:
        if not req.url or not re.match(r"^https?://\S+$", req.url):
            raise HTTPException(status_code=422, detail="a url must start with http:// or https://")
        element = {"type": "url", "url": req.url}
    if req.label and req.label.strip():
        element["label"] = req.label.strip()
    return _edit_map(name, element, True)


@app.delete("/agents/{name}/map")
def remove_map_element(name: str, id: str):
    """Remove the element with this id (`repo:<path>` / `url:<url>`, as GET lists it) from `name`'s map. Idempotent."""
    kind, _, target = id.partition(":")
    if kind not in MAP_TYPES or not target:
        raise HTTPException(status_code=422, detail=f"{id!r} is not a map element id (repo:<path> or url:<url>)")
    key = "path" if kind == "repo" else "url"
    return _edit_map(name, {"type": kind, key: target}, False)


# ── archive (cli/agent_config.py ARCHIVE_KEY) ────────────────────────────
# Map elements and friends put away — off the map, still at hand. The panel
# and the phone list it; restoring puts it back; the archive's ✕ forgets it.

def _archive_row(entry: dict, base: Path | None, registry: dict) -> dict:
    row = {"id": archive_entry_id(entry), "type": entry["type"], "archivedAt": entry.get("archivedAt")}
    if entry["type"] == "friend":
        cfg = _agent_config(entry["name"], registry) if entry["name"] in registry else {}
        row.update(label=entry.get("label") or entry["name"], name=entry["name"],
                   color=(cfg or {}).get("color"), registered=entry["name"] in registry)
    else:
        row.update({k: v for k, v in _map_row(entry, base).items() if k not in ("id",)})
        row["id"] = archive_entry_id(entry)
    return row


def _archive_view(name: str) -> dict:
    registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    file = _agent_config_file(name, registry)
    base = Path(registry[name]["path"]) if registry[name].get("path") else None
    entries = archive_of(read_agent_config(file) if file else {})
    return {"agent": name, "archive": [_archive_row(e, base, registry) for e in entries]}


@app.get("/agents/{name}/archive")
@app.get("/device/agents/{name}/archive")
def list_archive(name: str):
    """What `name` put away: archived map elements and friends, in the order archived."""
    return _archive_view(name)


class ArchiveRequest(BaseModel):
    id: str = Field(min_length=3, max_length=1024)


def _edit_archive(name: str, entry_id: str, archived: bool) -> dict:
    registry = load_json(REGISTRY_FILE, {})
    file = _agent_config_file(name, registry)
    if file is None:
        raise HTTPException(status_code=404, detail="Agent not found, or it has no .las-agent.json")
    with _sessions_lock:
        try:
            current = read_agent_config(file, strict=True)
        except BrokenAgentConfig as exc:
            raise HTTPException(status_code=409, detail=f"{exc} — fix it by hand, then retry")
        patch = archive_move(current, entry_id, archived=archived, now_ms=int(time.time() * 1000))
        if patch is None:
            where = "on the map or among the friends" if archived else "in the archive"
            raise HTTPException(status_code=404, detail=f"{entry_id!r} is not {where} of {name}")
        write_agent_config(file, merge_config_patch(current, patch))
    return _archive_view(name)


@app.post("/agents/{name}/archive")
def archive_entry(name: str, req: ArchiveRequest):
    """Put a map element (`repo:<path>`, `url:<url>`) or a friend (`friend:<name>`) in the archive."""
    return _edit_archive(name, req.id, True)


@app.post("/agents/{name}/archive/restore")
def restore_archive_entry(name: str, req: ArchiveRequest):
    """Take it out of the archive, back onto the map / among the friends."""
    return _edit_archive(name, req.id, False)


@app.delete("/agents/{name}/archive")
def forget_archive_entry(name: str, id: str):
    """Forget an archived entry for good. A friend is only unlinked — the agent
    itself, its folder and its repo are never touched."""
    registry = load_json(REGISTRY_FILE, {})
    file = _agent_config_file(name, registry)
    if file is None:
        raise HTTPException(status_code=404, detail="Agent not found, or it has no .las-agent.json")
    with _sessions_lock:
        try:
            current = read_agent_config(file, strict=True)
        except BrokenAgentConfig as exc:
            raise HTTPException(status_code=409, detail=f"{exc} — fix it by hand, then retry")
        archive = archive_of(current)
        if not any(archive_entry_id(e) == id for e in archive):
            raise HTTPException(status_code=404, detail=f"{id!r} is not in the archive of {name}")
        write_agent_config(file, merge_config_patch(current, {ARCHIVE_KEY: [e for e in archive if archive_entry_id(e) != id]}))
    return _archive_view(name)


def _session_summaries(name: str, sessions: dict, policy: dict | None = None) -> list:
    """One compact row per session — enough for another agent to pick where to send."""
    policy = policy or sessions_config(_agent_config(name))
    default = _default_sid(sessions)
    ordered = sorted(sessions.values(), key=lambda s: s.get("lastActiveAt", 0), reverse=True)
    return [{"sid": s["sid"], "runtime": s.get("runtime", "?"), "title": s.get("title", ""),
             "intelligent": descriptor_for(policy, s.get("runtime", "")).get("intelligent", True),
             "default": s["sid"] == default, "lastActiveAt": s.get("lastActiveAt", 0)} for s in ordered]


@app.get("/sessions")
def society_sessions():
    """Every agent's connected sessions in one call — the society map an agent keeps in mind before sending."""
    registry = load_json(REGISTRY_FILE, {})
    out = {}
    with _sessions_lock:
        for name in sorted(load_json(SESSIONS_FILE, {})):
            if name not in registry:
                continue
            sessions = _load_sessions(name)
            if sessions:
                policy = sessions_config(_agent_config(name, registry))
                out[name] = {"target": policy["target"], "sessions": _session_summaries(name, sessions, policy)}
    return {"agents": out, "ts": int(time.time() * 1000)}


def _sessions_view(name: str, sessions: dict) -> dict:
    """The sessions (children) of `name`, each carrying its runtime's descriptor, plus where the agent wants a plain send to land."""
    default = _default_sid(sessions)
    policy = sessions_config(_agent_config(name))
    ordered = sorted(sessions.values(), key=lambda s: s.get("lastActiveAt", 0), reverse=True)
    rows = [{**s, **descriptor_for(policy, s.get("runtime", "")), "default": s["sid"] == default} for s in ordered]
    return {"agent": name, "default": default, "target": policy["target"], "cc_default": policy["cc_default"],
            "mic_to": policy.get("mic_to", ""), "sessions": rows}


@app.get("/agents/{name}/sessions")
def list_sessions(name: str):
    """Connected runtime sessions of `name`, most recently used first; `default` names the one a plain send reaches."""
    with _sessions_lock:
        return _sessions_view(name, _load_sessions(name))


@app.post("/agents/{name}/sessions")
def register_session(name: str, body: SessionRegisterRequest):
    """A bridge connected: it becomes the default (a session you just opened is the one you're using)."""
    registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    now = int(time.time() * 1000)
    with _sessions_lock:
        sessions = _load_sessions(name)
        # A bridge that re-registers the same sid (backend restart) keeps the title it was given.
        title = sessions.get(body.sid, {}).get("title", "") or " ".join(body.title.split())
        sessions[body.sid] = {"sid": body.sid, "agent": name, "runtime": body.runtime, "pid": body.pid, "cwd": body.cwd, "title": title, "startedAt": now, "lastActiveAt": now}
        if body.detached:
            # Opening a background process is not "using" it: the mic and a plain
            # send stay with whatever session was the default (docs/adr/0006).
            if any(s for k, s in sessions.items() if k != body.sid):
                sessions[body.sid]["lastActiveAt"] = 0
            sessions[body.sid]["detached"] = {"command": str(body.detached.get("command", "")), "log": str(body.detached.get("log", ""))}
        _save_sessions(name, sessions)
        published = _publish_default_session(name, sessions)
        view = _sessions_view(name, sessions)
    return {"ok": True, "published": published, **view}


@app.post("/agents/{name}/sessions/{sid}/touch")
def touch_session(name: str, sid: str):
    """Activity on a session (a delivery, a reply) — it becomes the default."""
    with _sessions_lock:
        sessions = _load_sessions(name)
        if sid not in sessions:
            raise HTTPException(status_code=404, detail="Session not found")
        was_default = _default_sid(sessions)
        sessions[sid]["lastActiveAt"] = int(time.time() * 1000)
        _save_sessions(name, sessions)
        published = _publish_default_session(name, sessions) if was_default != sid else True
        view = _sessions_view(name, sessions)
    return {"ok": True, "published": published, **view}


@app.put("/agents/{name}/sessions/{sid}/title")
def set_session_title(name: str, sid: str, body: SessionTitleRequest):
    """Name what one session is working on (`las agent title`). Not activity: the default session does not change."""
    with _sessions_lock:
        sessions = _load_sessions(name)
        if sid not in sessions:
            raise HTTPException(status_code=404, detail=f"{name} has no connected session {sid!r}")
        sessions[sid]["title"] = " ".join(body.title.split())
        _save_sessions(name, sessions)
        view = _sessions_view(name, sessions)
    return {"ok": True, **view}


@app.post("/agents/{name}/sessions/titles/request")
def request_session_titles(name: str):
    """Ask every connected intelligent session of `name` to title itself (the widget's refresh button).

    One `title-request` envelope per session, straight into its own mailbox —
    never the agent mailbox, so each session knows the request is about IT
    (the text carries its sid). A shell cannot describe itself: skipped. The
    answers arrive asynchronously, as `las agent title` calls.
    """
    if name not in load_json(REGISTRY_FILE, {}):
        raise HTTPException(status_code=404, detail="Agent not found")
    policy = sessions_config(_agent_config(name))
    with _sessions_lock:
        sessions = _load_sessions(name)
    asked, skipped = [], []
    ts = int(time.time() * 1000)
    for s in sessions.values():
        if not descriptor_for(policy, s.get("runtime", "")).get("intelligent", True):
            skipped.append(s["sid"])
            continue
        envelope = {"from": name, "to": name, "source": "system", "kind": KIND_TITLE_REQUEST, "session": s["sid"],
                    "text": title_request_text(name, s["sid"]), "ts": ts}
        if _vortexia_publish(vx.session_inbox_topic(name, s["sid"]), envelope, retain=False):
            asked.append(s["sid"])
    return {"ok": True, "asked": asked, "skipped": skipped}


@app.delete("/agents/{name}/sessions/{sid}")
def unregister_session(name: str, sid: str):
    """A bridge is leaving; the next most recently used session (if any) becomes the default."""
    with _sessions_lock:
        sessions = _load_sessions(name)
        removed = sessions.pop(sid, None) is not None
        _save_sessions(name, sessions)
        if removed:
            _drop_session_mailbox(name, sid, force=True)
        published = _publish_default_session(name, sessions)
        view = _sessions_view(name, sessions)
    return {"ok": True, "removed": removed, "published": published, **view}


# ── finding and closing a session's terminal (the widget's children list) ────
#
# A session's pid is its bridge's, which shares the session's controlling
# tty. The beacon gives that terminal a unique title for a few seconds — the
# widget then asks the terminal app to focus whichever terminal carries it
# (Ghostty exposes titles, not ttys) — plus a bell; the session's own title
# comes back afterwards. Close hangs the tty up, like closing the window.

SESSION_BEACON_SECONDS = 6


def _session_tty(name: str, sid: str) -> tuple[dict, str]:
    with _sessions_lock:
        session = _load_sessions(name).get(sid)
    if not session:
        raise HTTPException(status_code=404, detail=f"{name} has no connected session {sid!r}")
    tty = tty_of_pid(session.get("pid"))
    if not tty:
        raise HTTPException(status_code=409, detail=f"session {sid!r} has no terminal")
    return session, tty


@app.post("/agents/{name}/sessions/{sid}/beacon")
def session_beacon(name: str, sid: str):
    """Make one session's terminal findable: a unique title and a bell, then its own title again."""
    session, tty = _session_tty(name, sid)
    runtime = session.get("runtime")
    beacon = f"◉ {name} · {runtime} — here ◉ {uuid.uuid4().hex[:6]}"
    if not set_terminal_title(beacon, tty=tty):
        raise HTTPException(status_code=409, detail=f"cannot write to {tty}")
    ring_bell(tty)
    restore = session_title_text(name, session.get("title", ""), runtime)
    timer = threading.Timer(SESSION_BEACON_SECONDS, set_terminal_title, args=(restore,), kwargs={"tty": tty})
    timer.daemon = True
    timer.start()
    return {"ok": True, "tty": tty, "beacon": beacon}


@app.post("/agents/{name}/sessions/{sid}/close")
def close_session(name: str, sid: str):
    """Close one session's terminal (SIGHUP its tty) and drop it the way a leaving bridge would.

    A detached session (docs/adr/0006) has no terminal: its bridge gets SIGTERM
    and stops the command itself (stdin closed, SIGTERM, kill after 5 s)."""
    with _sessions_lock:
        session = _load_sessions(name).get(sid)
    if session and session.get("detached"):
        try:
            from cli.oscompat import terminate
            terminate(session["pid"])
        except (OSError, TypeError, ValueError):
            pass   # already gone — dropping the record is all that is left
        return {**unregister_session(name, sid), "detached": True}
    _, tty = _session_tty(name, sid)
    if not hangup_tty(tty):
        raise HTTPException(status_code=409, detail=f"could not hang up {tty}")
    return {**unregister_session(name, sid), "tty": tty}


VOICE_RUNTIMES = {"claude": ["claude", "--headless"], "claudeRelay": ["claudeRelay", "--headless"], "codex": ["codex", "--headless"]}


class VoiceSessionRequest(BaseModel):
    runtime: str = "claude"
    resume: Optional[str] = None   # a conversation id, or "--last" (this folder's latest)


from cli.oscompat import login_shell_argv


def _login_shell() -> str:
    """The user's login shell: launchd's PATH has no claude/codex/node, a login shell has the terminal's."""
    if os.environ.get("SHELL"):
        return os.environ["SHELL"]
    try:
        import pwd
        return pwd.getpwuid(os.getuid()).pw_shell or "/bin/sh"
    except (ImportError, KeyError):
        return "/bin/sh"


@app.post("/agents/{name}/sessions/voice")
def start_voice_session(name: str, body: VoiceSessionRequest):
    """Open a voice session of `name` — Claude or Codex with no terminal (docs/adr/0008):
    `las <runtime> --headless` in the agent's folder. The widget's 👥 drawer, the phone
    and other agents use this; it returns the agent's sessions once the new one is in."""
    if body.runtime not in VOICE_RUNTIMES:
        raise HTTPException(status_code=422, detail=f"runtime must be one of {', '.join(VOICE_RUNTIMES)}")
    entry = load_json(REGISTRY_FILE, {}).get(name)
    if not entry or not entry.get("path") or not Path(entry["path"]).is_dir():
        raise HTTPException(status_code=404, detail="Agent not found")
    resume = []
    if body.resume:
        if not re.fullmatch(r"--last|[A-Za-z0-9][A-Za-z0-9._-]{0,127}", body.resume):
            raise HTTPException(status_code=422, detail="resume must be a conversation id or --last")
        resume = ["resume", body.resume] if body.runtime == "codex" else ["--resume", body.resume]
    line = " ".join(["las", *VOICE_RUNTIMES[body.runtime], "--no-widget", *resume])
    try:
        argv = login_shell_argv(line) if _sys.platform == "win32" else [_login_shell(), "-lc", line]
        out = subprocess.run(argv, cwd=entry["path"], capture_output=True, text=True,
                             timeout=30, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired) as err:
        raise HTTPException(status_code=500, detail=f"{line}: {err}")
    if out.returncode != 0:
        raise HTTPException(status_code=500, detail=(out.stderr or out.stdout).strip()[-400:] or f"{line} exited {out.returncode}")
    with _sessions_lock:
        view = _sessions_view(name, _load_sessions(name))
    return {"ok": True, "runtime": body.runtime, "output": out.stdout.strip(), **view}


def _society_node(name: str, registry: dict, inactive: list, sessions_by_agent: dict) -> dict:
    """One agent as a tile of the society panel: identity, scope, its
    terminals and map elements. Children are attached by society_tree."""
    config = _agent_config(name, registry)
    sessions = sessions_by_agent.get(name) or {}
    elements = []
    for el in map_elements_of(config):
        if el["type"] == "url":
            elements.append({"type": "url", "url": el["url"], "label": el.get("label") or el["url"]})
        else:
            elements.append({"type": "repo", "label": el.get("label") or Path(el["path"]).name})
    return {
        "name": name,
        "color": config.get("color"),
        "locale": config.get("locale"),
        "tts_voice": config.get("tts_voice"),
        "short_description": config.get("short_description"),
        "long_description": config.get("long_description"),
        "inactive": name in inactive,
        # false: not on the phone's main screen — only inside its context (as a friend).
        "main_screen": on_main_screen(config),
        # Where its voice comes out (reply_output): read along with the tree,
        # so the phone needs no extra request per agent.
        "voice_output": _voice_output_view(name, config),
        "sessions": _session_summaries(name, sessions, sessions_config(config)) if sessions else [],
        "friends": friends_of(config),
        "map": elements,
        # Put away (off the map, still at hand): a list for the phone's Archive.
        "archive": [{"id": archive_entry_id(e), "type": e["type"],
                     "label": e.get("label") or e.get("name") or e.get("url") or Path(e.get("path", "")).name,
                     "archivedAt": e.get("archivedAt")} for e in archive_of(config)],
        "children": [],
    }


def _society_tree_body() -> dict:
    from cli.hierarchy import parent_of
    with _registry_lock:
        registry = load_json(REGISTRY_FILE, {})
    with _inactive_lock:
        inactive = load_json(INACTIVE_FILE, [])
    with _sessions_lock:
        sessions_by_agent = {name: _load_sessions(name) for name in load_json(SESSIONS_FILE, {}) if name in registry}
    with _archived_agents_lock:
        archived = {a["name"]: a for a in load_json(ARCHIVED_AGENTS_FILE, []) if isinstance(a, dict) and a.get("name") in registry}
    live = [n for n in registry if n not in archived]
    nodes = {name: _society_node(name, registry, inactive, sessions_by_agent) for name in live}
    roots = []
    for name in sorted(live, key=str.lower):
        # An archived parent steps aside: its subordinates hang from the
        # nearest ancestor that is not archived.
        parent = parent_of(name, registry)
        while parent in archived:
            parent = parent_of(parent, registry)
        (nodes[parent]["children"] if parent in nodes else roots).append(nodes[name])
    shelf = []
    for name in sorted(archived, key=str.lower):
        cfg = _agent_config(name, registry) or {}
        shelf.append({"name": name, "color": cfg.get("color"), "short_description": cfg.get("short_description"),
                      "archivedAt": archived[name].get("archivedAt"), "path": registry[name].get("path")})
    return {"env": os.environ.get("VORTEXIA_ENV_NAME") or None, "agents": roots, "archived": shelf}


# ── archived agents ─────────────────────────────────────────────────────────
# A whole agent put away: off the society tree (and the phone's panel), into
# tree.archived; its widget is marked inactive (the bulk open skips it).
# Nothing of the agent or its folder is touched; restoring puts it back.
ARCHIVED_AGENTS_FILE = DATA_DIR / "archived-agents.json"
_archived_agents_lock = threading.Lock()


@app.post("/agents/{name}/archived")
def archive_agent(name: str):
    if name not in load_json(REGISTRY_FILE, {}):
        raise HTTPException(404, f"no agent named {name}")
    with _archived_agents_lock:
        rows = [a for a in load_json(ARCHIVED_AGENTS_FILE, []) if isinstance(a, dict) and a.get("name") != name]
        rows.append({"name": name, "archivedAt": int(time.time() * 1000)})
        save_json(ARCHIVED_AGENTS_FILE, rows)
    set_inactive(name)
    return {"ok": True, "archived": True, "name": name}


@app.delete("/agents/{name}/archived")
def unarchive_agent(name: str):
    with _archived_agents_lock:
        rows = load_json(ARCHIVED_AGENTS_FILE, [])
        kept = [a for a in rows if not (isinstance(a, dict) and a.get("name") == name)]
        if len(kept) == len(rows):
            raise HTTPException(404, f"{name} is not archived")
        save_json(ARCHIVED_AGENTS_FILE, kept)
    return {"ok": True, "archived": False, "name": name}


@app.get("/agents/archived")
def list_archived_agents():
    with _archived_agents_lock:
        return {"archived": load_json(ARCHIVED_AGENTS_FILE, [])}


@app.get("/society/tree")
@app.get("/device/society/tree")
def society_tree(request: Request):
    """The whole society as one nested tree — every agent of this machine,
    each with its subordinates under it (folder-derived, cli/hierarchy.py),
    its sessions, scope and map: the same shape at every level, so a panel
    can open any agent and show its own panel inside. The first consumer is
    the phone app through vortexia's gateway, which proxies /device/* to
    loopback (vortexia docs/adr/0001 §8); a Mac-wide view can use it too.
    Kept small and cacheable: an ETag, and 304 on If-None-Match."""
    from fastapi.responses import Response as FastResponse
    body = json.dumps(_society_tree_body(), ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    etag = '"' + hashlib.sha256(body.encode()).hexdigest()[:20] + '"'
    if request.headers.get("if-none-match") == etag:
        return FastResponse(status_code=304, headers={"ETag": etag})
    return FastResponse(content=body, media_type="application/json", headers={"ETag": etag, "Cache-Control": "no-cache"})


# ── The society view (cli/society_template.html) ─────────────────────────────
# Every agent of this Mac as a card in its own color, topics (#tags in session
# titles) cabled to the agents working on them, and a zoom into one agent's
# page. One HTML, one JSON: the page polls /society/state (ETag, 304 when
# nothing changed), so nothing re-flows unless something did. The /device/
# twins reach the phone app through vortexia's gateway.
SOCIETY_TEMPLATE = Path(__file__).resolve().parents[1] / "cli" / "society_template.html"
SOCIETY_DEFAULT_COLOR = "#3d5a80"


def _speaking_now() -> list[str]:
    """Agents whose clip is playing right now (granted the floor, not done yet)."""
    with _speak_acks_lock:
        return sorted({p["name"] for p in _speak_acks.values()
                       if p.get("granted") and p["playing"].is_set() and not p["done"].is_set()})


def _society_state_body() -> dict:
    from cli.commands.page import on_color
    from cli.hierarchy import parent_of
    from cli.society import las_locale, topics_of
    with _registry_lock:
        registry = load_json(REGISTRY_FILE, {})
    with _inactive_lock:
        inactive = load_json(INACTIVE_FILE, [])
    with _sessions_lock:
        sessions_by_agent = {name: _load_sessions(name) for name in load_json(SESSIONS_FILE, {}) if name in registry}
    with _archived_agents_lock:
        archived = {a["name"] for a in load_json(ARCHIVED_AGENTS_FILE, []) if isinstance(a, dict) and a.get("name") in registry}
    speaking = set(_speaking_now())
    ui_lang = las_locale([_agent_config(n, registry).get("locale") for n in registry])[:2].lower()
    live = sorted((n for n in registry if n not in archived), key=str.lower)
    agents, titles = [], {}
    for name in live:
        config = _agent_config(name, registry)
        color = config.get("color") if _is_hex_color(config.get("color")) else SOCIETY_DEFAULT_COLOR
        sessions = sessions_by_agent.get(name) or {}
        rows = _session_summaries(name, sessions, sessions_config(config)) if sessions else []
        parent = parent_of(name, registry)
        while parent in archived:   # an archived parent steps aside, as in /society/tree
            parent = parent_of(parent, registry)
        folder = registry[name].get("path")
        titles[name] = [r["title"] for r in rows if r.get("title")]
        agents.append({
            "name": name,
            "color": color.lower(),
            "on_color": on_color(color),
            "locale": config.get("locale") or "en-US",
            # In both languages when the agent wrote both: short_description_es / short_description_en win for LAS's language.
            "short_description": config.get(f"short_description_{ui_lang}") or config.get("short_description") or "",
            "parent": parent,
            "friends": friends_of(config),
            "inactive": name in inactive,
            "sessions": [{"sid": r["sid"], "runtime": r["runtime"], "title": r["title"], "default": r["default"]} for r in rows],
            "last_active": max((r["lastActiveAt"] for r in rows), default=0) or None,
            "has_page": bool(folder) and (Path(folder) / "communication.html").is_file(),
            "speaking": name in speaking,
        })
    from cli.society import read_settings
    # The LAS page's one mic, on the general view: `mic_agent` in ~/.las/settings.json, else System (this Mac's own agent).
    mic_agent = read_settings().get("mic_agent") or "System"
    from cli.society import las_pins, top_agents
    pins = [p for p in las_pins() if p["agent"] in registry and p["agent"] not in archived]
    # Connected computers (ADR 0012): every agent elsewhere that one of ours is linked with, as an agent more (with
    # who holds it), and every trusted computer with what it is: a total link (everyone with everyone) or chosen ones.
    remote: dict[str, dict] = {}
    for a in agents:
        for f in a["friends"]:
            agent, _, env = f.partition("@")
            if not env:
                continue
            r = remote.setdefault(f, {"name": f, "agent": agent, "env": env, "by": []})
            r["by"].append(a["name"])
    for r in remote.values():
        color = _remote_color(r["agent"], r["env"]) or SOCIETY_DEFAULT_COLOR
        r.update(color=color.lower(), on_color=on_color(color))
    try:
        machines = [{"name": f.get("envName"), "total": _rules_for(f.get("envName")) == _machines.EVERYONE,
                     "agents": len(_remote_agents(f.get("envName"))), "last_seen": (f.get("lastSeen") or {}).get("at")}
                    for f in _machine_control.machines() if f.get("envName")]
    except Exception:
        machines = []
    return {"env": os.environ.get("VORTEXIA_ENV_NAME") or None,
            "remote": sorted(remote.values(), key=lambda r: (r["env"], r["agent"].casefold())),
            "machines": sorted(machines, key=lambda m: m["name"]),
            "mic_agent": mic_agent,
            "pins": pins,
            "top": [n for n in top_agents() if n in registry and n not in archived],
            "locale": las_locale([a["locale"] for a in agents]),
            "agents": agents, "topics": topics_of(titles)}


@app.get("/society/state")
@app.get("/device/society/state")
def society_state(request: Request):
    """Everything the society view draws, in one call: per agent its color (and
    the black/white that reads on it), description, folder parent, friends,
    sessions, whether it has a page and is speaking; plus the topics. ETag'd."""
    from fastapi.responses import Response as FastResponse
    body = json.dumps(_society_state_body(), ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    etag = '"' + hashlib.sha256(body.encode()).hexdigest()[:20] + '"'
    if request.headers.get("if-none-match") == etag:
        return FastResponse(status_code=304, headers={"ETag": etag})
    return FastResponse(content=body, media_type="application/json", headers={"ETag": etag, "Cache-Control": "no-cache"})


@app.get("/society")
@app.get("/society/")
def society_old_address():
    """The society moved to the bare root (https://las.<machine>/): old links land there."""
    return RedirectResponse("/", status_code=307)


@app.get("/device/society")
def society_page_root(request: Request):
    return RedirectResponse(str(request.url.path) + "/", status_code=307)


@app.get("/device/society/", response_class=HTMLResponse)
def society_page():
    """The general LAS page. Its language: `las lang`, else the one most agents' voices speak."""
    from cli.society import las_locale
    registry = load_json(REGISTRY_FILE, {})
    lang = las_locale([_agent_config(n, registry).get("locale") for n in registry])
    from cli.surface import with_surface
    page = with_surface(SOCIETY_TEMPLATE.read_text(encoding="utf-8")).replace("{{lang}}", lang)
    return HTMLResponse(page, headers={"Cache-Control": "no-store"})


# ── LAS's own language (`las lang`): one setting for every label LAS draws ───
class LangRequest(BaseModel):
    lang: str


def _lang_body() -> dict:
    from cli import society
    registry = load_json(REGISTRY_FILE, {})
    return {"lang": society.lang_choice(), "locale": society.lang_setting(),
            "effective": society.las_locale([_agent_config(n, registry).get("locale") for n in registry])}


@app.get("/settings/lang")
@app.get("/device/settings/lang")
def lang_get():
    """LAS's language: lang (es | en | auto), the stored locale, and what the general page speaks now."""
    return _lang_body()


@app.post("/settings/lang")
@app.post("/device/settings/lang")
def lang_set(body: LangRequest, request: Request):
    """Set LAS's language — the pages' EN | ES switch; same file as `las lang` (~/.las/settings.json)."""
    from cli import society
    origin = request.headers.get("origin")
    if origin and not request.url.path.startswith("/device/") and not re.fullmatch(LOCAL_ORIGIN, origin):
        raise HTTPException(403, "only a LAS page can change LAS's language")
    if body.lang not in society.LANG_CHOICES:
        raise HTTPException(422, f"lang must be one of {', '.join(sorted(society.LANG_CHOICES))}")
    society.set_lang(body.lang)
    return {"ok": True, **_lang_body(), "voices": _switch_society_language(body.lang)}


def _switch_society_language(lang: str) -> list[dict]:
    """`las lang es|en` for the agents: every agent's locale and voice move to `lang` together
    (cli/language_switch.py), and each one with a live session is told, in its new language, so it
    answers and speaks in it from its next turn. `auto` changes no agent."""
    from cli import language_switch
    if lang not in language_switch.LANGS:
        return []
    registry = load_json(REGISTRY_FILE, {})
    files = {name: f for name in registry if (f := _agent_config_file(name, registry))}
    changed = language_switch.switch(lang, files)
    for c in changed:
        with _sessions_lock:
            live = _load_sessions(c["agent"])
        if not live:
            continue
        text = (f"LAS is now in English: from now on reply and speak in English. Your voice is now {c['tts_voice']} "
                f"(locale {c['locale']}), already in your .las-agent.json." if lang == "en" else
                f"LAS ahora está en castellano: desde ahora responde y habla en castellano. Tu voz ahora es {c['tts_voice']} "
                f"(locale {c['locale']}), ya está en tu .las-agent.json.")
        try:
            _route_send(to=c["agent"], scope=None, message=text, source="system", sender="LAS")
        except Exception as e:
            logger.warning(f"lang: could not tell {c['agent']} about the switch: {e}")
    if changed:
        logger.info(f"lang: {len(changed)} agent(s) now speak {lang}")
    return changed


@app.get("/agents/{name}/hierarchy")
def agent_hierarchy(name: str, deep: bool = False):
    """Parent and subordinates of `name`, derived purely from registered paths.

    The folders are the source of truth: an agent registered under another
    agent's path is its subordinate. Nothing is declared in .las-agent.json
    (see cli/hierarchy.py). `deep=true` lists every descendant instead of
    only direct children."""
    from cli.hierarchy import children_of, parent_of
    with _registry_lock:
        registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    children = children_of(name, registry, deep=deep)
    return {
        "name": name,
        "path": registry[name].get("path"),
        "parent": parent_of(name, registry),
        "children": [
            {"name": c, "path": registry[c].get("path"), "voice": voice_catalog.voice_of(c, _agent_config(c, registry))[0]}
            for c in children
        ],
        "deep": deep,
    }


@app.patch("/agents/{name}")
def rename_agent(name: str, body: RenameRequest):
    with _registry_lock:
        registry = load_json(REGISTRY_FILE, {})
        if name not in registry:
            raise HTTPException(status_code=404, detail="Agent not found")
        new_name = body.new_name.strip()
        if not new_name:
            raise HTTPException(status_code=422, detail="new_name must not be empty")
        if new_name in registry and new_name != name:
            raise HTTPException(status_code=409, detail=f"Agent '{new_name}' already exists")
        entry = registry.pop(name)
        entry["name"] = new_name
        entry["frontend_url"] = f"http://localhost:8700/widget/{new_name}"
        if body.pronunciation is not None:
            entry["pronunciation"] = body.pronunciation
        elif entry.get("pronunciation") == name:
            entry["pronunciation"] = new_name
        registry[new_name] = entry
        save_json(REGISTRY_FILE, registry)
    return {"ok": True, "old_name": name, "new_name": new_name}


# Pending TTY links registered via `las link` CLI command
_pending_links: dict[str, str] = {}

_ports_lock = threading.Lock()


def _port_is_free(port: int, registered: set) -> bool:
    if port in registered:
        return False
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        return s.connect_ex(("localhost", port)) != 0


# ── ports ─────────────────────────────────────────────────────────────────────

@app.get("/ports")
def list_ports():
    return load_json(PORTS_FILE, {})


@app.post("/ports")
def register_port(reg: PortRegistration):
    ports = load_json(PORTS_FILE, {})
    ports[str(reg.port)] = {
        **reg.model_dump(),
        "registered_at": datetime.now().isoformat(),
    }
    save_json(PORTS_FILE, ports)
    return {"ok": True, "port": reg.port}


@app.delete("/ports/{port}")
def unregister_port(port: int):
    ports = load_json(PORTS_FILE, {})
    if str(port) not in ports:
        raise HTTPException(status_code=404, detail="Port not registered")
    del ports[str(port)]
    save_json(PORTS_FILE, ports)
    return {"ok": True}


@app.get("/ports/free")
def get_free_port(start: int = 9000, end: int = 9999):
    with _ports_lock:
        ports = load_json(PORTS_FILE, {})
        registered = {int(k) for k in ports.keys()}
        for port in range(start, end + 1):
            if _port_is_free(port, registered):
                return {"port": port}
    raise HTTPException(status_code=503, detail="No free ports available")


@app.post("/ports/claim")
def claim_port(req: PortClaimRequest):
    with _ports_lock:
        ports = load_json(PORTS_FILE, {})
        registered = {int(k) for k in ports.keys()}

        if req.port is not None:
            if not _port_is_free(req.port, registered):
                raise HTTPException(status_code=409, detail=f"Port {req.port} is already taken")
            chosen = req.port
        else:
            chosen = None
            for p in range(req.start, req.end):
                if _port_is_free(p, registered):
                    chosen = p
                    break
            if chosen is None:
                raise HTTPException(status_code=503, detail="No free ports available in range")

        # A re-claim from the same app+local_agent supersedes its earlier
        # claim(s) — without this, a service that restarts onto a new port
        # (e.g. vortexia finding its old port occupied) leaves its dead old
        # entry in the registry forever, and any lookup that isn't careful
        # about picking the most recent one keeps targeting the dead port.
        stale = [
            port for port, info in ports.items()
            if info.get("app") == req.app and info.get("local_agent") == req.local_agent
            and port != str(chosen)
        ]
        for port in stale:
            del ports[port]

        ports[str(chosen)] = {
            "port": chosen,
            "app": req.app,
            "local_agent": req.local_agent,
            "path": req.path,
            "registered_at": datetime.now().isoformat(),
        }
        save_json(PORTS_FILE, ports)
        return {"port": chosen}


# ── TTS queue ─────────────────────────────────────────────────────────────────

@app.post("/queue/speak")
def enqueue_speak(req: SpeakRequest):
    with _queue_lock:
        queue = load_json(QUEUE_FILE, [])
        queue.append({"text": req.text, "name": req.name, "ts": time.time()})
        save_json(QUEUE_FILE, queue)
        length = len(queue)
    return {"ok": True, "queue_length": length}


# ── Dictation audio (cli/audio_store.py) ─────────────────────────────────────

class AudioSettingsPatch(BaseModel):
    keep_raw:  Optional[int] = None
    older:     Optional[str] = None
    budget_gb: Optional[float] = None


@app.get("/audio")
def audio_status():
    """Where dictation audio is kept, how much there is, and the policy."""
    return {"dir": str(audio_store.AUDIO_DIR), **audio_store.usage(), "settings": audio_store.load_settings()}


@app.put("/audio/settings")
def audio_settings(patch: AudioSettingsPatch):
    return audio_store.save_settings(patch.model_dump(exclude_none=True))


class AudioSaved(BaseModel):
    agent: str


@app.post("/audio/maintain")
def audio_maintain(body: AudioSaved):
    """Called by the widget after it wrote a recording: compress the older ones,
    and past the budget show the human a silent warning in that agent's chat."""
    def run():
        try:
            result = audio_store.maintain()
        except Exception as exc:
            logger.warning(f"[audio] maintain failed: {exc}")
            return
        if result["compressed"]:
            logger.info(f"[audio] compressed {len(result['compressed'])} older recording(s)")
        if result["warning"]:
            _vortexia_publish(SPEAK_TOPIC, {"id": uuid.uuid4().hex, "from": "queue", "to": body.agent, "source": "system",
                                            "kind": "react", "text": result["warning"], "ts": int(time.time() * 1000)})
    threading.Thread(target=run, daemon=True).start()
    return {"ok": True}


# ── The agent's page, served (cli/commands/page.py) ──────────────────────────
# Opened from localhost instead of file://, the page can use the microphone
# (a secure origin: the browser asks once and remembers) and talk to this
# backend on its own origin. The same page reaches the phone through /device/.
PAGE_FILES = {"communication.html", "communication-archive.html"}
PAGE_DIR = "communication-files"
VOICE_MAX_BYTES = 1024 * 1024 * 1024   # a 1 GB take: over an hour of 48 kHz stereo 24-bit


def _agent_folder(name: str) -> Path:
    registry = load_json(REGISTRY_FILE, {})
    path = registry.get(name, {}).get("path")
    if not path:
        raise HTTPException(404, f"no agent named {name}")
    return Path(path)


# Pinned cards of an agent's page: their ids, in pin order, beside the page (communication-files/pins.json),
# so every screen showing the page — the Mac's browser, the phone — keeps the same ones on top.
PINS_FILE = "pins.json"
_pins_lock = threading.Lock()


def _pins_path(name: str) -> Path:
    return _agent_folder(name) / PAGE_DIR / PINS_FILE


def _read_pins(name: str) -> list[str]:
    pins = load_json(_pins_path(name), [])
    return [p for p in pins if isinstance(p, str)] if isinstance(pins, list) else []


class PinRequest(BaseModel):
    card: str
    pinned: bool = True


@app.get("/agents/{name}/pins")
@app.get("/device/agents/{name}/pins")
def page_pins(name: str):
    """The cards pinned to the top of NAME's page."""
    return {"pins": _read_pins(name)}


@app.post("/agents/{name}/pins")
@app.post("/device/agents/{name}/pins")
def page_pin(name: str, body: PinRequest, request: Request):
    """Pin (or unpin) one card of NAME's page: a pinned card stays first on the page."""
    origin = request.headers.get("origin")
    if origin and not request.url.path.startswith("/device/") and not re.fullmatch(LOCAL_ORIGIN, origin):
        raise HTTPException(403, "only the agent's own page can pin")
    if not re.fullmatch(r"[A-Za-z0-9][\w.-]{0,80}", body.card):
        raise HTTPException(422, "not a card id")
    with _pins_lock:
        pins = [p for p in _read_pins(name) if p != body.card] + ([body.card] if body.pinned else [])
        path = _pins_path(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        save_json(path, pins)
    return {"ok": True, "pins": pins}


class LasPinRequest(BaseModel):
    agent: str
    card: str
    pinned: bool = True


@app.post("/society/pins")
@app.post("/device/society/pins")
def society_pin(body: LasPinRequest, request: Request):
    """Pin (or unpin) one agent's card on the LAS home page, above every agent (~/.las/settings.json `las_pins`)."""
    from cli.society import set_las_pin
    origin = request.headers.get("origin")
    if origin and not request.url.path.startswith("/device/") and not re.fullmatch(LOCAL_ORIGIN, origin):
        raise HTTPException(403, "only a LAS page can pin")
    if not re.fullmatch(r"[A-Za-z0-9][\w.-]{0,80}", body.card):
        raise HTTPException(422, "not a card id")
    if body.agent not in load_json(REGISTRY_FILE, {}):
        raise HTTPException(404, "Agent not found")
    return {"ok": True, "pins": set_las_pin(body.agent, body.card, body.pinned)}


@app.get("/society/top")
def society_top():
    from cli.society import top_agents
    return {"agents": top_agents()}


@app.put("/society/top/{name}")
@app.delete("/society/top/{name}")
def society_top_set(name: str, request: Request):
    """Always first on the LAS home page, or back in its place (~/.las/settings.json `top_agents`)."""
    from cli.society import set_top_agent
    origin = request.headers.get("origin")
    if origin and not re.fullmatch(LOCAL_ORIGIN, origin):
        raise HTTPException(403, "only a LAS page can order the agents")
    if name not in load_json(REGISTRY_FILE, {}):
        raise HTTPException(404, "Agent not found")
    return {"agents": set_top_agent(name, request.method == "PUT")}


@app.post("/agents/{name}/page")
def make_page(name: str, request: Request):
    """NAME's page, made when missing (`las page --no-open` in its folder): an agent opened on the desktop with no
    page yet gets one — its face is its page (docs/adr/0010)."""
    origin = request.headers.get("origin")
    if origin and not re.fullmatch(LOCAL_ORIGIN, origin):
        raise HTTPException(403, "only this machine makes pages")
    from cli.commands.page import ensure_page
    import click as _click
    try:
        created = ensure_page(_agent_folder(name))
    except (_click.ClickException, OSError, ValueError) as exc:
        raise HTTPException(409, str(getattr(exc, "message", exc)))
    return {"ok": True, "created": created}


def _page_file(name: str, rel: str) -> Path:
    folder = _agent_folder(name)
    rel = rel or "communication.html"
    parts = Path(rel).parts
    allowed = rel in PAGE_FILES or (len(parts) >= 2 and parts[0] == PAGE_DIR and ".." not in parts)
    if not allowed:
        raise HTTPException(404, "not part of the agent's page")
    file = (folder / rel).resolve()
    if not file.is_relative_to(folder.resolve()) or not file.is_file():
        raise HTTPException(404, f"{rel} not found — the agent makes its page with `las page`")
    return file


@app.get("/agents/{name}/page")
@app.get("/device/agents/{name}/page")
def agent_page_root(name: str, request: Request):
    return RedirectResponse(str(request.url.path) + "/", status_code=307)


@app.get("/agents/{name}/page/{rel:path}")
@app.get("/device/agents/{name}/page/{rel:path}")
def agent_page(name: str, request: Request, rel: str = ""):
    if not request.url.path.startswith("/device/") and (one := _one_address(request, f"/{_short_name(name)}/{rel}")):
        return one
    return _page_response(name, rel, request)


LIVE_LOOK_S = 0.02   # a stat() per file: microseconds, the same on macOS, Windows and Linux


@app.websocket("/live")
async def live(ws: WebSocket, page: Optional[str] = None):
    """Push, not poll: an open page is told the moment its file changes (docs/adr/0010).
    It then asks for the page with its ETag and repaints only what is different.
    Without `page`, the LAS page: told when an agent, a session, a pin or who is speaking changes."""
    origin = ws.headers.get("origin")
    if origin and not re.fullmatch(LOCAL_ORIGIN, origin):   # a WebSocket has no CORS: any site could open one
        await ws.close(1008)
        return
    from cli.society import SETTINGS_FILE
    if page is None:
        watched = (REGISTRY_FILE, SESSIONS_FILE, INACTIVE_FILE, ARCHIVED_AGENTS_FILE, SETTINGS_FILE)
    else:
        try:
            file = _page_file(page, "")
        except HTTPException:
            await ws.close(1008)
            return
        watched = (file, file.parent / ".las-agent.json", SETTINGS_FILE)   # the last two decide its language

    def version():
        seen = []
        for f in watched:
            try:
                st = f.stat()
                seen.append((st.st_mtime_ns, st.st_size))
            except OSError:   # between the delete and the rename of an atomic save
                seen.append(None)
        return seen if page is not None else [*seen, _looks_turn, *sorted(_speaking_now())]

    await ws.accept()
    last = version()
    gone = asyncio.create_task(ws.receive())
    try:
        while True:
            await asyncio.wait({gone}, timeout=LIVE_LOOK_S)
            if gone.done():
                if gone.result().get("type") == "websocket.disconnect":
                    return
                gone = asyncio.create_task(ws.receive())
            now = version()
            if now != last and (page is None or now[0] is not None):
                last = now
                await ws.send_text("changed")
    except Exception:   # the tab went away mid-send
        return
    finally:
        gone.cancel()


@app.post("/agents/{name}/page-widget")
def agent_page_widget(name: str, request: Request):
    """Turn the agent's page into a widget on the desktop on screen (the fold of the page's dock, `las open --widget`)."""
    origin = request.headers.get("origin")
    if origin and not re.fullmatch(LOCAL_ORIGIN, origin):
        raise HTTPException(403, "only this machine can open a widget")
    _page_file(name, "")
    return _open_page_widget(f"{urllib.parse.quote(name, safe='')}?action=page")


@app.post("/society/page-widget")
def society_page_widget(request: Request):
    """Turn the LAS page into a widget on the desktop on screen (the fold of its dock, `las page --home`)."""
    origin = request.headers.get("origin")
    if origin and not re.fullmatch(LOCAL_ORIGIN, origin):
        raise HTTPException(403, "only this machine can open a widget")
    return _open_page_widget("society?action=page-home")


def _open_page_widget(target: str) -> dict:
    if _sys.platform != "darwin":   # elsewhere the backend may run without a desktop: the page floats in the browser
        raise HTTPException(501, "not from the backend on this system")
    done = subprocess.run(["open", f"localagentsociety://{target}"], capture_output=True, timeout=10)
    if done.returncode:
        raise HTTPException(503, "the widget app is not installed")
    return {"ok": True}


_UI_LANG_META = re.compile(r'(<meta name="las-ui-lang" content=")[^"]*(")')


def _page_response(name: str, rel: str, request: Request | None = None):
    """One file of NAME's page. The page itself carries LAS's language as of now
    (`las lang`, else the agent's locale), so the EN | ES switch takes on reload."""
    file = _page_file(name, rel)
    # Never cached: the page polls stamp.js and is rewritten by `las page done`.
    headers = {"Cache-Control": "no-store"}
    if file.name not in PAGE_FILES:
        return FileResponse(file, headers=headers)
    from cli.society import ui_locale
    locale = ui_locale(load_json(file.parent / ".las-agent.json", {}).get("locale"))
    # An open page asks several times a second whether its file changed: answered without reading it.
    stat = file.stat()
    headers["ETag"] = f'"{stat.st_mtime_ns:x}-{stat.st_size:x}-{locale}"'
    if request is not None and request.headers.get("if-none-match") == headers["ETag"]:
        return Response(status_code=304, headers=headers)
    text = file.read_text(encoding="utf-8", errors="replace")
    return HTMLResponse(_UI_LANG_META.sub(lambda m: m[1] + html.escape(locale) + m[2], text, count=1), headers=headers)


class AudioMessage(BaseModel):
    """A recording already kept in ~/.las/audio (the widget wrote it), to deliver as an audio message."""
    path:        str = Field(max_length=1024)
    parts:       Optional[list[str]] = None
    duration_ms: Optional[int] = None
    rate:        Optional[int] = None
    channels:    Optional[int] = None
    lang:        Optional[str] = Field(default=None, max_length=16)
    format:      Optional[str] = Field(default=None, max_length=32)
    origin:      str = Field(default="widget", max_length=16)   # widget | page | home | phone
    recorded_by: Optional[str] = Field(default=None, max_length=120)
    session:     Optional[str] = Field(default=None, max_length=120)
    via:         Optional[str] = Field(default=None, pattern=r"^[A-Za-z0-9._:@-]{1,96}$")


def _deliver_audio(to: str, audio: dict, *, origin: str, recorded_by: str | None = None,
                   session: str | None = None, via: str | None = None, parts: list[str] | None = None) -> dict:
    """The one way a human's voice reaches an agent (docs/adr/0009): its recording
    gets a sidecar JSON and `to` gets a message pointing at both — no transcript,
    the agent decodes the sound itself. Like a mic dictation (from = to, source
    human), so routing, the widget's bubble and the phone's answer route all work
    as before; kind "audio" says what it is (a shell prints it, never runs it)."""
    registry = load_json(REGISTRY_FILE, {})
    if to not in registry:
        raise HTTPException(404, f"no agent named {to}")
    side = audio_store.write_sidecar(audio, to=to, origin=origin, recorded_by=recorded_by,
                                     session=session, via=via, parts=parts)
    spanish = str(_agent_config(to, registry).get("locale") or "").lower().startswith("es")
    text = audio_store.message_text(audio, side, origin=origin, spanish=spanish, parts=parts)
    ref = {k: audio[k] for k in ("path", "duration_ms", "rate", "channels", "lang", "format") if audio.get(k) is not None}
    ref["meta"] = str(side)
    if parts and len(parts) > 1:
        ref["parts"] = parts
    result = _route_send(to=to, scope=None, message=text, source="human", sender=to, session=session,
                         kind="audio", via=via, audio=ref)
    logger.info(f"[audio] {origin} → {to}{'/' + session if session else ''}: {audio['path']} "
                f"({(audio.get('duration_ms') or 0) / 1000:.1f}s) delivered={result.get('injected')}")
    _maintain_audio_later(to)
    return {**result, "audio": ref, "text": text}


def _maintain_audio_later(agent: str) -> None:
    audio_maintain(AudioSaved(agent=agent))   # runs on its own thread


@app.post("/agents/{name}/audio")
def agent_audio(name: str, body: AudioMessage, request: Request):
    """Deliver a recording the widget (or the phone's consumer) already kept in
    ~/.las/audio to `name`, as an audio message."""
    origin = request.headers.get("origin")
    if origin and not re.fullmatch(LOCAL_ORIGIN, origin):
        raise HTTPException(403, "only this machine can send audio")
    files = body.parts or [body.path]
    if not all(audio_store.inside(f) for f in files):
        raise HTTPException(422, "the recording must be a file under the audio folder (las audio)")
    audio = body.model_dump(include={"path", "duration_ms", "rate", "channels", "lang", "format"}, exclude_none=True)
    return _deliver_audio(name, audio, origin=body.origin, recorded_by=body.recorded_by,
                          session=body.session, via=body.via, parts=body.parts)


@app.post("/agents/{name}/voice")
async def agent_voice(name: str, request: Request):
    """A recording made by a page (the agent's page, the LAS home): any audio/*,
    raw, any rate. Kept in ~/.las/audio and delivered to `name` as an audio
    message — `?origin=page|home`, `?lang=es`, `?session=<sid>`."""
    _agent_folder(name)
    origin = request.headers.get("origin")
    if origin and not re.fullmatch(LOCAL_ORIGIN, origin):
        raise HTTPException(403, "only the agent's own page can send voice")
    mime = (request.headers.get("content-type") or "").split(";")[0].strip()
    if not mime.startswith("audio/"):
        raise HTTPException(415, "send the recording as audio/*")
    body = await request.body()
    if not body:
        raise HTTPException(422, "empty recording")
    if len(body) > VOICE_MAX_BYTES:
        raise HTTPException(413, "recording too large")
    q = request.query_params
    lang = (q.get("lang") or "").strip()[:16] or None
    try:
        audio = audio_store.save_upload(name, body, mime)
    except OSError as exc:
        raise HTTPException(500, f"could not keep the recording: {exc}")
    if lang:
        audio["lang"] = lang
    via_origin = q.get("origin") if q.get("origin") in ("page", "home") else "page"
    result = _deliver_audio(name, audio, origin=via_origin, session=q.get("session") or None)
    return {"ok": bool(result.get("injected")), "audio": result["audio"], "delivered": result.get("injected"),
            "targets": result.get("targets", [])}


class ShareRequest(BaseModel):
    to: str


@app.get("/agents/{name}/share/{card_id}")
def share_card(name: str, card_id: str, download: bool = False):
    """One card as a standalone HTML (cli/commands/page.py export_card): opens anywhere."""
    from cli.commands import page as page_cmd
    import click as _click
    try:
        title, doc = page_cmd.export_card(_agent_folder(name), card_id)
    except _click.ClickException as exc:
        raise HTTPException(404, exc.message)
    headers = {"Cache-Control": "no-store"}
    if download:
        headers["Content-Disposition"] = f'attachment; filename="{re.sub(r"[^A-Za-z0-9._-]+", "-", name)}-{card_id}.html"'
    return HTMLResponse(doc, headers=headers)


@app.post("/agents/{name}/share/{card_id}")
def share_card_to(name: str, card_id: str, body: ShareRequest, request: Request):
    """Write the card to ~/.las/shared and tell another agent where it is."""
    from cli.commands import page as page_cmd
    import click as _click
    origin = request.headers.get("origin")
    if origin and not re.fullmatch(LOCAL_ORIGIN, origin):
        raise HTTPException(403, "only the agent's own page can share")
    folder = _agent_folder(name)
    try:
        title, target = page_cmd.share_file(folder, card_id)
    except _click.ClickException as exc:
        raise HTTPException(404, exc.message)
    from cli.society import ui_locale
    config = load_json(folder / ".las-agent.json", {})
    es = ui_locale(config.get("locale")).startswith("es")
    text = (f"[{name}] Te comparto la tarjeta «{title}»: {target} — abrila en el navegador." if es
            else f"[{name}] Sharing the card “{title}” with you: {target} — open it in a browser.")
    return send_message(SendRequest(to=body.to, message=text, source="agent", from_agent=name))


@app.post("/queue/react")
def react_silently(req: SpeakRequest):
    """A silent answer: an emoji or a few words that show in the agent's chat
    (widget, phone) but are never spoken and never wait in the queue — for an
    agent that would only repeat what others in the queue already said
    ("received", "agreed"). The turn hook counts it as the turn's report."""
    text = req.text.strip()
    if not text:
        raise HTTPException(422, "empty reaction")
    envelope = {"id": uuid.uuid4().hex, "from": "queue", "to": req.name, "source": "system",
                "kind": "react", "text": text, "ts": int(time.time() * 1000)}
    if not _vortexia_publish(SPEAK_TOPIC, envelope):
        raise HTTPException(503, "vortexia is not reachable")
    return {"ok": True}


FLOOR_LISTEN_S = 0.6     # after announcing a claim: long enough for a neighbor's own claim to arrive
FLOOR_WAIT_MAX_S = 180.0 # a neighbor that never says "done" lapses well before this anyway


def _take_floor(speak_id: str) -> None:
    """Block until this machine may start the clip: nobody nearby is speaking,
    and if a neighbor claimed at the same moment, the lower env name goes first.
    Two Macs in one room used to start together: each only announced its turn
    once its clip was synthesized and granted, after checking at pop time."""
    own = os.environ.get("VORTEXIA_ENV_NAME") or ""
    deadline = time.monotonic() + FLOOR_WAIT_MAX_S
    while time.monotonic() < deadline:
        while _remote_speakers.held() and time.monotonic() < deadline:
            time.sleep(0.1)
        with _speak_acks_lock:
            pending = _speak_acks.get(speak_id)
            if pending is None:
                return
            pending["claiming"] = True     # _watch_own_speech announces it now
        claimed_at = time.monotonic()
        time.sleep(FLOOR_LISTEN_S)
        rivals = {env: _remote_speakers.since(env) for env in _remote_speakers.holders()}
        if nb.floor_is_mine(own, claimed_at, rivals):
            return
        with _speak_acks_lock:
            if speak_id in _speak_acks:
                _speak_acks[speak_id]["claiming"] = False
        logger.info(f"[nearby] {', '.join(rivals)} took the floor first — speak {speak_id[:8]} waits")
        time.sleep(0.2)


@app.post("/queue/ack")
def ack_speak(req: SpeakAckRequest):
    """The widget playing a speak envelope reports `started`, asks `playing`
    right before the audio starts, then reports `done` (or `skipped` with a
    reason). `known: false` means that id is no longer the current turn:
    harmless for the other phases, a refusal for `playing` (don't play)."""
    if req.phase == "playing" and _neighbors.all():
        _take_floor(req.id)
    known = _ack_speak(req.id, req.phase, req.duration_ms)
    if req.phase == "playing" and not known:
        logger.info(f"[tts] speak {req.id[:8]} refused: its turn already ended — not played over the current one")
    if req.phase == "skipped":
        logger.info(f"[tts] speak {req.id[:8]} skipped by widget: {req.reason or 'no reason given'}")
    return {"ok": True, "known": known}


@app.post("/queue/hold")
def hold_queue(req: QueueHoldRequest):
    """The widget app's mic: `holding: true` while any window records (renewed
    every few seconds), `false` when the last one stops. See MIC_HOLD_TTL_S."""
    global _mic_hold_until
    _mic_hold_until = time.monotonic() + MIC_HOLD_TTL_S if req.holding else 0.0
    # Neighbors go quiet too; each renewal here renews theirs.
    _signal_neighbors(req.holding or bool(_apps_talking))
    return {"ok": True, "held": _mic_held()}


def _signal_neighbors(holding: bool) -> None:
    for env in _neighbors.all():
        _vortexia_publish(nb.SEND_TOPIC, {"to": env, "signal": nb.mic_hold_signal(holding)})


# ── neighbors: machines in the same room go quiet together ────────────────────

@app.get("/nearby")
def get_nearby():
    return {"neighbors": _neighbors.all(), "mic_open_here": time.monotonic() < _mic_hold_until,
            "holding_now": _remote_holds.holders(),
            "speaking_now": _remote_speakers.holders(), "apps_on_mic": _apps_talking}


@app.post("/nearby/{env}")
def add_nearby(env: str):
    if not nb.valid_env(env):
        raise HTTPException(status_code=422, detail=f"not a machine name: {env!r}")
    return {"neighbors": _neighbors.add(env)}


@app.delete("/nearby/{env}")
def remove_nearby(env: str):
    _remote_holds.record(env, False)
    _remote_speakers.record(env, False)
    return {"neighbors": _neighbors.remove(env)}


def _publish_remote_hold(held: bool) -> None:
    """Every widget pauses (or resumes) the clip it is playing — a neighbor's mic,
    or another app's here (Claude's or Codex's voice mode, a call), opened."""
    held = _remote_holds.held() or bool(_apps_talking)
    _vortexia_publish(SPEAK_TOPIC, {"id": f"speak-hold-{int(time.time() * 1000)}", "from": "queue", "source": "system",
                                    "kind": "speak-hold", "held": held, "holders": _remote_holds.holders() + _apps_talking,
                                    "ts": int(time.time() * 1000)})


def _on_env_signal(payload: bytes) -> None:
    try:
        data = json.loads(payload)
        neighbors = _neighbors.all()
        speaking = nb.parse_speaking(data, neighbors)
        parsed = nb.parse_recv(data, neighbors)
    except (ValueError, TypeError):
        return
    if speaking:
        env, on = speaking
        was = _remote_speakers.held()
        _remote_speakers.record(env, on)
        if _remote_speakers.held() != was:
            logger.info(f"[nearby] {env} {'is speaking — voices here wait their turn' if on else 'finished speaking'}")
        return
    if not parsed:
        return
    env, holding = parsed
    was = _remote_holds.held()
    _remote_holds.record(env, holding)
    if _remote_holds.held() != was:
        logger.info(f"[nearby] {env} mic {'open' if holding else 'closed'} — voices here {'wait' if holding else 'resume'}")
        _publish_remote_hold(_remote_holds.held())


def _watch_env_signals() -> None:
    """Listen for neighbors' signals; notice a hold that lapsed with no release."""
    try:
        import paho.mqtt.client as mqtt
        client = mqtt.Client(client_id=f"las-nearby-{uuid.uuid4().hex[:8]}", clean_session=True, protocol=mqtt.MQTTv311)
        client.on_connect = lambda c, *_a: c.subscribe(nb.RECV_TOPIC, qos=0)
        client.on_disconnect = lambda *_a: _note_vortexia_outage()   # a restart too short for a publish to fail
        client.on_message = lambda _c, _u, msg: _on_env_signal(msg.payload)
        client.reconnect_delay_set(min_delay=1, max_delay=30)
        client.connect_async("localhost", _vortexia_mqtt_port(), keepalive=30)
        client.loop_start()
    except Exception as exc:
        logger.warning(f"[nearby] could not watch {nb.RECV_TOPIC}: {exc}")
        return
    was = False
    while True:
        time.sleep(1.0)
        now = _remote_holds.held()
        if was and not now:
            logger.info("[nearby] a neighbor's mic hold lapsed — voices here resume")
            _publish_remote_hold(False)
        was = now


threading.Thread(target=_watch_env_signals, daemon=True).start()


def _watch_own_speech() -> None:
    """Tell neighbors while an agent here has the floor (a clip granted and
    not done), renewed so a lost "off" or a dead machine lapses on its own."""
    was, last = False, 0.0
    while True:
        time.sleep(0.25)
        with _speak_acks_lock:
            now_on = any((p["granted"] or p.get("claiming")) and not p["done"].is_set() for p in _speak_acks.values())
        if now_on != was or (now_on and time.monotonic() - last > nb.SPEAKING_RENEW_S):
            for env in _neighbors.all():
                _vortexia_publish(nb.SEND_TOPIC, {"to": env, "signal": nb.speaking_signal(now_on)})
            was, last = now_on, time.monotonic()


threading.Thread(target=_watch_own_speech, daemon=True).start()


micwatch.STATE_FILE = DATA_DIR / "micwatch-open.json"   # an open mic's 10 minutes survive a restart
MICWATCH_POLL_S = 0.3
MICWATCH_RENEW_S = 10.0


def _watch_mic_apps() -> None:
    """Another app on the mic (Claude Code's /voice, Codex's /voice, a call) is
    the user talking: hold the queue, pause the clip in flight, tell neighbors."""
    global _apps_talking
    last_renew = 0.0
    while True:
        time.sleep(MICWATCH_POLL_S)
        try:
            apps = micwatch.talking_apps()
        finally:
            _micwatch_ready.set()   # the drainer waits for this first look: a fresh backend must not speak over an open mic
        changed = apps != _apps_talking
        was = bool(_apps_talking)
        _apps_talking = apps
        if changed:
            logger.info(f"[micwatch] on the mic: {', '.join(apps) or 'nobody'}")
        if bool(apps) != was:
            _publish_remote_hold(bool(apps))
            _signal_neighbors(bool(apps) or time.monotonic() < _mic_hold_until)
            last_renew = time.monotonic()
        elif apps and time.monotonic() - last_renew > MICWATCH_RENEW_S:
            _signal_neighbors(True)
            last_renew = time.monotonic()


if _sys.platform in ("darwin", "win32"):
    threading.Thread(target=_watch_mic_apps, daemon=True).start()
else:
    _micwatch_ready.set()


# ── backlog digest: a pile of one agent's clips becomes one (backend/speech_digest.py) ──

SPEECH_SETTINGS_FILE = DATA_DIR / "speech_settings.json"
DIGEST_POLL_S = 2.0
_digested_ts: dict[str, float] = {}   # agent -> when the newest clip the digest took was queued (under _queue_lock)


def _speech_settings() -> dict:
    return digest.clean_settings(load_json(SPEECH_SETTINGS_FILE, {}))


def _take_due_backlogs() -> dict[str, list[dict]]:
    """Take every backlog that is due off the queue: {agent: its clips, oldest first}."""
    settings = _speech_settings()
    with _muted_lock:
        muted = set(load_json(MUTED_FILE, []))
    now = time.time()
    with _queue_lock:
        queue = load_json(QUEUE_FILE, [])
        stamped = False
        for item in queue:
            if not isinstance(item.get("ts"), (int, float)):   # queued before this version: its wait starts now
                item["ts"] = now
                stamped = True
        due = digest.due(queue, now, settings["summarize_after"], settings["summarize_wait_s"], skip=muted)
        if not due:
            if stamped:
                save_json(QUEUE_FILE, queue)
            return {}
        for name, idx in due.items():
            _digested_ts[name] = max(queue[i]["ts"] for i in idx)
        taken = {i for idx in due.values() for i in idx}
        save_json(QUEUE_FILE, [item for i, item in enumerate(queue) if i not in taken])
    return {name: [queue[i] for i in idx] for name, idx in due.items()}


def _digest_backlogs_once() -> None:
    if _all_muted():
        return   # nothing plays anyway; the drainer drops it
    wait_s = _speech_settings()["summarize_wait_s"]
    for name, clips in _take_due_backlogs().items():
        texts = [clip.get("text", "") for clip in clips]
        logger.info(f"[digest] {name}: {len(texts)} clips waited > {wait_s}s — taken off the queue, asking for one summary")
        try:
            asked = _route_send(to=name, scope=None, message=digest.request_text(name, texts, wait_s),
                                source="system", sender="speech-queue")["injected"]
        except Exception as exc:
            logger.warning(f"[digest] {name}: could not ask for a summary: {exc}")
            asked = False
        if not asked:
            _put_back_speech(clips)   # nobody will summarize them: they are still to be spoken


def _watch_backlogs() -> None:
    while True:
        time.sleep(DIGEST_POLL_S)
        try:
            _digest_backlogs_once()
        except Exception as exc:
            logger.warning(f"[digest] check failed: {exc}")


threading.Thread(target=_watch_backlogs, daemon=True).start()


class SpeechSettings(BaseModel):
    summarize_after: int | None = None
    summarize_wait_s: int | None = None


@app.get("/queue/settings")
def get_speech_settings():
    return {**_speech_settings(), "defaults": digest.DEFAULTS, "limits": digest.LIMITS}


@app.put("/queue/settings")
def put_speech_settings(body: SpeechSettings):
    merged = {**_speech_settings(), **body.model_dump(exclude_none=True)}
    clean = digest.clean_settings(merged)
    save_json(SPEECH_SETTINGS_FILE, clean)
    return {**clean, "defaults": digest.DEFAULTS, "limits": digest.LIMITS}


@app.get("/queue/pending/{name}")
def queue_pending(name: str, after: int = 0):
    """`name`'s speech not yet in its chat — still queued, or popped and on its
    way to a widget — enqueued after `after` (ms). The turn hook asks this
    before speaking a closing report for an agent: a `las speak` waiting
    behind a mic hold or a slow synthesis is a report already given. So is one
    the digest took off the queue: its summary is on its way, and a report on
    top of it made two again, so another digest, in a loop (uy-mac, 2026-12-16)."""
    since = after / 1000
    with _queue_lock:
        queued = [m for m in load_json(QUEUE_FILE, []) if m.get("name") == name]
        digested = [{"name": name, "ts": _digested_ts[name]}] if name in _digested_ts else []
    with _speak_acks_lock:
        in_flight = [{"name": p["name"], "ts": p.get("queued_ts")} for p in _speak_acks.values() if p.get("name") == name]
    items = [m for m in queued + digested + in_flight if not isinstance(m.get("ts"), (int, float)) or m["ts"] >= since]
    return {"agent": name, "count": len(items)}


@app.get("/queue")
def get_queue():
    with _queue_lock:
        return load_json(QUEUE_FILE, [])


@app.delete("/queue")
def clear_queue():
    with _queue_lock:
        save_json(QUEUE_FILE, [])
    return {"ok": True}


# ── agent inject ─────────────────────────────────────────────────────────────
# Delivery is 100% vortexia now (see the "vortexia integration" section
# above) — no AppleScript/TTY injection, no on-disk pending-message queue.
# The old file-based pending queue (session/pending-injects.json, drained
# into a live TTY on the next inject) is gone; vortexia's own inbox is the
# queue now, drained via GET /agents/{name}/vortexia/poll (see below).

from cli.path_utils import find_nearest_agent_dir as _find_nearest_agent_dir


def _claude_pids_for_path(agent_path: str) -> list[str]:
    """Return PIDs of all claude processes whose nearest .las-agent.json matches agent_path."""
    try:
        ps_out = subprocess.run(
            ["ps", "-ax", "-o", "pid=,command="], capture_output=True, text=True, timeout=5
        ).stdout
        pids = []
        for line in ps_out.splitlines():
            line = line.strip()
            if not line:
                continue
            parts = line.split(None, 1)
            if len(parts) < 2:
                continue
            pid, cmd = parts
            if pid.isdigit() and "claude" in cmd and "Claude.app" not in cmd:
                pids.append(pid)
        matched = []
        for pid in pids:
            lsof_out = subprocess.run(
                ["/usr/sbin/lsof", "-p", pid, "-a", "-d", "cwd"],
                capture_output=True, text=True, timeout=5
            ).stdout
            for line in lsof_out.splitlines()[1:]:
                parts = line.split()
                if not parts:
                    continue
                cwd = parts[-1]
                nearest = _find_nearest_agent_dir(cwd)
                if nearest == agent_path:
                    matched.append(pid)
                    break
        return matched
    except Exception:
        return []


def _find_claude_tty(agent_path: str) -> str | None:
    """Find the TTY of the first claude process whose cwd is agent_path."""
    for pid in _claude_pids_for_path(agent_path):
        try:
            tty = subprocess.run(
                ["ps", "-p", pid, "-o", "tty="],
                capture_output=True, text=True, timeout=5
            ).stdout.strip()
            if tty and tty != "??":
                return tty
        except Exception:
            continue
    return None


def _find_all_claude_ttys(agent_path: str) -> list[str]:
    """Return ALL TTYs of claude processes whose cwd is agent_path (deduplicated, ordered)."""
    seen: list[str] = []
    for pid in _claude_pids_for_path(agent_path):
        try:
            ps_out = subprocess.run(
                ["ps", "-p", pid, "-o", "tty=,comm="],
                capture_output=True, text=True, timeout=5
            ).stdout.strip()
            parts = ps_out.split(None, 1)
            tty  = parts[0] if parts else ""
            comm = parts[1] if len(parts) > 1 else ""
            print(f"[ttys] path={agent_path!r} pid={pid} tty={tty!r} comm={comm!r}", flush=True)
            if tty and tty != "??" and tty not in seen:
                seen.append(tty)
        except Exception:
            continue
    return seen


# Strict TTY device path format — guards every AppleScript path that interpolates a tty.
TTY_RE = re.compile(r"^/dev/ttys\d{3,4}$")


def _run_osascript_with_argv(script: str, args: list[str], timeout: int = 4) -> subprocess.CompletedProcess:
    """Run an AppleScript ("on run argv ...") from a short-lived temp file, passing
    `args` as argv so untrusted text is never interpolated into the script source."""
    fd, tmp_path = tempfile.mkstemp(suffix=".applescript")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(script)
        return subprocess.run(
            ["osascript", tmp_path, *args], capture_output=True, text=True, timeout=timeout
        )
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def _inject_via_iterm(tty: str, message: str) -> dict:
    tty_dev = tty if tty.startswith("/") else f"/dev/{tty}"
    delay_s = round(min(0.05 + len(message) * 0.002, 1.0), 3)
    # `message` is passed as argv item 1, never interpolated into the script source.
    script = f'''
on run argv
    set msg to item 1 of argv
    set foundIt to false
    set sessionCount to 0
    tell application "iTerm2"
        repeat with w in windows
            repeat with t in tabs of w
                repeat with s in sessions of t
                    set sessionCount to sessionCount + 1
                    try
                        if (tty of s) is equal to "{tty_dev}" then
                            tell s
                                write text msg newline NO
                                delay {delay_s}
                                write text (ASCII character 13) newline NO
                            end tell
                            set foundIt to true
                        end if
                    end try
                end repeat
            end repeat
        end repeat
    end tell
    if foundIt then
        return "ok|sessions=" & sessionCount
    end if
    return "not_found|sessions=" & sessionCount
end run
'''
    ts = datetime.now().strftime("%H:%M:%S.%f")[:-3]
    try:
        result = _run_osascript_with_argv(script, [message], timeout=4)
        success = result.returncode == 0 and "ok" in result.stdout
        return {
            "success": success,
            "returncode": result.returncode,
            "stdout": result.stdout.strip(),
            "stderr": result.stderr.strip(),
            "ts": ts,
            "delay_s": delay_s,
            "text_len": len(message),
            "tty": tty_dev,
        }
    except Exception as exc:
        return {
            "success": False,
            "returncode": -1,
            "stdout": "",
            "stderr": str(exc),
            "ts": ts,
            "delay_s": delay_s,
            "text_len": len(message),
            "tty": tty_dev,
        }


def _focus_via_iterm(tty: str) -> dict:
    tty_dev = tty if tty.startswith("/") else f"/dev/{tty}"
    script = f'''
set foundIt to false
set sessionCount to 0
set seenTTYs to ""
tell application "iTerm2"
    set winCount to count of windows
    repeat with wi from 1 to winCount
        set tabCount to count of tabs of window wi
        repeat with ti from 1 to tabCount
            set sesCount to count of sessions of tab ti of window wi
            repeat with si from 1 to sesCount
                set sessionCount to sessionCount + 1
                set sessionTty to ""
                try
                    set sessionTty to tty of session si of tab ti of window wi
                    set seenTTYs to seenTTYs & sessionTty & "|"
                end try
                if sessionTty contains "{tty}" then
                    set foundIt to true
                    -- capture references before reordering (index shifts after set index)
                    set theWin to window wi
                    set theTab to tab ti of theWin
                    set theSes to session si of theTab
                    set index of theWin to 1
                    -- NOT "set current tab of theWin to theTab" — that raises
                    -- "AppleEvent handler failed (-10000)" on this iTerm2
                    -- version (reproduced directly via osascript). Selecting
                    -- the session already switches to its parent tab per
                    -- iTerm2's own scripting dictionary, so the explicit
                    -- current-tab assignment was both redundant and broken.
                    tell theSes to select
                    activate
                    return "ok|sessions=" & sessionCount & "|ttys=" & seenTTYs
                end if
            end repeat
        end repeat
    end repeat
end tell
if foundIt then
    return "ok|sessions=" & sessionCount & "|ttys=" & seenTTYs
end if
return "not_found|sessions=" & sessionCount & "|ttys=" & seenTTYs
'''
    try:
        result = subprocess.run(
            ["osascript", "-e", script], capture_output=True, text=True, timeout=4
        )
        success = result.returncode == 0 and "ok" in result.stdout
        return {
            "success": success,
            "returncode": result.returncode,
            "stdout": result.stdout.strip(),
            "stderr": result.stderr.strip(),
            "tty": tty_dev,
        }
    except Exception as exc:
        return {
            "success": False,
            "returncode": -1,
            "stdout": "",
            "stderr": str(exc),
            "tty": tty_dev,
        }


@app.post("/agents/{name}/focus")
def focus_agent_terminal(name: str):
    """Bring the agent's iTerm2 window/tab/session to the foreground.

    Wake-via-vortexia fallback: if no live session is found AND the agent is
    both inactive and opted into wake-enabled, open a fresh iTerm2 window
    running `las claude` in its directory instead of just reporting "not
    found", and mark it active again. No permission flag is added: the
    session runs in whatever mode the user's own Claude settings choose. Both flags must
    be set (see set_inactive/set_wake_enabled) — this must never fire for an
    agent that merely doesn't have iTerm2 open right now for some unrelated
    reason.
    """
    registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    path = registry[name].get("path", "")
    ttys = _find_all_claude_ttys(path)
    print(f"[focus] agent={name} path={path} ttys={ttys}", flush=True)
    for tty in ttys:
        result = _focus_via_iterm(tty)
        print(f"[focus]   tty={tty} success={result['success']} stdout={result['stdout']!r}", flush=True)
        if result["success"]:
            return {"ok": True, "focused": True, "woke": False, "tty": result["tty"], "ttys_found": len(ttys)}

    with _inactive_lock:
        is_inactive = name in load_json(INACTIVE_FILE, [])
    with _wake_enabled_lock:
        wake_enabled = name in load_json(WAKE_ENABLED_FILE, [])
    if not ttys and is_inactive and wake_enabled and path:
        shell_cmd = f"cd {shlex.quote(path)} && las claude"
        result = _open_iterm_window(shell_cmd)
        if result.returncode == 0:
            with _inactive_lock:
                inactive = load_json(INACTIVE_FILE, [])
                if name in inactive:
                    inactive.remove(name)
                    save_json(INACTIVE_FILE, inactive)
            print(f"[focus] agent={name} woke via vortexia (opened new iTerm2 window)", flush=True)
            return {"ok": True, "focused": False, "woke": True, "tty": "new window", "ttys_found": 0}
        print(f"[focus] agent={name} wake failed: {result.stderr.strip()}", flush=True)

    return {"ok": True, "focused": False, "woke": False, "tty": ttys[0] if ttys else "not found", "ttys_found": len(ttys)}


@app.get("/debug/iterm_ttys")
def debug_iterm_ttys():
    """List all TTYs currently known to iTerm2 via AppleScript."""
    # `result` shadows AppleScript's own implicit `result` variable (holds
    # the value of the last executed statement) — using it as a normal list
    # broke `set end of result to ...` with "Can't set end of ... (-10006)",
    # reproduced directly via osascript. Renamed to `ttyList`.
    script = """
set ttyList to {}
tell application "iTerm2"
    repeat with w in windows
        repeat with t in tabs of w
            repeat with s in sessions of t
                set end of ttyList to (tty of s)
            end repeat
        end repeat
    end repeat
end tell
return ttyList
"""
    out = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=5)
    raw = out.stdout.strip()
    ttys = [t.strip() for t in raw.split(",") if t.strip()]
    return {"iterm_ttys": ttys, "count": len(ttys)}


def _open_iterm_window(shell_cmd: str) -> subprocess.CompletedProcess:
    """Open a new iTerm2 window running `shell_cmd`, then drop into an
    interactive login shell so the window stays open after it exits. Shared
    by open_terminal and focus_agent_terminal's wake-via-vortexia fallback —
    same osascript both callers used to build independently."""
    user_shell = os.environ.get("SHELL", "/bin/zsh")
    script = (
        'tell application "iTerm2"\n'
        f'    create window with default profile command "{user_shell} -l -c \'{shell_cmd}; exec {user_shell} -l\'"\n'
        'end tell'
    )
    return subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=10)


@app.post("/agents/{name}/terminal")
def open_terminal(name: str, body: TerminalRequest):
    """Open a new iTerm2 window running claude in the agent's directory."""
    registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    path = registry[name].get("path", "")
    if body.resume:
        shell_cmd = f"cd {shlex.quote(path)} && las claude --resume"
    elif body.bare:
        shell_cmd = f"cd {shlex.quote(path)}"
    else:
        # `las claude`, not bare `claude`: adds the channel flag so the session
        # receives its mailbox live (cli/commands/bridge.py, docs/adr/0004).
        claude_cmd = f"las claude --model {body.model_id}" if body.model_id else "las claude"
        shell_cmd = f"cd {shlex.quote(path)} && {claude_cmd}"
    result = _open_iterm_window(shell_cmd)
    if result.returncode != 0:
        raise HTTPException(status_code=500, detail=f"osascript error: {result.stderr.strip()}")
    return {"ok": True, "model": body.model}


@app.get("/agents/{name}/ttys")
def get_agent_ttys(name: str):
    registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    path = registry[name].get("path", "")
    return {"ttys": _find_all_claude_ttys(path)}


class TtyWriteRequest(BaseModel):
    text: str = Field(max_length=10000)
    tty:  Optional[str] = None  # write to this one TTY only; omit to write to all found


@app.post("/agents/{name}/tty-write")
def write_to_tty(name: str, body: TtyWriteRequest):
    """Type `text` directly into the agent's live iTerm2 session(s) — raw
    terminal injection via _inject_via_iterm, NOT vortexia messaging. This is
    the mechanism the widget's Clear button used (typing a literal "/clear")
    before the inter-agent inject pipeline was migrated to vortexia; that
    migration only retired cross-agent *messaging*, not this local
    "type into my own linked terminal" action, which still works exactly as
    before (mac-only, via iTerm2 AppleScript).

    An agent can have more than one live terminal open at once (see
    _find_all_claude_ttys) — with no `tty` given, this writes to ALL of them.
    """
    registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    path = registry[name].get("path", "")
    ttys = [body.tty] if body.tty else _find_all_claude_ttys(path)
    results = [_inject_via_iterm(tty, body.text) for tty in ttys]
    written = [r["tty"] for r in results if r["success"]]
    return {"ok": True, "written": written, "ttys_found": len(ttys)}


def _resolve_targets(to: str, sessions: dict, *, session: str | None, all_sessions: bool, policy: dict) -> tuple[list, str, str | None]:
    """Which of `to`'s sessions a message goes to: (targets, mode, fallback_from).

    The sender's explicit choice wins (`session` / `all_sessions`; a choice
    nothing is connected for is a 404 — never a publish into a mailbox
    nobody will hold). Otherwise the recipient's own `sessions.target`
    applies — the same rule one level down: "default" is the agent mailbox
    (held by the last-used session), "all" fans out, a runtime or id picks
    one. A configured target that is not connected right now falls back to
    the agent mailbox (queued, never lost) and says so in `fallback_from`.
    """
    explicit = bool(session) or all_sessions
    selector = session or (TARGET_ALL if all_sessions else None) if explicit else policy["target"]
    if not selector or selector == TARGET_DEFAULT:
        return [], "direct", None
    if selector == TARGET_ALL:
        targets, mode = list(sessions.values()), "all-sessions"
    else:
        found = _resolve_session(sessions, selector)
        targets, mode = ([found] if found else []), "session"
    if targets:
        return targets, mode, None
    if explicit:
        detail = f"{to} has no connected sessions" if selector == TARGET_ALL else f"{to} has no connected session {selector!r}"
        raise HTTPException(status_code=404, detail=detail)
    return [], "direct", selector


def _kind_for(kind: str | None, target_session: dict, policy: dict) -> str | None:
    """The envelope kind for one target: the sender's, else "command" for a child that accepts nothing else."""
    if kind:
        return kind
    return KIND_COMMAND if accepts_only_commands(descriptor_for(policy, target_session.get("runtime", ""))) else None


def _route_send(*, to: str | None, scope: str | None, message: str, source: str, sender: str, session: str | None = None, all_sessions: bool = False, cc: bool = False, kind: str | None = None, via: str | None = None, audio: dict | None = None) -> dict:
    """Single delivery path for both /agents/send and the legacy
    /agents/{name}/inject — one implementation, two request shapes on top
    of it (DRY: this used to be duplicated between the two endpoints).

    Exactly one of `to` (point-to-point) or `scope` (broadcast, possibly
    multiple agents respond — see VortexRelayBridge._onLocalMessage's
    pickTargets in vortexia/src/vortex-relay/bridge.js) must be given; the
    caller validates that, not this function.

    - `to="Name"` — local registry lookup first (unqualified names only;
      "Name@env" always skips straight to vortex-relay, since a local
      registry entry can't be qualified). Falls back to a vortex-relay-direct
      publish (kind=vortex-relay-direct) to this environment's own gateway
      inbox when not found locally, or when explicitly qualified with
      "Name@env" to disambiguate a collision (two environments with an
      agent of the same name) — see resolveDirectoryName in
      vortexia/src/vortex-relay/directory.js.
    - `scope="free text"` — always goes through the gateway as a
      vortex-relay-intent envelope; there's no local-only equivalent of
      scope/embedding-based matching outside the bridge, so this mode
      requires VORTEXIA_ENV_NAME regardless of whether the eventual
      match(es) turn out to be local or remote. Zero, one, or several
      agents may reply — each reply is just a normal message back to the
      sender, no separate fan-in mechanism.

    Delivery is fire-and-forget in every case: a vortex-relay-direct send to
    an unresolvable name comes back as an async `vortex-relay-direct-error`
    reply to the sender, not a synchronous failure here — this can't tell
    "wrong name" apart from "right name, recipient just hasn't polled yet"
    any more than a local send ever could.

    Vortex-relay-direct/intent publishes are non-retained (unlike the local
    case): the gateway is a live, always-connected process supervised by
    launchd, not a session that polls later (see
    docs/adr/0002-service-persistence-and-logging.md) — and unlike
    `las agent listen`/poll_inbox, nothing on the bridge side clears a
    retained flag on receipt, so a retained publish here would replay into
    the bridge on every vortexia restart.

    Returns {ok, injected, mode: "direct"|"scope", relayed}. Raises
    HTTPException on a configuration error (no `to`/`scope` resolution
    possible without vortex-relay).
    """
    ts = int(time.time() * 1000)
    env_name = os.environ.get("VORTEXIA_ENV_NAME")

    if scope:
        if not env_name:
            raise HTTPException(status_code=400, detail="scope broadcast requires vortex-relay to be configured (VORTEXIA_ENV_NAME)")
        envelope = {"from": sender, "intent": scope, "text": message, "kind": "vortex-relay-intent", "ts": ts}
        delivered = _vortexia_publish(vx.inbox_topic(f"{env_name}-gateway"), envelope, retain=False)
        return {"ok": True, "injected": delivered, "mode": "scope", "relayed": True}

    registry = load_json(REGISTRY_FILE, {})
    if "@" not in to and to in registry:
        envelope = {"from": sender, "to": to, "source": source, "text": message, "ts": ts, **({"kind": kind} if kind else {}), **({"via": via} if via else {}), **({"audio": audio} if audio else {})}
        policy = sessions_config(_agent_config(to, registry))
        with _sessions_lock:
            sessions = _load_sessions(to)
        targets, mode, fallback_from = _resolve_targets(to, sessions, session=session, all_sessions=all_sessions, policy=policy)
        if targets:
            # Each session has its own mailbox topic (see the sessions endpoints
            # above). A child that only understands commands (the shell) is
            # handed the text AS a command — that is what choosing it means.
            delivered = all(
                _vortexia_publish(vx.session_inbox_topic(to, s["sid"]), {**envelope, "session": s["sid"], **({"kind": k} if (k := _kind_for(kind, s, policy)) else {})}, retain=False)
                for s in targets
            )
        else:
            # Not retained: the broker's mailbox for `to` queues it if nobody is
            # connected as its consumer (see _vortexia_publish). The DEFAULT
            # session's bridge holds that mailbox (sessions above).
            delivered = _vortexia_publish(vx.inbox_topic(to), envelope, retain=False)
        # For the record: the default session (usually the intelligent one)
        # gets a copy of what went to another child — a cc, never something
        # to act on (the bridge's sinks and the las-agent skill treat kind
        # "cc" as informational).
        default_sid = _default_sid(sessions)
        cc_sent = False
        if targets and (cc or policy["cc_default"]) and all(s["sid"] != default_sid for s in targets):
            went_to = ", ".join(sorted({s.get("runtime", "?") for s in targets}))
            cc_sent = _vortexia_publish(vx.inbox_topic(to), {**envelope, "kind": "cc", "text": f"[cc → {went_to}] {message}"}, retain=False)

        # ── structured inject log (local delivery only — a vortex-relayed `to`
        # has no local registry entry, so no session/ dir to log into) ──
        path = registry.get(to, {}).get("path", "")
        log_path = Path(path) / "session" / "inject.log"
        if log_path.parent.exists():
            ts_full = datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
            preview = message[:60].replace("\n", " ") + ("…" if len(message) > 60 else "")
            status  = "OK" if delivered else "FAIL(vortexia unreachable)"
            try:
                with open(log_path, "a") as f:
                    f.write(f"[{ts_full}] name={to} source={source} from={sender} via=vortexia status={status} msg={preview!r}\n")
            except OSError as exc:
                # The message is already published: a log that can't be
                # written must not turn a delivered send into a 500 (which a
                # caller would retry — and deliver twice).
                logger.warning("inject.log write failed for %s: %s", to, exc)

        # What the recipient has open, so a sender that did not pick a session
        # learns there was a choice (`las agent send` prints it when > 1).
        return {"ok": True, "injected": delivered, "mode": mode, "relayed": False, "targets": [s["sid"] for s in targets], "fallback_from": fallback_from, "cc": bool(cc_sent),
                "sessions": _session_summaries(to, sessions, policy)}

    if not env_name:
        raise HTTPException(status_code=404, detail="Agent not found (and vortex-relay not configured on this machine)")
    if (refusal := _machine_refusal(sender, to)):
        raise HTTPException(status_code=403, detail=refusal)
    envelope = {"from": sender, "to": to, "source": source, "text": message, "kind": "vortex-relay-direct", "ts": ts}
    delivered, rejection, notice = _relay_direct_send(env_name, envelope)
    if rejection:
        # The gateway resolves the name before routing and answers a miss
        # straight away — say so now instead of a "sent" that never lands.
        raise HTTPException(status_code=404, detail=f"vortex-relay rejected {to!r}: {rejection}")
    return {"ok": True, "injected": delivered, "mode": "direct", "relayed": True, **({"notice": notice} if notice else {})}


# ── trusted machines (docs/adr/0011): one invitation code, and which agent talks with which ──────────────

import machines as _machines
_machine_rules = _machines.RuleStore(DATA_DIR / "machine-rules.json", load_json, save_json)
_machine_control = _machines.Control(_vortexia_mqtt_port, _machine_rules, logger)
threading.Thread(target=_machine_control.start, daemon=True).start()
VXPAIR_RE = re.compile(r"vxpair:1\?[^\s\"'`<>]+")


def _loopback_only(request: Request) -> None:
    host = request.client.host if request.client else ""
    if host not in ("127.0.0.1", "::1", "localhost", "testclient"):
        raise HTTPException(403, "only this computer manages its trusted computers")


def _me() -> dict:
    from cli.commands.pair import my_code
    code = my_code() or ""
    _, name, pk = (code.split(":") + ["", "", ""])[:3]
    return {"name": name or os.environ.get("VORTEXIA_ENV_NAME", ""), "fingerprint": _machines_fingerprint(pk)}


def _need_identity() -> None:
    """Inviting or joining needs this computer to be someone: vortexia's VORTEXIA_ENV_NAME and its Nostr key
    (vortexia/vortexia.env). Without them vortexia runs in single-Mac mode and never answers a pairing request —
    which used to surface as "it needs its update" after 45 s (Javier, 2026-12-21)."""
    if not _me()["name"]:
        raise HTTPException(409, "this computer has no society identity yet: give it a name and a key in "
                                 "vortexia/vortexia.env (see vortexia.env.example), restart vortexia (las restart), and try again")


def _machines_fingerprint(pk: str) -> str:
    return "·".join(pk[i:i + 4].upper() for i in range(0, 16, 4)) if len(pk) >= 16 else ""


def _parse_invite(text: str) -> dict:
    """What a pasted invitation says, before joining: whose machine, its fingerprint, until when."""
    m = VXPAIR_RE.search(text or "")
    if not m:
        raise HTTPException(400, "that is not an invitation code — it starts with vxpair:1?")
    q = urllib.parse.parse_qs(m.group(0).split("?", 1)[1])
    one = lambda k: (q.get(k) or [""])[0]
    if one("role") != "env":
        raise HTTPException(400, "that code is for pairing a phone, not a computer")
    # `a`: the agent an agent's link (ADR 0012) is for; vortexia ignores it, LAS strips it before handing the code on
    agent = one("a").strip()
    uri = re.sub(r"&a=[^&]*", "", m.group(0))
    return {"uri": uri, "name": one("env"), "fingerprint": _machines_fingerprint(one("pk")), "agent": agent}


def _remote_agents(env: str) -> list[str]:
    return sorted({e["agentName"] for e in _relay_directory() if isinstance(e, dict) and e.get("envName") == env and e.get("agentName")}, key=str.casefold)


def _rules_for(env: str) -> list[dict]:
    """vortexia's copy is the one it enforces (ADR 0011 §3); LAS's own only for a vortexia that doesn't keep rules yet."""
    for f in _machine_control.machines():
        if f.get("envName") == env and isinstance(f.get("rules"), list):
            return _machines.clean_rules(f["rules"])
    return _machine_rules.rules(env)


def _machine_view(f: dict) -> dict:
    env = f.get("envName", "")
    rules = _rules_for(env)
    return {"name": env, "label": f.get("label") or env, "addedAt": f.get("addedAt"), "lastSeen": f.get("lastSeen"), "fingerprint": f.get("fingerprint") or "",
            "rules": rules, "everyone": rules == _machines.EVERYONE, "summary": _machines.describe(rules), "agents": _remote_agents(env)}


@app.get("/machines")
def list_machines(request: Request):
    """This computer, its trusted computers with the rules of each, the template for new ones, live invitations."""
    _loopback_only(request)
    _machine_control.start()
    return {"me": _me(), "machines": [_machine_view(f) for f in _machine_control.machines()],
            "defaults": _machine_rules.defaults(), "local_agents": sorted(load_json(REGISTRY_FILE, {}), key=str.casefold),
            "invites": [{"sessionId": k, **v} for k, v in _machine_rules.invites().items()]}


class MachineRules(BaseModel):
    rules: list[dict] = []


class InviteRequest(BaseModel):
    rules: Optional[list[dict]] = None   # None: this machine's template (defaults)
    label: str = ""
    agent: str = ""   # an agent's link (ADR 0012): this agent, with whoever joins


class JoinRequest(BaseModel):
    code: str
    rules: Optional[list[dict]] = None
    agent: Optional[str] = None   # where the link is pasted: this agent (None: the whole computer)


@app.post("/machines/invite")
def invite_machine(body: InviteRequest, request: Request):
    """A single-use code to send by chat; the computer that enters it joins (ADR 0011 §1)."""
    _loopback_only(request)
    _need_identity()
    agent = body.agent.strip()
    if agent and agent not in load_json(REGISTRY_FILE, {}):
        raise HTTPException(404, f"no agent named {agent!r} here")
    rules = (_machines.clean_rules(body.rules) if body.rules is not None
             else [{"local": agent, "remote": _machines.ANY}] if agent else _machine_rules.defaults())
    # an agent's link adds to what a computer already had (vortexia ≥ 9ac3ac7 sums them; older ones replace, and
    # LAS's own sum in machines.Control._on_pair_event puts it right — summing twice is harmless)
    res = _machine_control.request(_machines.PAIR_START, {"role": "env", "label": body.label[:64], "ttlMs": _machines.INVITE_TTL_MS, "autoAccept": True, "rules": rules,
                                                          **({"rulesMode": "merge"} if agent else {})})
    if not res:
        raise HTTPException(503, "vortexia did not answer — is it running? (las status)")
    if not res.get("ok"):
        raise HTTPException(409, f"vortexia: {res.get('error') or 'could not make an invitation'}")
    before = {f.get("envName"): _rules_for(f.get("envName")) for f in _machine_control.machines()} if agent else None
    _machine_rules.remember_invite(res["sessionId"], rules, int(res.get("expiresAt") or 0), agent, before)
    code = res["uri"] + ("&a=" + urllib.parse.quote(agent, safe="") if agent else "")
    return {"code": code, "agent": agent or None, "expiresAt": res.get("expiresAt"), "sessionId": res["sessionId"], "rules": rules, "summary": _machines.describe(rules)}


@app.delete("/machines/invites/{session_id}")
def cancel_invite(session_id: str, request: Request):
    _loopback_only(request)
    _machine_control.request(_machines.PAIR_CANCEL, {"sessionId": session_id}, 3.0)
    _machine_rules.drop_invite(session_id)
    return {"ok": True}


@app.post("/machines/peek")
def peek_invite(body: JoinRequest, request: Request):
    _loopback_only(request)
    info = _parse_invite(body.code)
    return {"name": info["name"], "fingerprint": info["fingerprint"], "known": any(f.get("envName") == info["name"] for f in _machine_control.machines())}


@app.post("/machines/join")
def join_machine(body: JoinRequest, request: Request):
    """Join the computer that sent this code. This side's rules for it: the ones given, else the template."""
    _loopback_only(request)
    _need_identity()
    info = _parse_invite(body.code)
    here = (body.agent or "").strip() or None
    if here and here not in load_json(REGISTRY_FILE, {}):
        raise HTTPException(404, f"no agent named {here!r} here")
    them = info["agent"]
    if them and info["name"] == _me()["name"]:
        # a link from this same computer: no pairing, the two agents simply become friends
        if not here:
            return {"ok": True, "name": info["name"], "state": "here", "agent": them, "friend": None, "summary": f"{them} is on this computer"}
        if here == them:
            raise HTTPException(422, "that is this agent's own link")
        _link_friend(here, them, True)
        return {"ok": True, "name": info["name"], "state": "here", "agent": them, "friend": them, "summary": f"{here} ↔ {them}"}
    if them and body.rules is None:
        # an agent's link: this side adds one conversation (here or anyone ↔ that agent) to what it had with that computer
        known = any(f.get("envName") == info["name"] for f in _machine_control.machines())
        rules = _machines.merge_rules(_rules_for(info["name"]) if known else [], [{"local": here or _machines.ANY, "remote": them}])
    else:
        rules = _machines.clean_rules(body.rules) if body.rules is not None else _machine_rules.defaults()
    res = _machine_control.request(_machines.PAIR_REDEEM, {"uri": info["uri"], "label": info["name"], "rules": rules,
                                                           **({"rulesMode": "merge"} if them else {})}, 45.0)
    if not res:
        raise HTTPException(503, "vortexia on this computer can't join with a code yet (it needs its update: las update)")
    if not res.get("ok"):
        raise HTTPException(409, f"{info['name']}: {res.get('error') or 'the invitation was refused'}")
    env = res.get("envName") or info["name"]
    _machine_rules.set_rules(env, rules)
    friend = None
    if them and here:
        friend = f"{them}@{env}"
        _link_friend(here, friend, True, trusted=True)
    # "waiting": the other computer is off; vortexia keeps trying (across restarts) and joins when it is back.
    return {"ok": True, "name": env, "state": res.get("state") or "paired", "rules": rules, "summary": _machines.describe(rules),
            "agent": them or None, "friend": friend}


@app.put("/machines/defaults")
def set_machine_defaults(body: MachineRules, request: Request):
    _loopback_only(request)
    return {"defaults": _machine_rules.set_defaults(body.rules)}


@app.put("/machines/{env}/rules")
def set_machine_rules(env: str, body: MachineRules, request: Request):
    """Which agent of this computer talks with which agent of `env` — this side's half of the agreement."""
    _loopback_only(request)
    if not any(f.get("envName") == env for f in _machine_control.machines()):
        raise HTTPException(404, f"{env} is not a trusted computer here")
    rules = _machines.clean_rules(body.rules)
    res = _machine_control.request(_machines.FRIENDS_RULES, {"envName": env, "rules": rules}, 4.0)
    if res is not None and not res.get("ok"):
        raise HTTPException(409, f"vortexia: {res.get('error') or 'could not save the rules'}")
    _machine_rules.set_rules(env, rules)
    if res is not None:   # vortexia keeps them now: wait for its list to say so, so the page shows what is enforced
        for _ in range(20):
            if _rules_for(env) == rules:
                break
            time.sleep(0.05)
    return {"name": env, "rules": rules, "everyone": rules == _machines.EVERYONE, "summary": _machines.describe(rules)}


@app.delete("/machines/{env}")
def remove_machine(env: str, request: Request):
    """Unpair: either side can, at once, without the other's help."""
    _loopback_only(request)
    res = _machine_control.request(_machines.FRIENDS_REVOKE, {"envName": env})
    if not res:
        raise HTTPException(503, "vortexia did not answer — is it running? (las status)")
    if not res.get("ok"):
        raise HTTPException(404, f"vortexia: {res.get('error') or 'unknown computer'}")
    _machine_rules.forget(env)
    return {"ok": True, "name": env}


def _machine_refusal(sender: str, to: str) -> str | None:
    """This side's rules for a send to `Name@env` (ADR 0011 §2): None = allowed, else why not."""
    remote, _, env = to.partition("@")
    env = env.split("/", 1)[0]
    if not env or not any(f.get("envName") == env for f in _machine_control.machines()):
        return None   # not a trusted computer (a phone, or a name vortex-relay resolves itself)
    local = sender.split("@", 1)[0]
    if _machines.allows(_rules_for(env), local, remote):
        return None
    return (f"this computer's rules for {env} don't let {local} talk with {remote} "
            f"(las machines allow {env} {local} {remote}, or the LAS page → settings → Trusted computers)")


RELAY_REJECT_WAIT_S = 1.5  # the gateway's name resolution is local: a rejection comes back in milliseconds


def _relay_direct_send(env_name: str, envelope: dict) -> tuple[bool, Optional[str], Optional[str]]:
    """Hand a direct envelope to this environment's vortex-relay gateway and
    watch the sender's inbox briefly for its answer: a vortex-relay-direct-error
    (not sent) or a vortex-relay-direct-notice (kept and sent, but that machine
    lists no such agent). Returns (published, rejection or None, notice or None)."""
    def is_answer(env: dict) -> bool:
        return env.get("kind") in ("vortex-relay-direct-error", "vortex-relay-direct-notice") and env.get("to") == envelope["to"]
    try:
        answer = vx.publish_watching(vx.inbox_topic(f"{env_name}-gateway"), envelope, vx.inbox_topic(envelope["from"]),
                                    is_answer, host="localhost", port=_vortexia_mqtt_port(), timeout=RELAY_REJECT_WAIT_S)
    except Exception as exc:
        logger.warning(f"[vortexia] relay send to {envelope['to']!r} failed (is vortexia running?): {exc}")
        return False, None, None
    if not answer:
        return True, None, None
    text = answer.get("text")
    return (True, None, text) if answer["kind"] == "vortex-relay-direct-notice" else (True, text, None)


@app.post("/agents/send")
def send_message(body: SendRequest):
    """Generic send: point-to-point (`to`) or scope broadcast (`scope`),
    local or cross-machine — see _route_send for the routing rules. This
    is the primitive `las agent send` calls; /agents/{name}/inject below
    is a thin backward-compatible wrapper over the same logic."""
    if bool(body.to) == bool(body.scope):
        raise HTTPException(status_code=422, detail="exactly one of `to` or `scope` must be set")
    sender = body.from_agent or body.source or "external"
    return _route_send(to=body.to, scope=body.scope, message=body.message, source=body.source, sender=sender, session=body.session, all_sessions=body.all_sessions, cc=body.cc, kind=body.kind, via=body.via, audio=body.audio.model_dump(exclude_none=True) if body.audio else None)


@app.post("/agents/{name}/inject")
def inject_message(name: str, body: InjectRequest):
    """Send a message to `name` over vortexia. Kept for existing callers
    (every agent's las-agent skill still says `las agent inject`) — thin
    wrapper over the same _route_send logic /agents/send uses, reshaped to
    inject's original response fields for backward compatibility."""
    sender = body.from_agent or body.source or "external"
    result = _route_send(to=name, scope=None, message=body.message, source=body.source, sender=sender)
    # inject's own response shape keeps the "federated" field name for
    # backward compatibility with existing callers — only _route_send's
    # internal field was renamed to "relayed".
    return {"ok": True, "injected": result["injected"], "queued": False, "via": "vortexia", "federated": result["relayed"]}


@app.post("/agents/{name}/vortexia/register")
def vortexia_register(name: str):
    """Called by the /las-agent skill at session start. Publishes a retained
    'online' presence payload for `name` on vortexia (las/agent/<name>/presence).

    This is a one-shot publish, not a persistent VortexiaClient.register()
    connection — a freshly-invoked `las` CLI process can't stay connected for
    the life of a Claude Code session, so there's no LWT here. Presence just
    reflects "was seen recently", not "is connected right now".
    """
    registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    ok = _vortexia_set_presence_online(name)
    # A session opened in an archived agent's folder (`las claude`, `las codex`…)
    # means it's in use again: back on the society tree. Otherwise its widget
    # reopens (the session chain brings it to this Space) while the agent stays
    # off every panel — on screen, missing from the global panel.
    with _archived_agents_lock:
        rows = load_json(ARCHIVED_AGENTS_FILE, [])
        kept = [a for a in rows if not (isinstance(a, dict) and a.get("name") == name)]
        if len(kept) != len(rows):
            save_json(ARCHIVED_AGENTS_FILE, kept)
            logger.info(f"[archive] {name}: a session started in it — back from the archive")
    return {"ok": True, "registered": ok, "via": "vortexia"}


@app.get("/agents/{name}/vortexia/poll")
def vortexia_poll(name: str, timeout: float = 2.0):
    """Drain `name`'s mailbox for up to `timeout` seconds and return whatever
    was queued. Called by the /las-agent skill at session start. Returns
    count 0 without draining when a live `las agent listen` holds the mailbox
    session (see _vortexia_poll_inbox)."""
    registry = load_json(REGISTRY_FILE, {})
    if name not in registry:
        raise HTTPException(status_code=404, detail="Agent not found")
    timeout = max(0.1, min(timeout, 10.0))
    messages = [_qualify_relayed_sender(m) for m in _vortexia_poll_inbox(name, timeout=timeout)]
    return {"count": len(messages), "messages": messages}


def _qualify_relayed_sender(envelope: dict) -> dict:
    """A message that crossed vortex-relay names its sender `Name@env` (same rule as
    bridge/src/envelope.js normalize): a bare name from another Mac can be this
    agent's own name, and would read — and be answered — as a self-send."""
    sender, env = envelope.get("from"), envelope.get("routedFrom")
    if isinstance(sender, str) and sender and "@" not in sender and isinstance(env, str) and env:
        return {**envelope, "from": f"{sender}@{env}"}
    return envelope


# ── agent mute ────────────────────────────────────────────────────────────────

def _all_muted() -> bool:
    with _muted_lock:
        return bool(load_json(MUTE_ALL_FILE, {}).get("on"))


@app.get("/mute-all")
def get_mute_all():
    return {"on": _all_muted()}


@app.post("/mute-all")
def mute_all():
    """Silence every agent on this machine: what is queued is dropped, and every
    widget stops the clip it is playing (`speak-stop` on the shared speak topic)."""
    with _muted_lock:
        save_json(MUTE_ALL_FILE, {"on": True})
    _vortexia_publish(SPEAK_TOPIC, {"id": f"speak-stop-{int(time.time() * 1000)}", "from": "queue",
                                    "source": "system", "kind": "speak-stop", "ts": int(time.time() * 1000)})
    return {"on": True}


@app.delete("/mute-all")
def unmute_all():
    with _muted_lock:
        save_json(MUTE_ALL_FILE, {"on": False})
    return {"on": False}


@app.post("/agents/{name}/mute")
def mute_agent(name: str):
    with _muted_lock:
        muted = load_json(MUTED_FILE, [])
        if name not in muted:
            muted.append(name)
            save_json(MUTED_FILE, muted)
    return {"ok": True, "muted": True, "name": name}


@app.delete("/agents/{name}/mute")
def unmute_agent(name: str):
    with _muted_lock:
        muted = load_json(MUTED_FILE, [])
        if name in muted:
            muted.remove(name)
            save_json(MUTED_FILE, muted)
    return {"ok": True, "muted": False, "name": name}


@app.get("/agents/{name}/muted")
def get_muted(name: str):
    with _muted_lock:
        muted = load_json(MUTED_FILE, [])
    return {"muted": name in muted, "name": name}


# ── agent inactive/active ──────────────────────────────────────────────────────
# "Inactive" marks an agent as put away — the widget's door button and
# `las agent deactivate` set this and close the widget; it does not touch the
# registry entry or kill any running Claude Code session, it's purely a
# visibility/status flag consulted by `las agents` (to list/filter) and by
# focus_agent_terminal's wake fallback below.

@app.post("/agents/{name}/inactive")
def set_inactive(name: str):
    with _inactive_lock:
        inactive = load_json(INACTIVE_FILE, [])
        if name not in inactive:
            inactive.append(name)
            save_json(INACTIVE_FILE, inactive)
    return {"ok": True, "inactive": True, "name": name}


@app.delete("/agents/{name}/inactive")
def clear_inactive(name: str):
    with _inactive_lock:
        inactive = load_json(INACTIVE_FILE, [])
        if name in inactive:
            inactive.remove(name)
            save_json(INACTIVE_FILE, inactive)
    return {"ok": True, "inactive": False, "name": name}


@app.get("/agents/{name}/inactive")
def get_inactive(name: str):
    with _inactive_lock:
        inactive = load_json(INACTIVE_FILE, [])
    return {"inactive": name in inactive, "name": name}


# ── wake-up via vortexia (opt-in per agent) ────────────────────────────────────
# When enabled, an inactive agent with no live terminal session gets woken up
# by focus_agent_terminal below instead of just reporting "not found": a new
# iTerm2 window is opened running `las claude` in
# its registered directory, and the agent is marked active again. Off by
# default — waking a session unattended is exactly the kind of thing that
# should require an explicit opt-in per agent.

@app.post("/agents/{name}/wake-enabled")
def set_wake_enabled(name: str):
    with _wake_enabled_lock:
        enabled = load_json(WAKE_ENABLED_FILE, [])
        if name not in enabled:
            enabled.append(name)
            save_json(WAKE_ENABLED_FILE, enabled)
    return {"ok": True, "wake_enabled": True, "name": name}


@app.delete("/agents/{name}/wake-enabled")
def clear_wake_enabled(name: str):
    with _wake_enabled_lock:
        enabled = load_json(WAKE_ENABLED_FILE, [])
        if name in enabled:
            enabled.remove(name)
            save_json(WAKE_ENABLED_FILE, enabled)
    return {"ok": True, "wake_enabled": False, "name": name}


@app.get("/agents/{name}/wake-enabled")
def get_wake_enabled(name: str):
    with _wake_enabled_lock:
        enabled = load_json(WAKE_ENABLED_FILE, [])
    return {"wake_enabled": name in enabled, "name": name}


# ── terminal link (drag-to-link via `las link`) ───────────────────────────────

@app.post("/agents/{name}/pin-tty")
def pin_tty(name: str, body: dict):
    """Store a TTY linked via `las link` for the widget to pick up."""
    tty = body.get("tty", "")
    if tty:
        with _pending_links_lock:
            _pending_links[name] = tty
    return {"ok": bool(tty), "tty": tty}


@app.get("/agents/{name}/pending-link")
def get_pending_link(name: str):
    """Return and clear the pending linked TTY for an agent (consumed once)."""
    from fastapi.responses import Response as FastResponse
    with _pending_links_lock:
        tty = _pending_links.pop(name, None)
    if tty:
        return {"tty": tty}
    return FastResponse(status_code=204)


# ── attribution ───────────────────────────────────────────────────────────────

@app.post("/attribution")
def record_attribution(entry: AttributionEntry):
    with _attribution_lock:
        log = load_json(ATTRIBUTION_FILE, [])
        log.append(entry.model_dump())
        save_json(ATTRIBUTION_FILE, log)
    return {"ok": True}


@app.get("/attribution")
def get_attribution(file: str = None, name: str = None):
    with _attribution_lock:
        log = load_json(ATTRIBUTION_FILE, [])
    if file:
        log = [e for e in log if e["file"] == file]
    if name:
        log = [e for e in log if e["name"] == name]
    return log


# ── widget ────────────────────────────────────────────────────────────────────

@app.get("/widget/{name}", response_class=HTMLResponse)
def widget(name: str):
    return f"""<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>{name}</title>
<style>
  * {{ margin: 0; padding: 0; box-sizing: border-box; }}
  body {{
    background: rgba(144,192,96,0.90);
    font-family: -apple-system, 'Helvetica Neue', Helvetica, sans-serif;
    width: 300px; height: 160px;
    display: flex; flex-direction: column;
    justify-content: center; align-items: flex-start;
    padding: 18px 24px;
    border-radius: 4px;
    overflow: hidden;
    user-select: none;
  }}
  .name {{
    font-size: 68px; font-weight: 900;
    color: #1a1a1a; line-height: 1;
    letter-spacing: -2px;
  }}
</style>
</head>
<body>
  <div class="name">{name}</div>
</body>
</html>"""


# ── The front door and short addresses ───────────────────────────────────────
# http://las.localhost → the society; http://las.localhost/dev-las → that agent's page.
# Port 80 is opened only by the launchd backend (LAS_FRONT_DOOR=1 in serve.sh), never by tests.
import front_door as _front_door

_front_open = False


def _open_front_door() -> None:
    global _front_open
    with _ports_lock:
        ports = load_json(PORTS_FILE, {})
        holder = ports.get(str(_front_door.FRONT_PORT))
        if holder and holder.get("app") != _front_door.APP:
            print(f"[front-door] port {_front_door.FRONT_PORT} belongs to {holder.get('app')} — using :8700", flush=True)
            return
    bound = _front_door.open_door(int(os.getenv("LAS_BACKEND_PORT") or 8700))
    if not bound:
        print(f"[front-door] port {_front_door.FRONT_PORT} unavailable — using http://{_front_door.HOST}:8700", flush=True)
        return
    _front_open = True
    with _ports_lock:
        ports = load_json(PORTS_FILE, {})
        ports[str(_front_door.FRONT_PORT)] = {"app": _front_door.APP, "local_agent": "LAS", "path": str(Path(__file__).resolve().parent),
                                             "claimed_at": datetime.now().isoformat()}
        save_json(PORTS_FILE, ports)
    print(f"[front-door] http://{_front_door.HOST} → :8700 ({', '.join(bound)})", flush=True)


if os.getenv("LAS_FRONT_DOOR") == "1":
    _open_front_door()


@app.get("/front")
def front_info():
    """The address to show a human: http://las.localhost, or with :8700 when port 80 isn't ours."""
    env = os.environ.get("VORTEXIA_ENV_NAME")
    return {"url": _front_door.base_url(_front_open, env), "front_door": _front_open or _front_door.installed(env),
            "machine_host": _front_door.machine_host(env)}


def _short_name(name: str) -> str:
    return urllib.parse.quote(name.lower().replace(" ", "-"))


def _one_address(request: Request, path: str) -> Optional[RedirectResponse]:
    """One page, one address: a tab opened at any other one (las.localhost:8700, /agents/<Name>/page/) is
    sent to the short one a human sees everywhere, https://las.<machine>/<agent>/. Only a browser's tab:
    iframes, scripts and the widget's own window keep asking where they are."""
    if request.headers.get("sec-fetch-dest") != "document" or "Electron/" in request.headers.get("user-agent", ""):
        return None
    here = request.headers.get("host", "")
    front = front_info()["url"]
    base = front if urllib.parse.urlsplit(front).netloc == here or _door_answers(front) else f"http://{here}"
    if urllib.parse.urlsplit(base).netloc == here and urllib.parse.unquote(path) == urllib.parse.unquote(request.url.path):
        return None
    query = f"?{request.url.query}" if request.url.query else ""
    return RedirectResponse(base + path + query, status_code=307, headers={"Cache-Control": "no-store"})


def _door_answers(url: str) -> bool:
    """Never send a tab to a door that is installed but down."""
    u = urllib.parse.urlsplit(url)
    try:
        socket.create_connection((u.hostname, u.port or (443 if u.scheme == "https" else 80)), timeout=0.3).close()
        return True
    except OSError:
        return False


@app.get("/", include_in_schema=False)
def front_page(request: Request):
    """https://las.<machine>/ is the society itself: the general LAS page, the phone app's too."""
    return _one_address(request, "/") or society_page()


def _agent_by_loose_name(key: str) -> str | None:
    norm = lambda s: re.sub(r"[^a-z0-9]", "", s.lower())
    names = list(load_json(REGISTRY_FILE, {}).keys())
    return next((n for n in names if n == key), None) or next((n for n in names if norm(n) == norm(key)), None)


# Registered last: every real route matches first. The page is served AT the short
# address (las.<machine>/dev-las/), so the address bar keeps what the human typed.
@app.get("/{short}", include_in_schema=False)
def front_agent(short: str):
    if not _agent_by_loose_name(short):
        raise HTTPException(404, f"no agent named {short} — the society is at /")
    return RedirectResponse(f"/{urllib.parse.quote(short)}/", status_code=307)


@app.get("/{short}/{rel:path}", include_in_schema=False)
def front_agent_page(short: str, request: Request, rel: str = ""):
    name = _agent_by_loose_name(short)
    if not name:
        raise HTTPException(404, f"no agent named {short} — the society is at /")
    return _one_address(request, f"/{_short_name(name)}/{rel}") or _page_response(name, rel, request)


# Started once everything above exists: started where tts_drainer is defined, the
# thread ran before helpers defined further down (_all_muted) and dropped every
# clip queued while the backend restarted (2026-12-17, twice).
threading.Thread(target=tts_drainer, daemon=True).start()
