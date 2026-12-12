"""`las society` — open the society view: every agent of this Mac as a card in its
own color, the topics they work on, and a zoom into any one of them.

The view is served by the backend (GET /society/, cli/society_template.html),
so it needs the backend running; this command only opens the browser on it.
"""
from __future__ import annotations

import webbrowser
from urllib.parse import quote

import click

from cli import browser

SOCIETY_URL = browser.FRONT + "/society/"


def society_url(agent: str | None = None) -> str:
    """The view's URL, zoomed into `agent` when given (#/<name>)."""
    return SOCIETY_URL + (f"#/{quote(agent, safe='')}" if agent else "")


@click.command("society")
@click.argument("agent", required=False)
@click.option("--print", "print_only", is_flag=True, help="Print the URL instead of opening the browser.")
def society(agent, print_only):
    """Open the society view in the browser (optionally zoomed into AGENT)."""
    url = society_url(agent)
    if print_only:
        click.echo(url)
        return
    how = browser.open_once(url, browser.prefixes("/society/"))
    click.echo(f"{url}  ({'tab reused' if how == 'focused' else 'opened'})")
