"""Trusted machines (docs/adr/0011): one invitation code, and which agent of mine talks with which agent of theirs.

LAS owns what a rule means, the defaults, and the UI/CLI. vortexia owns pairing, the friends store and (once it
ships) enforcement in vortex-relay; LAS drives it over the local broker's control topics (vortexia ADR 0001 §10)
and never edits vortexia's files. Until vortexia keeps the rules itself, they live here, and LAS checks them on its
own sends.

A rule is {"local": <agent here> | "*", "remote": <agent there> | "*"}: these two may exchange messages, both ways.
"""
from __future__ import annotations

import json
import threading
import time
import uuid
from pathlib import Path
from typing import Callable

ANY = "*"
EVERYONE = [{"local": ANY, "remote": ANY}]
FRIENDS_TOPIC = "vortex-relay/friends"
PAIR_PENDING_TOPIC = "vortexia/pair/pending"
PAIR_EVENTS_TOPIC = "vortexia/pair/events"
PAIR_START = "vortexia/control/pair/start"
PAIR_CANCEL = "vortexia/control/pair/cancel"
PAIR_DECIDE = "vortexia/control/pair/decide"
PAIR_REDEEM = "vortexia/control/pair/redeem"
FRIENDS_REVOKE = "vortexia/control/friends/revoke"
FRIENDS_RULES = "vortexia/control/friends/rules"
INVITE_TTL_MS = 24 * 3600 * 1000
NAME_MAX = 80


def clean_rule(rule) -> dict | None:
    """A rule as stored: both ends a non-empty name or "*"; anything else is dropped."""
    if not isinstance(rule, dict):
        return None
    local, remote = (str(rule.get(k, "")).strip() for k in ("local", "remote"))
    if not local or not remote or len(local) > NAME_MAX or len(remote) > NAME_MAX or "@" in local + remote:
        return None
    return {"local": local, "remote": remote}


def clean_rules(rules) -> list[dict]:
    """Deduplicated, in order; "everyone with everyone" swallows the rest."""
    out: list[dict] = []
    for r in rules if isinstance(rules, list) else []:
        c = clean_rule(r)
        if c and c not in out:
            out.append(c)
    return list(EVERYONE) if {"local": ANY, "remote": ANY} in out else out


def merge_rules(*lists) -> list[dict]:
    """Every rule of every list, once (a link adds a conversation to a computer, it never takes one away)."""
    return clean_rules([r for rules in lists for r in (rules or [])])


def _same(a: str, b: str) -> bool:
    return a == ANY or a.casefold() == b.casefold()


def allows(rules: list[dict], local: str, remote: str) -> bool:
    return any(_same(r["local"], local) and _same(r["remote"], remote) for r in rules)


def describe(rules: list[dict]) -> str:
    if rules == EVERYONE:
        return "everyone with everyone"
    if not rules:
        return "no one (linked, silent)"
    return ", ".join(f"{'anyone' if r['local'] == ANY else r['local']} ↔ {'anyone' if r['remote'] == ANY else r['remote']}" for r in rules)


class RuleStore:
    """data/machine-rules.json: {"machines": {env: [rules]}, "defaults": [rules], "invites": {sessionId: {...}}}.

    A friend machine with no entry is one that existed before rules did: everyone with everyone (ADR 0011 §2).
    """

    def __init__(self, path: Path, load_json: Callable, save_json: Callable):
        self.path, self._load, self._save = path, load_json, save_json
        self.lock = threading.Lock()

    def _read(self) -> dict:
        data = self._load(self.path, {})
        return data if isinstance(data, dict) else {}

    def rules(self, env: str) -> list[dict]:
        machines = self._read().get("machines", {})
        return clean_rules(machines[env]) if env in machines else list(EVERYONE)

    def has(self, env: str) -> bool:
        return env in self._read().get("machines", {})

    def set_rules(self, env: str, rules) -> list[dict]:
        with self.lock:
            data = self._read()
            data.setdefault("machines", {})[env] = clean_rules(rules)
            self._save(self.path, data)
            return data["machines"][env]

    def forget(self, env: str) -> None:
        with self.lock:
            data = self._read()
            if data.get("machines", {}).pop(env, None) is not None:
                self._save(self.path, data)

    def defaults(self) -> list[dict]:
        return clean_rules(self._read().get("defaults", []))

    def set_defaults(self, rules) -> list[dict]:
        with self.lock:
            data = self._read()
            data["defaults"] = clean_rules(rules)
            self._save(self.path, data)
            return data["defaults"]

    # An invitation remembers the rules it will start with, until it is used or expires.
    # An agent's link (ADR 0012) also keeps the rules every trusted computer had when it was made: one of them may
    # be the one that joins, and its new rules add to what it already had instead of replacing it.
    def remember_invite(self, session_id: str, rules, expires_at: int, agent: str = "", before: dict | None = None) -> None:
        with self.lock:
            data = self._read()
            invites = {k: v for k, v in data.get("invites", {}).items() if v.get("expiresAt", 0) > time.time() * 1000}
            invites[session_id] = {"rules": clean_rules(rules), "expiresAt": expires_at,
                                   **({"agent": agent, "before": {k: clean_rules(v) for k, v in (before or {}).items()}} if agent else {})}
            data["invites"] = invites
            self._save(self.path, data)

    def invite(self, session_id: str) -> dict | None:
        return self._read().get("invites", {}).get(session_id)

    def invites(self) -> dict:
        now = time.time() * 1000
        return {k: v for k, v in self._read().get("invites", {}).items() if v.get("expiresAt", 0) > now}

    def drop_invite(self, session_id: str) -> None:
        with self.lock:
            data = self._read()
            if data.get("invites", {}).pop(session_id, None) is not None:
                self._save(self.path, data)


class Control:
    """One long-lived MQTT client on the local broker: the friends list, pairing events, and request/answer on the
    control topics (`<topic>/result`, matched by id)."""

    def __init__(self, port: Callable[[], int], store: RuleStore, logger):
        self._port, self.store, self.log = port, store, logger
        self.friends: list[dict] = []
        self.pending: list[dict] = []
        self._answers: dict[str, dict] = {}
        self._waiting: dict[str, threading.Event] = {}
        self._client = None
        self._lock = threading.Lock()

    def start(self) -> None:
        with self._lock:
            if self._client is not None:
                return
            import paho.mqtt.client as mqtt
            c = mqtt.Client(client_id=f"las-machines-{uuid.uuid4().hex[:8]}", clean_session=True, protocol=mqtt.MQTTv311)
            topics = [(FRIENDS_TOPIC, 1), (PAIR_PENDING_TOPIC, 1), (PAIR_EVENTS_TOPIC, 1),
                      *((f"{t}/result", 1) for t in (PAIR_START, PAIR_CANCEL, PAIR_DECIDE, PAIR_REDEEM, FRIENDS_REVOKE, FRIENDS_RULES))]
            c.on_connect = lambda cl, *_a: cl.subscribe(topics)
            c.on_message = lambda _c, _u, msg: self._on(msg.topic, msg.payload)
            c.reconnect_delay_set(min_delay=1, max_delay=30)
            c.connect_async("localhost", self._port(), keepalive=30)
            c.loop_start()
            self._client = c

    def _on(self, topic: str, payload: bytes) -> None:
        try:
            data = json.loads(payload.decode("utf-8")) if payload else {}
        except (ValueError, UnicodeDecodeError):
            return
        if topic == FRIENDS_TOPIC:
            self.friends = [f for f in data.get("friends", []) if isinstance(f, dict)]
        elif topic == PAIR_PENDING_TOPIC:
            self.pending = [p for p in data.get("pending", []) if isinstance(p, dict)]
            self._accept_own_invites()
        elif topic == PAIR_EVENTS_TOPIC:
            self._on_pair_event(data)
        elif topic.endswith("/result") and isinstance(data.get("id"), str):
            ev = self._waiting.get(data["id"])
            if ev:
                self._answers[data["id"]] = data
                ev.set()

    def _accept_own_invites(self) -> None:
        """A computer joined with a code this machine made: the valid token is the consent (ADR 0011 §1)."""
        for p in self.pending:
            sid = p.get("sessionId")
            if p.get("role") == "env" and sid and self.store.invite(sid):
                threading.Thread(target=self.request, args=(PAIR_DECIDE, {"sessionId": sid, "accept": True}), daemon=True).start()

    def _on_pair_event(self, evt: dict) -> None:
        sid, env = evt.get("sessionId"), evt.get("envName")
        invite = sid and self.store.invite(sid)
        if not invite:
            return
        if evt.get("type") == "paired" and env:
            had = (invite.get("before") or {}).get(env)
            self.store.set_rules(env, merge_rules(had, invite["rules"]) if had is not None else invite["rules"])
            self.push_rules(env)
            self.log.info(f"[machines] {env} joined with an invitation: {describe(invite['rules'])}")
        if evt.get("type") in ("paired", "rejected", "expired", "cancelled"):
            self.store.drop_invite(sid)

    def request(self, topic: str, body: dict, timeout: float = 6.0) -> dict | None:
        """Publish {id, ...body} on a control topic and wait for its answer; None = vortexia didn't answer."""
        self.start()
        rid = uuid.uuid4().hex
        ev = threading.Event()
        self._waiting[rid] = ev
        try:
            import paho.mqtt.publish as pub
            pub.single(topic, payload=json.dumps({"id": rid, **body}), qos=1, hostname="localhost", port=self._port())
            ev.wait(timeout)
            return self._answers.pop(rid, None)
        except Exception as exc:
            self.log.warning(f"[machines] {topic}: {exc}")
            return None
        finally:
            self._waiting.pop(rid, None)

    def push_rules(self, env: str) -> None:
        """Hand the rules to vortexia, which enforces them once it serves friends/rules (ADR 0011 §3)."""
        threading.Thread(target=self.request, args=(FRIENDS_RULES, {"envName": env, "rules": self.store.rules(env)}, 3.0), daemon=True).start()

    def machines(self) -> list[dict]:
        return [f for f in self.friends if f.get("role") == "env" and not f.get("revokedAt")]
