"""`las lang [es|en|auto]` — the language LAS itself speaks: the general page,
the chrome of every agent page and card (buttons, dates, hints). The cards'
content, written by the agents, is never translated.

The app's name never changes: it is Local Agent Society (LAS) in any language.
`auto` (the default) follows the voices: the language most agents here speak
on the general page, each agent's own on its page. The pages' EN | ES switch
and `install.sh --lang` / `install.ps1 -Lang` write the same setting.
"""
from __future__ import annotations

import click

from cli import society

CHOICES = society.LANG_CHOICES


@click.command("lang")
@click.argument("choice", required=False, type=click.Choice(sorted(CHOICES)))
def lang(choice):
    """Show or set LAS's own language: es, en, or auto (follow the agents' voices)."""
    if choice:
        society.set_lang(choice)
    current = society.lang_setting()
    click.echo(f"LAS speaks: {current}" + ("  (follows the agents' voices)" if current == "auto" else ""))
