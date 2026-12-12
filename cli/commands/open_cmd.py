"""`las open [AGENT]` — open a LAS page in the browser, once.

No argument: the general LAS page (https://las.<machine>/, every agent as a card).
An agent's name (loose: case and dashes don't count): that agent's page
(https://las.<machine>/<agent>), or the general page zoomed into it when it has
no page yet. Either way an open tab showing it is brought forward instead of a
second one (cli/browser.py).
"""
from __future__ import annotations

import json
import re
import urllib.parse
import urllib.request

import click

from cli import browser
from cli.commands.society import society_url

API = "http://127.0.0.1:8700"


def _key(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def _agents() -> list[dict]:
    try:
        with urllib.request.urlopen(f"{API}/society/state", timeout=2) as r:
            return json.load(r).get("agents") or []
    except Exception:
        return []


def target(agent: str | None) -> tuple[str, list[str]]:
    """(url to open, prefixes of a tab already showing it)."""
    if not agent:
        return society_url(), browser.prefixes("/$") + browser.prefixes("/society/")
    found = next((a for a in _agents() if a["name"] == agent), None) or \
        next((a for a in _agents() if _key(a["name"]) == _key(agent)), None)
    if not found:
        raise click.ClickException(f"no agent {agent!r} on this machine (las agent list)")
    name = found["name"]
    if not found.get("has_page"):
        return society_url(name), browser.prefixes("/$") + browser.prefixes("/society/")
    short = urllib.parse.quote(name.lower().replace(" ", "-"))
    match = browser.prefixes(f"/{short}/") + browser.prefixes(f"/{short}$") + \
        browser.prefixes(f"/agents/{urllib.parse.quote(name)}/page/")
    return f"{browser.front()}/{short}/", match


@click.command("open")
@click.argument("agent", required=False)
@click.option("--print", "print_only", is_flag=True, help="Print the address instead of opening it.")
def open_page(agent, print_only):
    """Open the general LAS page, or AGENT's page — reusing the tab already showing it."""
    url, match = target(agent)
    if print_only:
        click.echo(url)
        return
    how = browser.open_once(url, match)
    click.echo(f"{url}  ({'tab reused' if how == 'focused' else 'opened'})")
