"""The society view's pure pieces (GET /society/state, cli/society_template.html).

Topics: a session title may carry #tags ("Fix the mic #audio"). Each distinct
tag is a topic of the society, linked to every agent whose session titles
carry it — the cables of the society view. No declared field anywhere: the
title an agent gives its terminal is the whole source, so a topic appears
when work on it starts and is gone when the terminal closes.
"""
from __future__ import annotations

import re
from collections import Counter
from pathlib import Path

# A tag starts with a letter (so "#12" — an issue or PR number — is not a
# topic), then letters, digits, '-' or '_'; unicode letters count ("#diseño").
_TAG = re.compile(r"(?<![\w#])#([^\W\d_][\w-]*)", re.UNICODE)


def tags_in(title: str | None) -> list[str]:
    """The #tags of one title, lowercased, unique, in order of appearance, without the '#'."""
    out: list[str] = []
    for m in _TAG.finditer(title or ""):
        tag = m.group(1).rstrip("-_").lower()
        if tag and tag not in out:
            out.append(tag)
    return out


def topics_of(titles_by_agent: dict[str, list[str]]) -> list[dict]:
    """{agent: [session titles]} → [{tag, agents}] sorted by tag; each agent once per tag, sorted case-blind."""
    agents_by_tag: dict[str, set[str]] = {}
    for agent, titles in titles_by_agent.items():
        for title in titles:
            for tag in tags_in(title):
                agents_by_tag.setdefault(tag, set()).add(agent)
    return [{"tag": tag, "agents": sorted(agents, key=str.lower)} for tag, agents in sorted(agents_by_tag.items())]


def majority_locale(locales: list[str | None], default: str = "en-US") -> str:
    """The locale most agents speak (ties: the first seen) — the society page's own language."""
    seen = [loc for loc in locales if isinstance(loc, str) and loc]
    if not seen:
        return default
    counts = Counter(seen)
    return max(seen, key=lambda loc: (counts[loc], -seen.index(loc)))


# LAS's own language — the single source of truth for every label LAS itself
# draws (the general page, agent pages' chrome, cards' buttons and dates).
# Set with `las lang`, the pages' EN | ES switch (POST /settings/lang) or the
# installer's --lang; on `auto` (the default) the voices decide.
SETTINGS_FILE = Path.home() / ".las" / "settings.json"
LANG_CHOICES = {"es": "es-MX", "en": "en-US", "auto": "auto"}


def read_settings(settings_file: Path | None = None) -> dict:
    """~/.las/settings.json as a dict ({} if missing or unreadable)."""
    import json
    try:
        data = json.loads((settings_file or SETTINGS_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def lang_setting(settings_file: Path | None = None) -> str:
    """The stored locale ("es-MX", "en-US") or "auto" when nothing explicit is set."""
    chosen = read_settings(settings_file).get("locale")
    return chosen if isinstance(chosen, str) and chosen and chosen != "auto" else "auto"


def lang_choice(settings_file: Path | None = None) -> str:
    """The setting as `las lang` names it: "es", "en" or "auto"."""
    chosen = lang_setting(settings_file)
    return "auto" if chosen == "auto" else chosen.split("-")[0].lower()


def set_lang(choice: str, settings_file: Path | None = None) -> str:
    """Store `las lang CHOICE` (es | en | auto), keeping every other key. Returns the stored value."""
    import json
    import os
    if choice not in LANG_CHOICES:
        raise ValueError(f"lang must be one of {', '.join(sorted(LANG_CHOICES))}")
    f = settings_file or SETTINGS_FILE
    settings = read_settings(f)
    settings["locale"] = LANG_CHOICES[choice]
    f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_name(f.name + ".tmp")
    tmp.write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, f)
    return settings["locale"]


def live_page_setting(settings_file: Path | None = None) -> bool:
    """The machine-wide switch: do the agents' pages update themselves with every message? Off unless set."""
    return read_settings(settings_file).get("live_page") is True


def set_live_page(on: bool, settings_file: Path | None = None) -> bool:
    f = settings_file or SETTINGS_FILE
    settings = read_settings(f)
    settings["live_page"] = bool(on)
    _write_settings(settings, f)
    return settings["live_page"]


def live_page_on(cfg: dict | None, settings_file: Path | None = None) -> bool:
    """Is this agent's page live? Its own `live_page` (true/false) when it decided; else the machine's switch."""
    own = (cfg or {}).get("live_page")
    return own if isinstance(own, bool) else live_page_setting(settings_file)


def _write_settings(settings: dict, f: Path) -> None:
    import json
    import os
    f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_name(f.name + ".tmp")
    tmp.write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, f)


def las_pins(settings_file: Path | None = None) -> list[dict]:
    """Cards pinned to the LAS home page, first shown first: [{"agent": ..., "card": ...}]."""
    raw = read_settings(settings_file).get("las_pins")
    return [{"agent": p["agent"], "card": p["card"]} for p in raw or []
            if isinstance(p, dict) and isinstance(p.get("agent"), str) and isinstance(p.get("card"), str)]


def set_las_pin(agent: str, card: str, pinned: bool = True, settings_file: Path | None = None) -> list[dict]:
    """Pin (or unpin) one agent's card on the LAS home page; the newest pin goes first."""
    f = settings_file or SETTINGS_FILE
    settings = read_settings(f)
    pins = [p for p in las_pins(f) if (p["agent"], p["card"]) != (agent, card)]
    settings["las_pins"] = ([{"agent": agent, "card": card}] if pinned else []) + pins
    _write_settings(settings, f)
    return settings["las_pins"]


def top_agents(settings_file: Path | None = None) -> list[str]:
    """The agents the human wants always first on the LAS home page, in that order."""
    raw = read_settings(settings_file).get("top_agents")
    return [n for n in raw if isinstance(n, str)] if isinstance(raw, list) else []


def set_top_agent(agent: str, on: bool = True, settings_file: Path | None = None) -> list[str]:
    """Put one agent always first (or back in its place); one chosen later goes after the earlier ones."""
    f = settings_file or SETTINGS_FILE
    settings, was = read_settings(f), top_agents(f)
    settings["top_agents"] = (was if agent in was else [*was, agent]) if on else [n for n in was if n != agent]
    _write_settings(settings, f)
    return settings["top_agents"]


def las_locale(agent_locales: list[str | None], settings_file: Path | None = None) -> str:
    """The general page's language: `las lang es|en` wins; on `auto` the language most agents' voices speak."""
    chosen = lang_setting(settings_file)
    return chosen if chosen != "auto" else majority_locale(agent_locales)


def ui_locale(agent_locale: str | None, settings_file: Path | None = None) -> str:
    """The language of LAS's labels on one agent's page: `las lang es|en` wins; on `auto` the agent's own."""
    chosen = lang_setting(settings_file)
    if chosen != "auto":
        return chosen
    return agent_locale if isinstance(agent_locale, str) and agent_locale else "en-US"
