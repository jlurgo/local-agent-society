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


# LAS's own language (the general page, its labels): set with `las lang`, else the voices decide.
SETTINGS_FILE = Path.home() / ".las" / "settings.json"


def las_locale(agent_locales: list[str | None], settings_file: Path | None = None) -> str:
    """`las lang es|en` wins; on `auto` (the default) the language most agents' voices speak."""
    import json
    try:
        chosen = json.loads((settings_file or SETTINGS_FILE).read_text(encoding="utf-8")).get("locale")
    except (OSError, ValueError):
        chosen = None
    if isinstance(chosen, str) and chosen and chosen != "auto":
        return chosen
    return majority_locale(agent_locales)
