"""One switch for the language of the whole society: `las lang es|en`.

LAS's own words (the pages' labels) and every agent's voice change together:
each agent keeps a voice per language in its .las-agent.json —

    "languages": {"es": {"locale": "es-MX", "tts_voice": "em_alex+am_onyx"},
                  "en": {"locale": "en-US", "tts_voice": "am_onyx"}}

— and `locale` / `tts_voice`, the keys everything else reads (widget, backend,
the agent itself at session start), always hold the active language's pair.
Switching saves the active pair under its language and loads the target's.

An agent that never had a voice in the target language gets one, chosen once
and kept from then on: the same gender as its voice now, unique among the
agents of this machine; from a Spanish blend with an English part
("em_alex+am_onyx") the English voice starts from that part ("am_onyx"), so
the agent still sounds like itself. English has 28 Kokoro voices and a
society may have more agents, so English pair blends (pin-only) widen the pool.

`auto` changes no agent: it only lets the pages follow the voices.
"""
from __future__ import annotations

from pathlib import Path

from cli import voice_catalog
from cli.agent_config import read_agent_config, write_agent_config

LANGS = ("es", "en")


def lang_of(locale: str | None) -> str:
    return (locale or "en").split("-")[0].lower()


def _parts(voice: str | None) -> list[str]:
    return [p for p in (voice or "").split("+") if p]


def _gender_ok(voice: str, gender: str) -> bool:
    return gender == "mixed" or voice_catalog.gender(voice) == gender


def pick_voice(current: str | None, target: str, used: set[str]) -> str | None:
    """A voice in `target` for an agent that speaks with `current` now: same gender, not in `used`."""
    pool = [v["name"] for v in voice_catalog.catalog() if lang_of(v["lang"]) == target]
    gender = voice_catalog.gender(current) if current else "mixed"
    free = [v for v in pool if v not in used and _gender_ok(v, gender)]
    if target == "en":
        # the English part(s) of a Spanish blend first, alone, then with one more voice
        own = [p for p in _parts(current) if lang_of(next((v["lang"] for v in voice_catalog.catalog() if v["name"] == p), "")) == "en"]
        for p in own:
            if p in free:
                return p
        for p in own:
            near = [v for v in free if p in _parts(v)]
            if near:
                return near[0]
    else:
        # Spanish: keep the English part of an English voice inside a Spanish blend ("am_onyx" → "em_alex+am_onyx")
        for p in _parts(current):
            near = [v for v in free if p in _parts(v)]
            if near:
                return near[0]
    singles = [v for v in free if "+" not in v]
    return (singles or free or [None])[0]


def _taken(target: str, configs) -> set[str]:
    """Voices already taken in `target`: those speaking it now, and those kept for it."""
    used = set()
    for cfg in configs:
        if lang_of(cfg.get("locale")) == target and cfg.get("tts_voice"):
            used.add(cfg["tts_voice"])
        kept = ((cfg.get("languages") or {}).get(target) or {}).get("tts_voice")
        if kept:
            used.add(kept)
    return used


def pairs(name: str, cfg: dict, files: dict[str, Path]) -> dict[str, dict]:
    """`name`'s voice in every language: {"es": {locale, tts_voice}, "en": {...}} — the active pair, the kept
    ones, and for a language it never spoke the voice `switch` would choose (not written: chosen the same way
    each time until a switch keeps it). The voice window reads this to speak each clip in the voice of the
    language its words are in, whatever the agent's language of the moment."""
    locale = voice_catalog.locale_of(cfg)
    voice = cfg.get("tts_voice") or voice_catalog.voice_of(name, cfg)[0]
    out = {k: {"locale": v.get("locale"), "tts_voice": v["tts_voice"]} for k, v in (cfg.get("languages") or {}).items()
           if isinstance(v, dict) and voice_catalog.find(v.get("tts_voice") or "")}
    out[lang_of(locale)] = {"locale": locale, "tts_voice": voice}
    others = None
    for target in LANGS:
        if target in out:
            continue
        if others is None:
            others = []
            for other, f in files.items():
                if other == name:
                    continue
                try:
                    c = read_agent_config(f, strict=True)
                except Exception:
                    continue
                if c:
                    others.append(c)
        new_voice = pick_voice(voice, target, _taken(target, others))
        if not new_voice:
            continue
        found = voice_catalog.find(new_voice) or {}
        out[target] = {"locale": found.get("lang") or ("es-ES" if target == "es" else "en-US"), "tts_voice": new_voice}
    return out


def switch(target: str, files: dict[str, Path]) -> list[dict]:
    """Put every agent in `files` ({name: .las-agent.json}) on `target` ("es" | "en").

    Returns one entry per agent whose language changed: {agent, locale, tts_voice, was}.
    """
    if target not in LANGS:
        return []
    configs = {}
    for name, f in sorted(files.items(), key=lambda kv: kv[0].lower()):
        try:
            configs[name] = (f, read_agent_config(f, strict=True))
        except Exception:
            continue
        if not configs[name][1]:
            del configs[name]
    used = _taken(target, (cfg for _, cfg in configs.values()))
    changed = []
    for name, (f, cfg) in configs.items():
        locale = voice_catalog.locale_of(cfg)
        now = lang_of(locale)
        languages = {k: dict(v) for k, v in (cfg.get("languages") or {}).items() if isinstance(v, dict)}
        voice = cfg.get("tts_voice") or voice_catalog.voice_of(name, cfg)[0]
        languages[now] = {"locale": locale, "tts_voice": voice}
        if now == target:
            if cfg.get("languages") != languages:
                write_agent_config(f, {**cfg, "languages": languages})
            continue
        kept = languages.get(target) or {}
        new_voice = kept.get("tts_voice") if voice_catalog.find(kept.get("tts_voice") or "") else None
        if not new_voice:
            new_voice = pick_voice(voice, target, used)
            if not new_voice:
                continue
            used.add(new_voice)
        found = voice_catalog.find(new_voice) or {}
        new_locale = kept.get("locale") or found.get("lang") or ("es-ES" if target == "es" else "en-US")
        languages[target] = {"locale": new_locale, "tts_voice": new_voice}
        write_agent_config(f, {**cfg, "locale": new_locale, "tts_voice": new_voice, "languages": languages})
        changed.append({"agent": name, "locale": new_locale, "tts_voice": new_voice, "was": voice})
    return changed
