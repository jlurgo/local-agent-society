"""`las lang [es|en|auto]` — the language LAS itself speaks on its general page.

The app's name never changes: it is Local Agent Society (LAS) in any language.
`auto` (the default) follows the voices: the language most agents here speak.
"""
from __future__ import annotations

import json

import click

from cli import society

CHOICES = {"es": "es-MX", "en": "en-US", "auto": "auto"}


@click.command("lang")
@click.argument("choice", required=False, type=click.Choice(sorted(CHOICES)))
def lang(choice):
    """Show or set LAS's own language: es, en, or auto (follow the agents' voices)."""
    f = society.SETTINGS_FILE
    try:
        settings = json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        settings = {}
    if choice:
        settings["locale"] = CHOICES[choice]
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")
    current = settings.get("locale") or "auto"
    click.echo(f"LAS speaks: {current}" + ("  (follows the agents' voices)" if current == "auto" else ""))
