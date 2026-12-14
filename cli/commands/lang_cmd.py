"""`las lang [es|en|auto]` — one switch for the language of the whole society:
the general page, the chrome of every agent page and card (buttons, dates,
hints), and every agent's voice. `es` / `en` move each agent's `locale` and
`tts_voice` to its voice for that language (cli/language_switch.py: picked once
per agent, same gender, unique on this machine, kept for the next switch), and
an agent with a live session is told to answer and speak in it from now on.
The cards' content, written by the agents in both languages, is never translated.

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
        changed = None
        try:
            import requests
            r = requests.post("http://localhost:8700/settings/lang", json={"lang": choice}, timeout=30)
            r.raise_for_status()
            changed = r.json().get("voices", [])
        except Exception:
            society.set_lang(choice)
            click.echo("The backend is not running: LAS's language is set, the agents' voices were not changed "
                       "(run `las lang` again once `las start` is up).")
        for c in changed or []:
            click.echo(f"  {c['agent']}: {c['tts_voice']} ({c['locale']})")
    current = society.lang_setting()
    click.echo(f"LAS speaks: {current}" + ("  (follows the agents' voices)" if current == "auto" else ""))
