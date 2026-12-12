"""Neighbor machines: Macs/PCs in the same room, which go quiet together.

Two signals travel between them: `mic-hold` (the user's mic is open there —
everything here pauses) and `speaking` (an agent there is talking — nothing
NEW starts here until it ends; the two machines take turns, one voice at a
time across both).

When the user opens the mic on one machine, every machine listed as a
neighbor stops speaking too: a voice from the Mac across the desk ruins a
dictation as much as one from this Mac. The list is explicit (`las nearby add
uy-mac`) — a friend machine in another city must keep talking.

Transport is vortexia's env-to-env signal (fire-and-forget): this side
publishes `vortexia/env-signal/send` {"to": env, "signal": {...}}, the other
side receives `vortexia/env-signal/recv` {"from": env, "signal": {...}}. A hold
is renewed every few seconds while the mic is open and lapses on its own
(HOLD_TTL_S), so a lost "release" or a dead machine can't silence a neighbor
for good.
"""
from __future__ import annotations

import re
import threading
import time
from pathlib import Path

SEND_TOPIC = "vortexia/env-signal/send"
RECV_TOPIC = "vortexia/env-signal/recv"
MIC_HOLD = "mic-hold"
SPEAKING = "speaking"   # an agent of that machine is talking: don't start one here
SPEAKING_TTL_S = 45.0   # renewed every SPEAKING_RENEW_S while the clip plays
SPEAKING_RENEW_S = 15.0
HOLD_TTL_S = 30.0
ENV_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,62}$")


def valid_env(name: str) -> bool:
    return bool(ENV_RE.match(name or ""))


class NeighborList:
    """The neighbor env names, persisted as a JSON list."""

    def __init__(self, path: Path, load, save):
        self._path, self._load, self._save = path, load, save
        self._lock = threading.Lock()

    def all(self) -> list[str]:
        with self._lock:
            return sorted(set(self._load(self._path, [])))

    def add(self, env: str) -> list[str]:
        with self._lock:
            envs = set(self._load(self._path, []))
            envs.add(env)
            self._save(self._path, sorted(envs))
            return sorted(envs)

    def remove(self, env: str) -> list[str]:
        with self._lock:
            envs = set(self._load(self._path, []))
            envs.discard(env)
            self._save(self._path, sorted(envs))
            return sorted(envs)


class RemoteHolds:
    """Which neighbors hold the mic right now, each until its hold lapses."""

    def __init__(self, ttl_s: float = HOLD_TTL_S, clock=time.monotonic):
        self._until: dict[str, float] = {}
        self._since: dict[str, float] = {}
        self._ttl, self._clock = ttl_s, clock
        self._lock = threading.Lock()

    def record(self, env: str, holding: bool) -> None:
        with self._lock:
            now = self._clock()
            if holding:
                if self._until.get(env, 0) <= now:
                    self._since[env] = now
                self._until[env] = now + self._ttl
            else:
                self._until.pop(env, None)
                self._since.pop(env, None)

    def since(self, env: str) -> float | None:
        """When `env`'s current hold began (this clock), None if it holds nothing."""
        with self._lock:
            return self._since.get(env) if self._until.get(env, 0) > self._clock() else None

    def holders(self) -> list[str]:
        now = self._clock()
        with self._lock:
            return sorted(e for e, t in self._until.items() if t > now)

    def held(self) -> bool:
        return bool(self.holders())


def mic_hold_signal(holding: bool) -> dict:
    return {"type": MIC_HOLD, "holding": bool(holding)}


def parse_recv(payload: dict, neighbors: list[str]) -> tuple[str, bool] | None:
    """(env, holding) for a mic-hold from a neighbor; None for anything else."""
    if not isinstance(payload, dict):
        return None
    env, signal = payload.get("from"), payload.get("signal")
    if env not in neighbors or not isinstance(signal, dict) or signal.get("type") != MIC_HOLD:
        return None
    return env, bool(signal.get("holding"))


def speaking_signal(on: bool) -> dict:
    return {"type": SPEAKING, "on": bool(on)}


def parse_speaking(payload: dict, neighbors: list[str]) -> tuple[str, bool] | None:
    """(env, on) for a neighbor's speaking turn; None for anything else."""
    if not isinstance(payload, dict):
        return None
    env, signal = payload.get("from"), payload.get("signal")
    if env not in neighbors or not isinstance(signal, dict) or signal.get("type") != SPEAKING:
        return None
    return env, bool(signal.get("on"))


def floor_is_mine(own_env: str, claimed_at: float, rivals: dict[str, float | None]) -> bool:
    """May this machine play, having claimed the floor at `claimed_at`?

    `rivals` maps each neighbor speaking now to when its turn began (same
    clock). One that began before our claim has the floor: wait. Ones that
    began after it claimed at the same moment as us (each saw the other only
    after announcing): the lower env name goes first, so both sides agree.
    """
    for env, began in rivals.items():
        if began is None or began < claimed_at:
            return False
        if not own_env or env < own_env:
            return False
    return True
