"""`las page` — the agent's visual page: one HTML in its folder, next to the chat.

The agent writes the cards by hand (the craft is in the las-agent skill,
page-design.md). This command owns what must not depend on an agent's care:
the shared look in the agent's widget color, one card per subject, the dates,
the archive, and telling an open tab that something changed.

Files, all in the agent's folder and kept out of git (.git/info/exclude):
  communication.html           the page
  communication-archive.html   cards put away
  communication-files/         images and data the cards use, and stamp.js
"""
from __future__ import annotations

import html
import json
import re
import subprocess
import webbrowser
from datetime import datetime
from pathlib import Path

import click

from cli import society
from cli.path_utils import agent_config_path, find_nearest_agent_dir, session_agent_dir
from cli.surface import with_surface

TEMPLATE = Path(__file__).resolve().parents[1] / "page_template.html"
PAGE, ARCHIVE, FILES = "communication.html", "communication-archive.html", "communication-files"
# The names of its first day (2026-12-08): renamed wherever they are found.
OLD_NAMES = {"las-page.html": PAGE, "las-page-archive.html": ARCHIVE, "las-page-files": FILES}
DEFAULT_COLOR = "#3d5a80"
CARDS_MARK = "<!-- cards:"
TODO = "<!-- write this card -->"
_CARD = re.compile(r"<!-- card:(?P<id>[a-z0-9-]+) -->\n.*?<!-- /card:(?P=id) -->\n", re.S)
_ID = re.compile(r"[a-z0-9]+(-[a-z0-9]+)*")


def _now() -> str:
    return datetime.now().astimezone().isoformat(timespec="minutes")


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _write(path: Path, text: str) -> None:
    path.write_text(text, encoding="utf-8")


def on_color(color: str) -> str:
    """Black or white, whichever has more WCAG contrast on `color`."""
    def linear(c: float) -> float:
        return c / 12.92 if c <= .04045 else ((c + .055) / 1.055) ** 2.4
    r, g, b = (linear(int(color[i:i + 2], 16) / 255) for i in (1, 3, 5))
    lum = .2126 * r + .7152 * g + .0722 * b
    return "#000000" if (lum + .05) / .05 >= 1.05 / (lum + .05) else "#ffffff"


def _agent() -> tuple[Path, dict]:
    found = session_agent_dir()
    config = agent_config_path(found) if found else None
    if not config:
        raise click.ClickException("no .las-agent.json here — run this in an agent's folder.")
    return Path(found), json.loads(config.read_text(encoding="utf-8"))


def _render(config: dict, kind: str, archived: int) -> str:
    color = str(config.get("color") or "")
    color = color if re.fullmatch(r"#[0-9a-fA-F]{6}", color) else DEFAULT_COLOR
    # The cards' language is the agent's (<html lang>); LAS's own labels follow `las lang` (las-ui-lang).
    ui = society.ui_locale(config.get("locale"))
    es = ui.startswith("es")
    name = config.get("name") or "Agent"
    archive_word = "Archivo" if es else "Archive"
    values = {
        "lang": config.get("locale") or "en-US", "ui_lang": ui, "kind": kind, "archived": str(archived),
        "color": color, "on_color": on_color(color), "name": name,
        "title": f"{name}, {archive_word.lower()}" if kind == "archive" else name,
        "short": archive_word if kind == "archive" else ("Tarjeta compartida" if es else "Shared card") if kind == "card"
                 else config.get("short_description") or "",
        "long": "" if kind in ("archive", "card") else config.get("long_description") or "",
    }
    return re.sub(r"\{\{(\w+)\}\}", lambda m: html.escape(values[m[1]]), with_surface(_read(TEMPLATE)))


def _region(name: str) -> re.Pattern:
    return re.compile(rf"<!-- las:{name} .*?<!-- /las:{name} -->", re.S)


def _sync(folder: Path, config: dict) -> None:
    """Both files get today's look and color; what the agent wrote is not touched."""
    archive = folder / ARCHIVE
    archived = len(_cards(_read(archive))) if archive.exists() else 0
    for path, kind in ((folder / PAGE, "page"), (archive, "archive")):
        if not path.exists():
            continue
        text, fresh = _read(path), _render(config, kind, archived)
        for name in ("head", "script"):
            block = _region(name).search(fresh)[0]
            text, n = _region(name).subn(lambda _m: block, text, count=1)
            if not n:
                raise click.ClickException(f"{path.name} lost its las:{name} markers — restore them from {TEMPLATE}.")
        if text != _read(path):
            _write(path, text)


def _exclude_from_git(folder: Path) -> None:
    """Cards are for the human at this screen: keep them out of the repo, without touching its .gitignore."""
    try:
        run = subprocess.run(["git", "-C", str(folder), "rev-parse", "--show-prefix", "--git-path", "info/exclude"], capture_output=True, text=True)
    except OSError:  # no git on this machine
        return
    if run.returncode:
        return
    prefix, git_path = run.stdout.split("\n")[:2]
    exclude = folder / git_path
    text = _read(exclude) if exclude.exists() else ""
    # Anchored to this folder: the repo may have a communication.html of its own elsewhere.
    missing = [p for p in (f"/{prefix}{n}" for n in (PAGE, ARCHIVE, FILES + "/")) if p not in text.splitlines()]
    if missing:
        exclude.parent.mkdir(parents=True, exist_ok=True)
        _write(exclude, text + ("" if not text or text.endswith("\n") else "\n") + "\n".join(missing) + "\n")


def _rename_old(folder: Path) -> None:
    if not (folder / "las-page.html").exists() or any((folder / new).exists() for new in OLD_NAMES.values()):
        return
    _exclude_from_git(folder)
    for old, new in OLD_NAMES.items():
        if (folder / old).exists():
            (folder / old).rename(folder / new)
    for name in (PAGE, ARCHIVE):
        if (folder / name).exists():
            _write(folder / name, _read(folder / name).replace("las-page-files/", FILES + "/"))
    click.echo(f"Renamed las-page.html to {PAGE}: give the human the new address.", err=True)


def _ensure(folder: Path | None = None) -> tuple[Path, dict, bool]:
    if folder is None:
        folder, config = _agent()
    else:
        config = json.loads(agent_config_path(folder).read_text(encoding="utf-8"))
    _rename_old(folder)
    if (folder / PAGE).exists() and "<!-- las:head " not in _read(folder / PAGE):
        raise click.ClickException(f"{folder / PAGE} was not made by `las page`. Rename it (communication-old.html), run this again, "
                                   "and move its live cards to the new one.")
    created = not (folder / PAGE).exists()
    if created:
        _exclude_from_git(folder)
        _write(folder / PAGE, _render(config, "page", 0))
    if not (folder / FILES / "stamp.js").exists():
        _stamp(folder, at=0)
    _sync(folder, config)
    return folder, config, created


def _stamp(folder: Path, card_id: str = "", title: str = "", at: float | None = None) -> None:
    """communication-files/stamp.js, which an open page polls: a new value offers the news (`las page done`, a card
    received). Written at 0 with the page, so the first news is news and the poll never 404s."""
    (folder / FILES).mkdir(exist_ok=True)
    stamp = {"at": datetime.now().timestamp() if at is None else at, "id": card_id, "title": title}
    _write(folder / FILES / "stamp.js", f"lasStamp({json.dumps(stamp, ensure_ascii=False)})\n")


def ensure_page(folder: Path) -> bool:
    """The agent's page in `folder`, made when missing — what `las page --no-open` does there. True = made now."""
    return _ensure(Path(folder))[2]


def _cards(text: str) -> list[dict]:
    out = []
    for m in _CARD.finditer(text):
        block = m[0]
        attr = {k: (re.search(rf'data-{k}="([^"]*)"', block) or [None, ""])[1] for k in ("created", "updated")}
        title = re.search(r"<h2[^>]*>(.*?)</h2>", block, re.S)
        # A bilingual title (data-l="es" / "en", page-design.md): LAS's language, else the first.
        if title and 'data-l="' in title[1]:
            lang = "es" if society.ui_locale(None).startswith("es") else "en"
            parts = dict(re.findall(r'<[^>]*data-l="(es|en)"[^>]*>(.*?)</', title[1], re.S))
            if parts:
                title = (None, parts.get(lang) or next(iter(parts.values())))
        start = text.count("\n", 0, m.start()) + 1
        out.append({"id": m["id"], "block": block, **attr, "start": start, "end": start + block.count("\n") - 1,
                    "title": html.unescape(re.sub(r"<[^>]+>", "", title[1])).strip() if title else m["id"]})
    return out


def _find(path: Path, card_id: str) -> dict | None:
    return next((c for c in _cards(_read(path)) if c["id"] == card_id), None) if path.exists() else None


def _insert(text: str, block: str) -> str:
    """By creation date, newest first: a restored card goes back to its place."""
    created = re.search(r'data-created="([^"]*)"', block)[1]
    for c in _cards(text):
        if datetime.fromisoformat(c["created"]) <= datetime.fromisoformat(created):
            return text.replace(c["block"], block + c["block"], 1)
    cards = _cards(text)
    if cards:
        return text.replace(cards[-1]["block"], cards[-1]["block"] + block, 1)
    at = text.index("\n", text.index(CARDS_MARK)) + 1
    return text[:at] + block + text[at:]


def _move(card: dict, source: Path, target: Path) -> None:
    _write(target, _insert(_read(target), card["block"]))   # written there before it leaves here
    _write(source, _read(source).replace(card["block"], "", 1))


def _where(path: Path, card: dict) -> str:
    return f"{path}:{card['start']}-{card['end']}"


from cli import browser



def page_url(folder: Path, card_id: str = "") -> str:
    """Served by the backend when it is up (the page's mic works there, and the
    browser remembers its permission); the file itself otherwise."""
    import urllib.parse
    import urllib.request
    anchor = f"#{card_id}" if card_id else ""
    config = agent_config_path(folder)
    name = json.loads(config.read_text(encoding="utf-8")).get("name") if config else None
    if name:
        url = f"{browser.front()}/{urllib.parse.quote(name.lower().replace(' ', '-'))}"   # the short address: las.<machine>/<agent>
        try:
            # asked at 127.0.0.1 (every OS resolves it); shown as las.localhost (every browser does)
            with urllib.request.urlopen(f"http://127.0.0.1:8700/agents/{urllib.parse.quote(name)}/page/", timeout=1.5) as res:
                if res.status == 200:
                    return url + anchor
        except Exception:
            pass
    return (folder / PAGE).as_uri() + anchor


def _open(path: Path, card_id: str = "") -> None:
    """One tab per page: an open one is brought forward (and moved to the card), never a second one."""
    import urllib.parse
    url = page_url(path.parent, card_id)
    config = agent_config_path(path.parent)
    name = json.loads(config.read_text(encoding="utf-8")).get("name") if config else ""
    match = browser.prefixes(f"/agents/{urllib.parse.quote(name)}/page/" if name else "/-none-/", (path.parent / PAGE).as_uri())
    if name:   # and at its short address, the one page_url gives: las.<machine>/<agent>/
        short = urllib.parse.quote(name.lower().replace(" ", "-"))
        match += browser.prefixes(f"/{short}/") + browser.prefixes(f"/{short}$")
    if browser.open_once(url, match) == "focused":
        click.echo("(the page was already open — brought it forward)")


SIZES = ("icon", "title", "notice", "glance", "page", "left", "right", "tl", "tr", "bl", "br", "full")   # widget-electron/surfaces.js


def _open_widget(name: str | None, size: str | None = None, action: str = "page") -> bool:
    """NAME's page (None: the LAS page) as a widget on the desktop on screen. False when this machine has no widget app to ask."""
    import sys
    import urllib.parse
    url = (f"localagentsociety://{urllib.parse.quote(name, safe='')}?action={action}" if name else "localagentsociety://society?action=page-home") + (f"&size={size}" if size else "")
    if sys.platform == "darwin":
        return subprocess.run(["open", url], capture_output=True).returncode == 0
    if sys.platform == "win32":
        import os
        try:
            os.startfile(url)  # type: ignore[attr-defined]
            return True
        except OSError:
            return False
    return False


@click.group("page", invoke_without_command=True)
@click.option("--no-open", is_flag=True, help="Create or refresh it without opening it.")
@click.option("--tab", is_flag=True, help="Open it as a browser tab instead of a widget on the desktop.")
@click.option("--size", type=click.Choice(SIZES), help="The widget's size (default: the one it had).")
@click.option("--home", is_flag=True, help="The LAS page, every agent of this machine (the default outside an agent's folder).")
@click.option("--replace", is_flag=True, help="Put it where the agent's classic widget is: same desktop, spot and size; that one hides.")
@click.option("--all", "every", is_flag=True, help="With --replace: every active agent of this machine.")
@click.option("--agent", "other", help="Another agent's page (default: the agent of this folder).")
@click.pass_context
def page(ctx, no_open, tab, size, home, replace, every, other):
    """This agent's visual page (communication.html): create it, take the widget's color, open it on this desktop.

    \b
      las page                        create if missing, then open it as a widget on this desktop
      las page --size icon            ... at a size: icon, title, notice, glance, page, left, right, tl/tr/bl/br (a quarter), full
      las page --tab                  ... as a browser tab
      las page --agent NAME           ... another agent's
      las page --replace [--all]      ... in the place of the classic widget, on its own desktop
      las page --home                 the LAS page: every agent (also: las page outside any agent's folder)
      las page list                   the cards: id, dates, where each one is
      las page card ID "Title"        the card about ID: found, brought back from the archive, or created
      las page done ID [--open]       after editing: check it, date it, tell the open tab
      las page archive ID             put a card away (las page card ID brings it back)
      las page sync [--all]           give existing pages the current look (las update does --all)
      las page live [on|off|auto]     the page updates itself with every message (--all: every agent's, unless it decided)
    """
    if ctx.invoked_subcommand:
        return
    if every:
        if not replace:
            raise click.ClickException("--all goes with --replace")
        return _replace_all()
    if home or not (other or find_nearest_agent_dir(Path.cwd())):
        if tab or not _open_widget(None, size):
            from cli.commands.open_cmd import target
            browser.open_once(*target(None))
        else:
            click.echo("LAS on this desktop. Double-click its top to change size; the wheel (or a right-click) has the rest.")
        return
    if other:
        from cli import api
        from cli.commands._agent_common import resolve_agent_name
        name = resolve_agent_name(other)
        folder = Path(((api.get("/agents") or {}).get(name) or {}).get("path") or "/-none-")
        if not (folder / PAGE).exists():
            raise click.ClickException(f"{name} has no page yet — run `las page` in its folder")
        created = False
    else:
        folder, config, created = _ensure()
        name = config.get("name") or folder.name
    click.echo(folder / PAGE)
    if created:
        click.echo("Created. Now fill the welcome slide: the goals list (3 or 4 <li>) between <!-- cover: and <!-- /cover -->.")
    if no_open:
        return
    if replace:
        click.echo("In its classic widget's place." if _open_widget(name, action="page-replace") else "This machine has no widget app running.")
    elif tab or not _open_widget(name, size):
        _open(folder / PAGE)
    else:
        click.echo("On this desktop. Double-click its top to change size; the wheel (or a right-click) has the rest.")


def _replace_all() -> None:
    """Every active agent's classic widget gives its place to the agent's page (created when missing)."""
    import os
    import time
    from cli import api
    agents = api.get("/agents") or {}
    put_away = {a.get("name") for a in (api.get("/agents/archived") or {}).get("archived", [])}
    for name, a in sorted(agents.items()):
        folder = Path(a.get("path") or "/-none-")
        if a.get("inactive") or name in put_away or not folder.is_dir():
            continue
        try:
            os.chdir(folder)
            if _agent()[1].get("name") != name:
                raise click.ClickException("its folder has no config of its own")
            created = _ensure()[2]
            ok = _open_widget(name, action="page-replace")
            click.echo(f"  {name}: {'page created, ' if created else ''}{'in place' if ok else 'no widget app'}")
            time.sleep(1.2)   # one window at a time
        except (click.ClickException, OSError) as e:
            click.echo(f"  {name}: skipped — {getattr(e, 'message', e)}")


@page.command("live")
@click.argument("choice", required=False, type=click.Choice(["on", "off", "auto"]))
@click.option("--all", "every", is_flag=True, help="The machine's switch: every agent's page that did not decide for itself.")
def live_cmd(choice, every):
    """A live page says where things stand after every message: news, state, a chart when it helps.

    \b
      las page live            this agent: on, off, or following the machine's switch (auto)
      las page live on|off     this agent decides for itself (auto: follow the machine again)
      las page live on --all   the machine's switch (an agent's own choice still wins for it)
    """
    if every:
        if choice == "auto":
            raise click.ClickException("the machine's switch is on or off; `auto` is for one agent.")
        on = society.live_page_setting() if choice is None else society.set_live_page(choice == "on")
        click.echo(f"live pages on this machine: {'on' if on else 'off'}")
        return
    folder, config = _agent()
    if choice is not None:
        if choice == "auto":
            config.pop("live_page", None)
        else:
            config["live_page"] = choice == "on"
        agent_config_path(folder).write_text(json.dumps(config, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    own = config.get("live_page")
    how = "on" if own is True else "off" if own is False else f"auto ({'on' if society.live_page_setting() else 'off'}, the machine's switch)"
    click.echo(f"{config.get('name', folder.name)}: live page {how}")


@page.command("list")
def list_cards():
    """Every card: id, created, updated, file:lines, title."""
    folder, _config, _ = _ensure()
    for name in (PAGE, ARCHIVE):
        path = folder / name
        for c in _cards(_read(path)) if path.exists() else []:
            click.echo(f"{c['id']}  created {c['created'][:10]}  updated {c['updated'][:10]}  {_where(path, c)}  {c['title']}")


@page.command("card")
@click.argument("card_id", metavar="ID")
@click.argument("title", required=False)
def card_cmd(card_id, title):
    """The card about one subject. One subject, one card, for good: an existing ID is never duplicated."""
    if not _ID.fullmatch(card_id):
        raise click.ClickException("ID must be lowercase words joined by hyphens, e.g. mic-routing.")
    folder, config, _ = _ensure()
    path, archive = folder / PAGE, folder / ARCHIVE
    found, put_away = _find(path, card_id), _find(archive, card_id)
    if found:
        click.echo(f"Exists — edit it in place: {_where(path, found)}")
    elif put_away:
        _move(put_away, archive, path)
        _sync(folder, config)
        click.echo(f"Back from the archive — edit it in place: {_where(path, _find(path, card_id))}")
    elif not title:
        raise click.ClickException(f'no card "{card_id}" — give it a title to create it, or see `las page list`.')
    else:
        now = _now()
        block = (f'<!-- card:{card_id} -->\n<article class="card" id="{card_id}" data-created="{now}" data-updated="{now}">\n'
                 f'<header>\n<h2>{html.escape(title)}</h2>\n<p class="lead"></p>\n</header>\n'
                 f'<div class="body">\n{TODO}\n</div>\n</article>\n<!-- /card:{card_id} -->\n')
        _write(path, _insert(_read(path), block))
        click.echo(f"Created: {_where(path, _find(path, card_id))}")
    click.echo(f"When it is written: las page done {card_id}")


@page.command("done")
@click.argument("card_id", metavar="ID")
@click.option("--open", "open_it", is_flag=True, help="Also open the page at this card (the human has no tab open yet).")
def done(card_id, open_it):
    """Finish an edit: check the card, date it, and let the open tab know."""
    folder, _config, _ = _ensure()
    path = folder / PAGE
    card = _find(path, card_id)
    if not card:
        raise click.ClickException(f'no card "{card_id}" on the page — see `las page list`.')
    problems = []
    if TODO in card["block"]:
        problems.append("it is still empty")
    if '<p class="lead"></p>' in card["block"]:
        problems.append("the lead (the answer in one sentence) is empty")
    for ref in re.findall(rf"""["'(]({FILES}/[^"'()?#]+)""", card["block"]):
        if not (folder / html.unescape(ref)).exists():
            problems.append(f"missing file {ref}")
    if problems:
        raise click.ClickException(f"{card_id}: " + "; ".join(problems))
    now = _now()
    block = re.sub(r'data-updated="[^"]*"', f'data-updated="{now}"', card["block"], count=1)
    _write(path, _read(path).replace(card["block"], block, 1))
    _stamp(folder, card_id, card["title"])
    click.echo(f"{card['title']}: {path.as_uri()}#{card_id}")
    if open_it:
        _open(path, card_id)


@page.command("archive")
@click.argument("card_id", metavar="ID")
def archive_cmd(card_id):
    """Put a card away in communication-archive.html. `las page card ID` brings it back."""
    folder, config, _ = _ensure()
    path, archive = folder / PAGE, folder / ARCHIVE
    card = _find(path, card_id)
    if not card:
        raise click.ClickException(f'no card "{card_id}" on the page — see `las page list`.')
    if not archive.exists():
        _write(archive, _render(config, "archive", 0))
    _move(card, path, archive)
    _sync(folder, config)
    click.echo(f"Archived: {card['title']} → {archive}")


def sync_folder(folder: Path) -> str:
    """Give an existing page today's look; never create one. Returns what happened, for a report."""
    folder = Path(folder)
    config_file = agent_config_path(folder)
    if not config_file:
        return "no agent"
    _rename_old(folder)
    page_file = folder / PAGE
    if not page_file.exists():
        return "no page"
    if "<!-- las:head " not in _read(page_file):
        return "made by hand, left alone"
    before = _read(page_file)
    _sync(folder, json.loads(config_file.read_text(encoding="utf-8")))
    return "updated" if _read(page_file) != before else "up to date"


@page.command("sync")
@click.option("--all", "every", is_flag=True, help="Every registered agent on this machine that has a page.")
def sync_cmd(every):
    """Bring existing pages to the current look and script (`las update` runs it with --all). Never creates a page."""
    if not every:
        folder, _config = _agent()
        click.echo(f"{folder.name}: {sync_folder(folder)}")
        return
    from cli import api
    registry = api.get("/agents") or {}
    for name in sorted(registry):
        path = registry[name].get("path")
        if not path:
            continue
        try:
            what = sync_folder(Path(path))
        except click.ClickException as exc:
            what = exc.message
        if what not in ("no page", "no agent"):
            click.echo(f"  {name}: {what}")


# ── Share one card ───────────────────────────────────────────────────────────
SHARED_DIR = Path.home() / ".las" / "shared"
_FILE_REF = re.compile(r"""(?P<pre>(?:src|href|poster)=["']|url\(["']?)communication-files/(?P<rel>[^"')?#]+)""")


def export_card(folder: Path, card_id: str) -> tuple[str, str]:
    """One card as a standalone HTML: the agent's look, the card, its images inlined.

    Opens anywhere (a mail attachment, another machine, AirDrop) with nothing
    else: no stamp polling, no mic, no links back. Returns (title, html).
    """
    import base64
    import mimetypes
    config_file = agent_config_path(folder)
    config = json.loads(config_file.read_text(encoding="utf-8")) if config_file else {}
    card = _find(folder / PAGE, card_id) or _find(folder / ARCHIVE, card_id)
    if not card:
        raise click.ClickException(f"no card {card_id} in {folder / PAGE}")
    doc = _render(config, "card", 0)
    at = doc.index("\n", doc.index(CARDS_MARK)) + 1
    doc = doc[:at] + card["block"] + doc[at:]
    doc = re.sub(r"<title>.*?</title>", lambda _m: f"<title>{html.escape(card['title'])} — {html.escape(config.get('name') or '')}</title>", doc, count=1, flags=re.S)

    def inline(m: re.Match) -> str:
        file = (folder / FILES / m["rel"]).resolve()
        if not file.is_relative_to((folder / FILES).resolve()) or not file.is_file() or file.stat().st_size > 25 * 1024 * 1024:
            return m[0]
        mime = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
        return f"{m['pre']}data:{mime};base64,{base64.b64encode(file.read_bytes()).decode()}"
    return card["title"], _FILE_REF.sub(inline, doc)


def share_file(folder: Path, card_id: str, out: Path | None = None) -> tuple[str, Path]:
    """Write the exported card to `out` (default ~/.las/shared/<agent>-<card>.html)."""
    title, doc = export_card(folder, card_id)
    config_file = agent_config_path(folder)
    name = (json.loads(config_file.read_text(encoding="utf-8")).get("name") if config_file else None) or folder.name
    target = out or SHARED_DIR / f"{re.sub(r'[^A-Za-z0-9._-]+', '-', name)}-{card_id}.html"
    target.parent.mkdir(parents=True, exist_ok=True)
    _write(target, doc)
    return title, target


@page.command("share")
@click.argument("card_id")
@click.option("--to", "to", default=None, help="Send it to another agent (a message with the file's path).")
@click.option("--out", type=click.Path(dir_okay=False, path_type=Path), default=None, help="Where to write it (default ~/.las/shared/).")
def share_cmd(card_id, to, out):
    """One card as a standalone HTML file — for a mail, another machine, another agent."""
    folder, config = _agent()
    title, target = share_file(folder, card_id, out)
    click.echo(target)
    if to:
        from cli import api
        me = config.get("name") or folder.name
        es = society.ui_locale(config.get("locale")).startswith("es")
        text = (f"[{me}] Te comparto la tarjeta «{title}»: {target} — abrila en el navegador." if es
                else f"[{me}] Sharing the card “{title}” with you: {target} — open it in a browser.")
        api.post("/agents/send", {"to": to, "message": text, "source": "agent", "from_agent": me})
        click.echo(f"Sent to {to}.")


PINS = Path("communication-files") / "pins.json"


def set_pin(folder: Path, card_id: str, pinned: bool = True) -> list[str]:
    """Pin (or unpin) a card: pinned cards lead the page, last pinned first. Same file the page's 📌 writes."""
    f = folder / PINS
    try:
        pins = [p for p in json.loads(f.read_text(encoding="utf-8")) if isinstance(p, str)]
    except (OSError, ValueError, TypeError):
        pins = []
    pins = [p for p in pins if p != card_id] + ([card_id] if pinned else [])
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(pins) + "\n", encoding="utf-8")
    return pins


@page.command("pin")
@click.argument("card_id")
@click.option("--off", is_flag=True, help="Unpin it: back to its own place.")
def pin_cmd(card_id, off):
    """Keep a card first on the page (the 📌 on its header), on every screen showing it."""
    folder, _config = _agent()
    pins = set_pin(folder, card_id, not off)
    click.echo("pinned: " + (", ".join(pins) if pins else "(none)"))


# ── a card mirrored to an agent on another machine (or this one) ─────────────
#
# `las page send ID --to Name@env` sends the card itself as one message: a line a person (or the receiving session)
# can read, then `[las-card] {json}`. The receiving backend sees it go by (it watches every inbox) and puts the card
# in that agent's page, marked with where it was born. Both ways: the copy can be edited there and sent back, and it
# comes home as an update of the original. Nothing local is ever overwritten without a trace (install_card).

CARD_MARK = "[las-card] "
CARD_MAX_BYTES = 60 * 1024   # a Nostr relay refuses big events; a card with photos goes as a file (`las page share`)
_ORIGIN_P = re.compile(r'\n?<p class="origin"[^>]*>.*?</p>', re.S)


def _inline_files(folder: Path, block: str) -> str:
    import base64
    import mimetypes

    def inline(m: re.Match) -> str:
        file = (folder / FILES / m["rel"]).resolve()
        if not file.is_relative_to((folder / FILES).resolve()) or not file.is_file():
            return m[0]
        mime = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
        return f"{m['pre']}data:{mime};base64,{base64.b64encode(file.read_bytes()).decode()}"
    return _FILE_REF.sub(inline, block)


def card_message(folder: Path, card_id: str, me: str, env: str) -> str:
    """The message that carries one card. `me@env` sends it; its origin is where it was first written."""
    card = _find(folder / PAGE, card_id) or _find(folder / ARCHIVE, card_id)
    if not card:
        raise click.ClickException(f"no card {card_id} in {folder / PAGE}")
    block = _ORIGIN_P.sub("", card["block"])
    origin = (re.search(r'data-origin="([^"]*)"', block) or [None, ""])[1] or f"{me}@{env}"
    payload = {"v": 1, "id": card_id, "title": card["title"], "origin": origin, "sender": f"{me}@{env}",
               "at": _now(), "html": _inline_files(folder, block)}
    text = f"Tarjeta «{card['title']}» de {me}@{env} — LAS la pone en tu página sola.\n{CARD_MARK}{json.dumps(payload, ensure_ascii=False)}"
    if len(text.encode()) > CARD_MAX_BYTES:
        raise click.ClickException(f"the card is {len(text.encode()) // 1024} KB with its images: too big for one message "
                                   f"(max {CARD_MAX_BYTES // 1024} KB). Send it as a file: las page share {card_id} --to …")
    return text


def parse_card_message(text: str) -> dict | None:
    at = text.find(CARD_MARK) if isinstance(text, str) else -1
    if at < 0:
        return None
    try:
        p = json.loads(text[at + len(CARD_MARK):])
    except ValueError:
        return None
    ok = isinstance(p, dict) and p.get("v") == 1 and _ID.fullmatch(str(p.get("id") or "")) and isinstance(p.get("html"), str)
    return p if ok and _CARD.fullmatch(p["html"]) else None


def _origin_line(origin: str, label: str, at: str) -> str:
    agent, _, env = origin.partition("@")
    when = at[:16].replace("T", " ")
    where = html.escape(label or env)
    return (f'<p class="origin" style="font: 600 15px/1.3 var(--display); opacity: .85">'
            f'<span data-l="es">Viene de {html.escape(agent)} en {where} · {when}</span>'
            f'<span data-l="en">From {html.escape(agent)} on {where} · {when}</span></p>')


def install_card(folder: Path, payload: dict, me: str, env: str, label: str = "") -> tuple[str, str]:
    """Put a received card in this agent's page. Returns (card id used, what happened):
    - its own card coming home (origin is me@env): the original is replaced, the version it had goes to the archive;
    - a copy of a remote card already here (same origin): updated in place;
    - a different card with the same id: the received one gets its own id (`<id>-<env>`), the local one is untouched;
    - else: added."""
    folder, config, _ = _ensure(Path(folder))
    path, archive = folder / PAGE, folder / ARCHIVE
    text = _read(path)
    card_id, origin, at = payload["id"], str(payload.get("origin") or ""), str(payload.get("at") or _now())
    home = origin == f"{me}@{env}"
    block = _ORIGIN_P.sub("", payload["html"])
    block = re.sub(r'\sdata-origin="[^"]*"', "", block)
    block = re.sub(r'data-updated="[^"]*"', f'data-updated="{_now()}"', block, count=1)
    if not home:
        sender_env = origin.partition("@")[2]
        block = re.sub(r'(<article class="card"[^>]*?)>', lambda m: f'{m[1]} data-origin="{html.escape(origin)}">', block, count=1)
        block = re.sub(r"(<header>\n?)", lambda m: m[1] + _origin_line(origin, label if sender_env == payload.get("sender", "").partition("@")[2] else "", at) + "\n", block, count=1)
    current = _find(path, card_id)
    current_origin = (re.search(r'data-origin="([^"]*)"', current["block"]) or [None, ""])[1] if current else ""
    if current and ((home and not current_origin) or (not home and current_origin == origin)):
        if home:   # someone edited my card over there: keep what it said here
            stamp = _now()[:16].replace(":", "").replace("-", "").replace("T", "-")
            old_id = f"{card_id}-{stamp}"
            kept = current["block"].replace(f"card:{card_id} -->", f"card:{old_id} -->").replace(f'id="{card_id}"', f'id="{old_id}"', 1)
            if not archive.exists():
                _write(archive, _render(config, "archive", 0))
            _write(archive, _insert(_read(archive), kept))
        _write(path, text.replace(current["block"], block, 1))
        _sync(folder, config)
        _stamp(folder, card_id, payload.get("title") or card_id)
        return card_id, "updated" if not home else f"replaced (the previous version is in the archive as {old_id})"
    if current:
        new_id = f"{card_id}-{re.sub(r'[^a-z0-9]+', '-', (origin.partition('@')[2] or 'remote').lower()).strip('-')}"
        block = block.replace(f"card:{card_id} -->", f"card:{new_id} -->").replace(f'id="{card_id}"', f'id="{new_id}"', 1)
        if _find(path, new_id):
            _write(path, text.replace(_find(path, new_id)["block"], block, 1))
            _sync(folder, config)
            _stamp(folder, new_id, payload.get("title") or new_id)
            return new_id, f"updated (kept apart: a card of yours is already called {card_id})"
        _write(path, _insert(text, block))
        _sync(folder, config)
        _stamp(folder, new_id, payload.get("title") or new_id)
        return new_id, f"added as {new_id} (a card of yours is already called {card_id})"
    _write(path, _insert(text, block))
    _sync(folder, config)
    _stamp(folder, card_id, payload.get("title") or card_id)
    return card_id, "added"


@page.command("send")
@click.argument("card_id")
@click.option("--to", "to", required=True, help="Name, or Name@env for an agent on another machine.")
def send_cmd(card_id, to):
    """Send a card to another agent's page — on this machine or another one — marked with where it came from.

    \b
      las page send ventas-q4 --to DataLake@joel-win
    The copy over there can be edited and sent back the same way: it comes home as an update of this card
    (the version it replaces goes to the archive). A card of theirs with the same id is never overwritten."""
    from cli import api
    folder, config = _agent()
    me = config.get("name") or folder.name
    env = ((api.get("/machines") or {}).get("me") or {}).get("name") or "local"
    text = card_message(folder, card_id, me, env)
    res = api.post("/agents/send", {"to": to, "message": text, "source": "agent", "from_agent": me})
    click.echo(f"Sent «{card_id}» to {to}." if res is not None else f"Could not send to {to}.")
