"""Digest a backlog: an agent's voice messages that piled up are replaced by one.

While the user talks (the mic hold) or another agent speaks, an agent's clips
wait in the queue. When the hold lifts they used to play one after another —
ten of them, "turned it on", "turned it off", "turned it on again" — for as
long as they took, with no way to know when it would end. Now, once an agent
has `summarize_after` clips waiting (default 2: one still unplayed when the
next arrives — José, 2026-12-04: "hola, lo escuché" + "lo estoy procesando"
is already one too many) and the oldest has waited `summarize_wait_s`
(default 0), they are taken off the queue and the agent is asked, in its
mailbox, for ONE spoken message that says where things ended up.

Settings live in DATA_DIR/speech_settings.json, shared by every agent on the
machine (`las queue summarize`, the ⚙ of the global map). `summarize_after: 0`
turns the digest off.
"""
from __future__ import annotations

DEFAULTS = {"summarize_after": 2, "summarize_wait_s": 0}
LIMITS = {"summarize_after": (2, 50), "summarize_wait_s": (0, 3600)}


def clean_settings(raw: dict | None) -> dict:
    """The stored settings, every field present and in range (0 = off for summarize_after)."""
    out = dict(DEFAULTS)
    for key, (lo, hi) in LIMITS.items():
        value = (raw or {}).get(key)
        if value is None:
            continue
        try:
            value = int(value)
        except (TypeError, ValueError):
            continue
        if key == "summarize_after" and value <= 0:
            out[key] = 0
        else:
            out[key] = max(lo, min(hi, value))
    return out


def due(queue: list[dict], now: float, after: int, wait_s: float, skip: set[str] = frozenset()) -> dict[str, list[int]]:
    """{agent: indexes into queue} for each agent whose backlog must be digested."""
    if after <= 0:
        return {}
    by_name: dict[str, list[int]] = {}
    for i, item in enumerate(queue):
        name = item.get("name") or ""
        if name and name not in skip:
            by_name.setdefault(name, []).append(i)
    return {
        name: idx for name, idx in by_name.items()
        if len(idx) >= after and now - min(_ts(queue[i], now) for i in idx) >= wait_s
    }


def _ts(item: dict, now: float) -> float:
    ts = item.get("ts")
    return float(ts) if isinstance(ts, (int, float)) else now


def request_text(name: str, texts: list[str], wait_s: float) -> str:
    """What the agent is asked: one coherent message in place of its backlog."""
    lines = "\n".join(f"{n}. {t}" for n, t in enumerate(texts, 1))
    return (
        f"[speech queue] {len(texts)} of your voice messages piled up unplayed"
        + (f" for more than {int(wait_s)} s" if wait_s else "")
        + " (the user was talking, or other agents were speaking), so they were taken off the queue "
        "and will NOT be spoken. Replace them with ONE spoken message that summarizes them coherently, "
        "in your own language: where things stand NOW, not the story. Later messages correct earlier ones — "
        "if one said 'I think it is A' and a later one 'it was not A, it is B', say it is B, and mention A only "
        "if knowing it was tried matters to the user. If something was turned on and then off, say only how it "
        "ended up; drop steps a later message completed. It may run longer than one message, but it must stand on its own, "
        f"with a clear start and end. Send it with `las speak \"...\" --name {name}` the moment it is written "
        "and nothing else (no reply to this message). Never ask the user whether to speak it: the voice is how "
        "they hear before they read. If it piles up again, it comes back merged with the next ones; that is "
        "expected. First look at what other agents have queued (`las queue ls`): if your summary would only repeat them "
        f"(received, agreed), do not speak it — answer silently with `las speak --silent \"👍\" --name {name}` instead. "
        "Your queued messages, oldest first:\n" + lines
    )
