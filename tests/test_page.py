"""`las page`: one HTML per agent, one card per subject (cli/commands/page.py)."""
import json
import re
import subprocess
from pathlib import Path

import pytest
from click.testing import CliRunner

from cli.commands import page as mod


@pytest.fixture
def agent(tmp_path, monkeypatch):
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    config = {"name": "Test <Agent>", "locale": "es-ES", "color": "#ffe047", "short_description": "Corto & claro"}
    (tmp_path / ".las-agent.json").write_text(json.dumps(config), encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(mod.webbrowser, "open", lambda url: pytest.fail(f"opened {url}"))
    return tmp_path


def las(*args, ok=True):
    result = CliRunner().invoke(mod.page, list(args))
    assert (result.exit_code == 0) is ok, result.output
    return result.output


def html_of(folder, name=mod.PAGE):
    return (folder / name).read_text(encoding="utf-8")


def write_card(folder, card_id, body="<p>ok</p>"):
    las("card", card_id, card_id.title())
    text = html_of(folder).replace(mod.TODO, body).replace('<p class="lead"></p>', '<p class="lead">Sí.</p>')
    (folder / mod.PAGE).write_text(text, encoding="utf-8")


def redate(folder, card_id, created):
    text = re.sub(rf'(id="{card_id}" data-created=")[^"]*', rf"\g<1>{created}", html_of(folder))
    (folder / mod.PAGE).write_text(text, encoding="utf-8")


def ids(folder, name=mod.PAGE):
    return [c["id"] for c in mod._cards(html_of(folder, name))]


def test_create_uses_the_agents_identity_and_stays_out_of_git(agent):
    assert "goals" in las("--no-open")
    text = html_of(agent)
    assert "--agent: #ffe047" in text and "--on-agent: #000000" in text
    assert "Test &lt;Agent&gt;" in text and "Corto &amp; claro" in text and 'lang="es-ES"' in text
    assert "{{" not in text
    write_card(agent, "uno")
    las("done", "uno")
    status = subprocess.run(["git", "status", "--porcelain"], capture_output=True, text=True, cwd=agent).stdout
    assert "communication" not in status


def test_las_page_opens_the_widget_and_a_tab_only_when_asked_or_without_the_app(agent, monkeypatch):
    opened = []
    monkeypatch.setattr(mod, "_open_widget", lambda name, size=None: opened.append(("widget", name, size)) or True)
    monkeypatch.setattr(mod, "_open", lambda path: opened.append(("tab", path.name)))
    las("--size", "icon")
    las("--tab")
    monkeypatch.setattr(mod, "_open_widget", lambda name, size=None: False)
    las()
    assert opened == [("widget", "Test <Agent>", "icon"), ("tab", mod.PAGE), ("tab", mod.PAGE)]


def test_outside_an_agent_folder_or_with_home_it_is_the_las_page(agent, tmp_path_factory, monkeypatch):
    opened = []
    monkeypatch.setattr(mod, "_open_widget", lambda name, size=None: opened.append((name, size)) or True)
    las("--home", "--size", "glance")
    monkeypatch.chdir(tmp_path_factory.mktemp("nobody"))
    las()
    assert opened == [(None, "glance"), (None, None)]


def test_replace_asks_for_the_classic_widgets_place(agent, monkeypatch):
    asked = []
    monkeypatch.setattr(mod, "_open_widget", lambda name, size=None, action="page": asked.append(action) or True)
    assert "place" in las("--replace")
    assert asked == ["page-replace"]
    las("--all", ok=False)


def test_the_cli_sizes_are_the_windows_own():
    from pathlib import Path
    js = (Path(mod.__file__).resolve().parents[2] / "widget-electron" / "surfaces.js").read_text()
    for size in mod.SIZES:
        assert f"'{size}'" in js


def test_text_on_the_agents_color_is_the_readable_one():
    assert mod.on_color("#0400ff") == "#ffffff"
    assert mod.on_color("#f2c0c0") == "#000000"


def test_a_new_widget_color_reaches_the_page_and_what_the_agent_wrote_survives(agent):
    write_card(agent, "uno", "<p>mío \\1</p>")
    config = json.loads((agent / ".las-agent.json").read_text())
    (agent / ".las-agent.json").write_text(json.dumps({**config, "color": "#0400ff"}))
    las("list")
    assert "--agent: #0400ff" in html_of(agent) and "<p>mío \\1</p>" in html_of(agent)


def test_one_subject_is_one_card(agent):
    write_card(agent, "mic")
    before = html_of(agent)
    assert "Exists" in las("card", "mic", "Another title")
    assert html_of(agent) == before


def test_unknown_card_without_title_and_bad_id_are_refused(agent):
    las("card", "nada", ok=False)
    las("card", "Not An Id", "x", ok=False)


def test_done_refuses_an_unfinished_card_and_dates_a_finished_one(agent):
    las("card", "mic", "Mic")
    assert "empty" in las("done", "mic", ok=False)
    write_card(agent, "foto", f'<img src="{mod.FILES}/a.png" alt="">')
    assert "missing file" in las("done", "foto", ok=False)
    (agent / mod.FILES).mkdir(exist_ok=True)
    (agent / mod.FILES / "a.png").write_bytes(b"x")
    redate(agent, "foto", "2026-01-01T10:00+00:00")
    las("done", "foto")
    card = mod._find(agent / mod.PAGE, "foto")
    assert card["created"].startswith("2026-01-01") and not card["updated"].startswith("2026-01-01")
    assert '"id": "foto"' in (agent / mod.FILES / "stamp.js").read_text()


def test_newest_first_and_a_card_returns_from_the_archive_to_its_place(agent):
    for card_id, created in (("a", "2026-01-01T10:00+00:00"), ("b", "2026-02-01T10:00+00:00"), ("c", "2026-03-01T10:00+00:00")):
        write_card(agent, card_id)
        redate(agent, card_id, created)
    assert ids(agent) == ["c", "b", "a"]
    las("archive", "b")
    assert ids(agent) == ["c", "a"] and ids(agent, mod.ARCHIVE) == ["b"]
    assert 'name="las-archived" content="1"' in html_of(agent)
    assert "Back from the archive" in las("card", "b")
    assert ids(agent) == ["c", "b", "a"] and ids(agent, mod.ARCHIVE) == []


def test_outside_an_agent_folder_it_says_so(tmp_path, monkeypatch):
    monkeypatch.setattr(mod, "find_nearest_agent_dir", lambda _cwd: None)
    monkeypatch.chdir(tmp_path)
    assert ".las-agent.json" in las("list", ok=False)


def test_the_first_days_names_are_renamed_with_their_cards_and_images(agent):
    write_card(agent, "foto", f'<img src="{mod.FILES}/a.png" alt="">')
    (agent / mod.FILES).mkdir(exist_ok=True)
    (agent / mod.FILES / "a.png").write_bytes(b"x")
    (agent / mod.PAGE).write_text(html_of(agent).replace(mod.FILES, "las-page-files"), encoding="utf-8")
    for old, new in mod.OLD_NAMES.items():
        if (agent / new).exists():
            (agent / new).rename(agent / old)
    las("done", "foto")
    assert ids(agent) == ["foto"] and not (agent / "las-page.html").exists() and (agent / mod.FILES / "a.png").exists()


def test_a_page_made_by_hand_is_never_overwritten(agent):
    (agent / mod.PAGE).write_text("<h1>mine</h1>")
    assert "not made by" in las("--no-open", ok=False)
    assert html_of(agent) == "<h1>mine</h1>"


def test_only_the_agents_own_page_is_ignored_by_git(agent):
    las("--no-open")
    (agent / "docs").mkdir()
    (agent / "docs" / mod.PAGE).write_text("a page of the repo")
    status = subprocess.run(["git", "status", "--porcelain", "-uall"], capture_output=True, text=True, cwd=agent).stdout
    assert f"docs/{mod.PAGE}" in status and f"?? {mod.PAGE}" not in status


def test_every_page_ships_the_copy_buttons(agent):
    las("--no-open")
    page = html_of(agent)
    for piece in ("button.copy", "copy-table", "navigator.clipboard.writeText", "Copiar esta fila", "data-nocopy"):
        assert piece in page, piece


def test_sync_gives_an_old_page_the_new_script_and_never_creates_one(agent, tmp_path_factory):
    write_card(agent, "uno", "<p>mío</p>")
    old = re.sub(r"<!-- las:script .*?<!-- /las:script -->", "<!-- las:script old --><script></script><!-- /las:script -->", html_of(agent), flags=re.S)
    (agent / mod.PAGE).write_text(old, encoding="utf-8")
    assert mod.sync_folder(agent) == "updated"
    assert "button.copy" in html_of(agent) and "<p>mío</p>" in html_of(agent)
    assert mod.sync_folder(agent) == "up to date"
    bare = tmp_path_factory.mktemp("bare")
    (bare / ".las-agent.json").write_text('{"name": "Bare"}', encoding="utf-8")
    assert mod.sync_folder(bare) == "no page" and not (bare / mod.PAGE).exists()
    (bare / mod.PAGE).write_text("<html>mine</html>", encoding="utf-8")
    assert mod.sync_folder(bare) == "made by hand, left alone"
    assert html_of(bare) == "<html>mine</html>"


def test_one_card_exports_as_a_standalone_page_with_its_images_inside(tmp_path):
    from cli.commands import page as pg
    folder = tmp_path / "robo"
    (folder / "communication-files").mkdir(parents=True)
    (folder / ".las-agent.json").write_text('{"name": "Robo", "color": "#3366ff", "locale": "es-AR"}')
    (folder / "communication-files" / "dot.png").write_bytes(b"\x89PNG fake")
    doc = pg._render({"name": "Robo", "color": "#3366ff", "locale": "es-AR"}, "page", 0)
    at = doc.index("\n", doc.index(pg.CARDS_MARK)) + 1
    card = '<!-- card:uno -->\n<article class="card" id="uno" data-created="2026-12-01T10:00" data-updated="2026-12-01T10:00"><header><h2>Uno</h2></header><div class="body"><img src="communication-files/dot.png"></div></article>\n<!-- /card:uno -->\n'
    (folder / "communication.html").write_text(doc[:at] + card + doc[at:])
    title, out = pg.export_card(folder, "uno")
    assert title == "Uno" and 'data-kind="card"' in out and "data:image/png;base64," in out
    assert "communication-files/dot.png" not in out and "<title>Uno — Robo</title>" in out


def test_an_open_page_tab_is_reused_not_duplicated(monkeypatch):
    from cli import browser
    calls = []
    monkeypatch.setattr(browser, "focus_existing", lambda url, match: calls.append(match) or True)
    monkeypatch.setattr(browser.webbrowser, "open", lambda url: calls.append("NEW TAB"))
    assert browser.open_once("http://las.localhost:8700/agents/Robo/page/", browser.prefixes("/agents/Robo/page/", "file:///x/communication.html")) == "focused"
    assert "NEW TAB" not in calls and "file:///x/communication.html" in calls[0] and "http://localhost:8700/agents/Robo/page/" in calls[0]
    script = browser._script("Google Chrome", "http://a/#x", ["http://a/"])
    assert 'if application "Google Chrome" is running' in script and "active tab index" in script


def test_a_pinned_card_is_kept_beside_the_page(tmp_path):
    from cli.commands.page import set_pin
    assert set_pin(tmp_path, "a") == ["a"]
    assert set_pin(tmp_path, "b") == ["a", "b"]
    assert set_pin(tmp_path, "a", False) == ["b"]
    assert (tmp_path / "communication-files" / "pins.json").read_text().strip() == '["b"]'


def test_las_lang_sets_the_pages_labels_not_the_cards_language():
    from cli import society
    config = {"name": "Robo", "color": "#3366ff", "locale": "es-AR"}
    doc = mod._render(config, "archive", 0)
    assert 'lang="es-AR"' in doc and 'name="las-ui-lang" content="es-AR"' in doc and "<title>Robo, archivo</title>" in doc, "auto: the agent's own"
    society.set_lang("en")
    doc = mod._render(config, "archive", 0)
    assert 'lang="es-AR"' in doc, "the cards keep the agent's language"
    assert 'name="las-ui-lang" content="en-US"' in doc and "<title>Robo, archive</title>" in doc
    assert "Shared card" in mod._render(config, "card", 0)


def test_sync_brings_las_lang_into_an_existing_page(agent):
    from cli import society
    las("card", "uno", "Uno")
    assert 'name="las-ui-lang" content="es-ES"' in html_of(agent)
    society.set_lang("en")
    assert mod.sync_folder(agent) == "updated" and 'name="las-ui-lang" content="en-US"' in html_of(agent)


def test_the_backend_makes_a_missing_page_for_an_agent_opened_on_the_desktop(agent):
    assert mod.ensure_page(agent) is True and (agent / mod.PAGE).exists()
    assert mod.ensure_page(agent) is False


def _other_agent(root, name):
    d = root / name
    d.mkdir()
    subprocess.run(["git", "init", "-q", str(d)], check=True)
    (d / ".las-agent.json").write_text(json.dumps({"name": name, "locale": "es-ES", "color": "#3366ff"}), encoding="utf-8")
    return d


def test_a_card_goes_to_a_sibling_on_another_machine_and_comes_back_as_an_update(agent, tmp_path_factory):
    write_card(agent, "ventas-q4", "<p>versión de José</p>")
    msg = mod.card_message(agent, "ventas-q4", "DataLake", "ba-mac")
    payload = mod.parse_card_message(msg)
    assert payload and payload["origin"] == "DataLake@ba-mac"
    there = _other_agent(tmp_path_factory.mktemp("joel"), "DataLake")
    used, what = mod.install_card(there, payload, "DataLake", "joel-win", "la compu de José")
    copy = html_of(there)
    assert (used, what) == ("ventas-q4", "added")
    assert 'data-origin="DataLake@ba-mac"' in copy and "Viene de DataLake en la compu de José" in copy
    # Joel's DataLake edits the copy and sends it back: the original is replaced, the old version archived.
    (there / mod.PAGE).write_text(copy.replace("versión de José", "versión de Joel"), encoding="utf-8")
    back = mod.parse_card_message(mod.card_message(there, "ventas-q4", "DataLake", "joel-win"))
    assert back["origin"] == "DataLake@ba-mac" and 'class="origin"' not in back["html"]
    used, what = mod.install_card(agent, back, "DataLake", "ba-mac")
    home = html_of(agent)
    assert used == "ventas-q4" and what.startswith("replaced") and "versión de Joel" in home
    assert "data-origin" not in home and 'class="origin"' not in home
    assert "versión de José" in html_of(agent, mod.ARCHIVE)
    # A second send from ba-mac updates the copy there in place.
    used, what = mod.install_card(there, mod.parse_card_message(mod.card_message(agent, "ventas-q4", "DataLake", "ba-mac")), "DataLake", "joel-win")
    assert what == "updated" and html_of(there).count('id="ventas-q4"') == 1


def test_a_received_card_never_overwrites_a_local_one_with_the_same_id(agent, tmp_path_factory):
    write_card(agent, "resumen", "<p>de acá</p>")
    there = _other_agent(tmp_path_factory.mktemp("joel"), "Helicopter")
    mod.ensure_page(there)
    text = html_of(there)
    payload = mod.parse_card_message(mod.card_message(agent, "resumen", "DataLake", "ba-mac"))
    local = payload["html"].replace("de acá", "local de Joel")
    (there / mod.PAGE).write_text(mod._insert(text, local), encoding="utf-8")
    used, what = mod.install_card(there, payload, "Helicopter", "joel-win")
    assert used == "resumen-ba-mac" and "local de Joel" in html_of(there) and "de acá" in html_of(there)


def test_a_card_too_big_for_one_message_is_refused_with_the_way_out(agent):
    write_card(agent, "fotos", "<p>" + "x" * (70 * 1024) + "</p>")
    with pytest.raises(Exception, match="las page share"):
        mod.card_message(agent, "fotos", "DataLake", "ba-mac")


def test_copies_arriving_together_keep_the_newest_and_none_is_lost(agent, tmp_path_factory):
    """DataLake@joel-win, 2026-12-21: five messages at once when the relay reconnected; the newest «estado» was lost."""
    write_card(agent, "estado", "<p>del 18</p>")
    old = mod.parse_card_message(mod.card_message(agent, "estado", "DataLake", "ba-mac"))
    old["at"] = "2026-12-18T10:00:00"
    new = dict(old, html=old["html"].replace("del 18", "del 21"))
    new["at"] = "2026-12-21T10:00:00"
    there = _other_agent(tmp_path_factory.mktemp("joel"), "DataLake")
    mod.install_card(there, new, "DataLake", "joel-win")
    used, what = mod.install_card(there, old, "DataLake", "joel-win")
    assert what.startswith("kept the newer copy") and "del 21" in html_of(there) and "del 18" not in html_of(there)
    back = mod.parse_card_message(mod.card_message(there, "estado", "DataLake", "joel-win"))
    mod.install_card(agent, back, "DataLake", "ba-mac")
    assert "data-sent" not in html_of(agent)


def test_the_backend_installs_one_card_at_a_time():
    src = (Path(__file__).resolve().parents[1] / "backend" / "main.py").read_text()
    assert "with _cards_install_lock:\n            used, what = _page.install_card(" in src
