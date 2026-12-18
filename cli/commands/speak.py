import json
from pathlib import Path
import click
from cli import api
from cli.path_utils import agent_config_path, session_agent_dir


def _agent_json():
    d = session_agent_dir()
    p = agent_config_path(Path(d)) if d else None
    if p:
        try:
            return json.loads(p.read_text())
        except Exception:
            pass
    return {}


@click.command()
@click.argument("text")
@click.option("--name", default=None, help="Speaker label (default: from agent config or CLI)")
@click.option("--silent", is_flag=True, help="Show it in the chat only, never spoken (an emoji: 👍 👆 👎).")
def speak(text, name, silent):
    """Enqueue a TTS message — spoken by NAME's widget, in its own Kokoro voice (`tts_voice`).

    \b
      las speak "Listo, el backend responde."     # spoken, in its turn
      las speak --silent "👍"                     # chat only: agreeing with what is already queued
    """
    agent = _agent_json()
    name = name or agent.get("name", "CLI")
    if silent:
        api.post("/queue/react", {"text": text, "name": name})
        click.echo(f"Shown silently [{name}]: {text}")
        return
    api.post("/queue/speak", {"text": text, "name": name})
    click.echo(f"Queued [{name}]: {text}")
