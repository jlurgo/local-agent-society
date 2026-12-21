"""The society view: GET /society/ (the page), GET /society/state (its one JSON),
their /device/ twins, topic extraction from #tags in session titles
(cli/society.py) and `las society`."""
import json
import sys
import threading as _threading
from pathlib import Path

import pytest
from click.testing import CliRunner
from fastapi.testclient import TestClient

from cli.society import majority_locale, tags_in, topics_of


class _NoStartThread(_threading.Thread):
    def start(self):
        pass


# ── topics ──

def test_tags_in_a_title():
    assert tags_in("Fix the mic #audio #UI") == ["audio", "ui"]
    assert tags_in("#audio first, then #audio again") == ["audio"], "unique, in order"
    assert tags_in("PR #123 and issue#4") == [], "numbers and mid-word hashes are not topics"
    assert tags_in("diseño #diseño-web, #ci_cd.") == ["diseño-web", "ci_cd"], "unicode letters, '-' and '_'; trailing punctuation dropped"
    assert tags_in("##double #-dash") == []
    assert tags_in("") == [] and tags_in(None) == []


def test_topics_link_every_agent_carrying_the_tag():
    topics = topics_of({"b": ["Fix #audio", "#ci run"], "A": ["more #Audio"], "c": ["no tags"]})
    assert topics == [{"tag": "audio", "agents": ["A", "b"]}, {"tag": "ci", "agents": ["b"]}]
    assert topics_of({}) == []


def test_majority_locale():
    assert majority_locale(["en-US", "es-MX", "es-MX", None]) == "es-MX"
    assert majority_locale(["en-US", "es-MX"]) == "en-US", "a tie goes to the first seen"
    assert majority_locale([None, ""]) == "en-US"


# ── backend ──

@pytest.fixture
def app(tmp_path, monkeypatch):
    sys.path.insert(0, str(Path(__file__).parent.parent))
    if "backend.main" in sys.modules:
        del sys.modules["backend.main"]
    monkeypatch.setattr(_threading, "Thread", _NoStartThread)
    import backend.main as main
    monkeypatch.undo()
    for attr, file in (("REGISTRY_FILE", "registry.json"), ("SESSIONS_FILE", "sessions.json"), ("INACTIVE_FILE", "inactive.json"),
                       ("PORTS_FILE", "ports.json"), ("ARCHIVED_AGENTS_FILE", "archived-agents.json")):
        monkeypatch.setattr(main, attr, tmp_path / file)
    monkeypatch.setattr(main, "_vortexia_publish", lambda *a, **k: True)
    monkeypatch.setattr(main, "_pid_alive", lambda pid: True)
    monkeypatch.setattr(main, "_watch_relay_directory", lambda: None)
    monkeypatch.setenv("VORTEXIA_ENV_NAME", "ba-mac")
    client = TestClient(main.app)

    def agent(name, folder, **config):
        folder.mkdir(parents=True)
        (folder / ".git").mkdir()
        (folder / ".las-agent.json").write_text(json.dumps({"name": name, "locale": "es-MX", **config}))
        assert client.post("/agents", json={"name": name, "voice": "Paulina", "path": str(folder)}).status_code == 200

    agent("Relay", tmp_path / "relay", color="#FFEE00", short_description="Robots", friends=["Alpha", "Far@uy-mac"])
    agent("RelayRos", tmp_path / "relay" / "ros", color="#0400ff")
    agent("Alpha", tmp_path / "alpha", locale="en-US", color="not a color")
    (tmp_path / "relay" / "communication.html").write_text("<!DOCTYPE html>")

    def session(name, sid, title, runtime="claude", last=1000):
        main.save_json(main.SESSIONS_FILE, {**main.load_json(main.SESSIONS_FILE, {}),
                       name: {**main.load_json(main.SESSIONS_FILE, {}).get(name, {}),
                              sid: {"sid": sid, "runtime": runtime, "title": title, "pid": 1, "lastActiveAt": last, "startedAt": 1}}})

    return main, client, session


def test_state_carries_each_agent_and_the_topics(app):
    main, client, session = app
    session("Relay", "s1", "Fix the arm #audio #ROS", last=5000)
    session("Relay", "s2", "logs", runtime="shell", last=7000)
    session("RelayRos", "s3", "bringup #ros")
    res = client.get("/society/state")
    assert res.status_code == 200
    state = res.json()
    assert state["env"] == "ba-mac" and state["locale"] == "es-MX"
    by = {a["name"]: a for a in state["agents"]}
    assert [a["name"] for a in state["agents"]] == ["Alpha", "Relay", "RelayRos"], "sorted case-blind"
    relay = by["Relay"]
    assert relay["color"] == "#ffee00" and relay["on_color"] == "#000000"
    assert by["RelayRos"]["on_color"] == "#ffffff"
    assert by["Alpha"]["color"] == main.SOCIETY_DEFAULT_COLOR, "a broken color falls back"
    assert relay["parent"] is None and by["RelayRos"]["parent"] == "Relay", "folder hierarchy"
    assert relay["friends"] == ["Alpha", "Far@uy-mac"]
    assert relay["has_page"] is True and by["Alpha"]["has_page"] is False
    assert [s["sid"] for s in relay["sessions"]] == ["s2", "s1"], "most recent first"
    assert relay["sessions"][1] == {"sid": "s1", "runtime": "claude", "title": "Fix the arm #audio #ROS", "default": False}
    assert relay["last_active"] == 7000 and by["Alpha"]["last_active"] is None
    assert relay["speaking"] is False and relay["short_description"] == "Robots"
    assert state["topics"] == [{"tag": "audio", "agents": ["Relay"]}, {"tag": "ros", "agents": ["Relay", "RelayRos"]}]


def test_state_is_etagged_and_has_a_device_twin(app):
    _main, client, _session = app
    res = client.get("/society/state")
    etag = res.headers["etag"]
    assert client.get("/society/state", headers={"If-None-Match": etag}).status_code == 304
    dev = client.get("/device/society/state")
    assert dev.status_code == 200 and dev.json() == res.json()


def test_state_skips_archived_agents_and_reparents_their_children(app):
    main, client, _session = app
    assert client.post("/agents/Relay/archived").status_code == 200
    by = {a["name"]: a for a in client.get("/society/state").json()["agents"]}
    assert "Relay" not in by and by["RelayRos"]["parent"] is None


def test_state_marks_who_is_speaking(app):
    main, client, _session = app
    pending = {"started": _threading.Event(), "playing": _threading.Event(), "done": _threading.Event(), "granted": True, "name": "Alpha"}
    pending["playing"].set()
    main._speak_acks["x"] = pending
    try:
        by = {a["name"]: a for a in client.get("/society/state").json()["agents"]}
        assert by["Alpha"]["speaking"] is True and by["Relay"]["speaking"] is False
        pending["done"].set()
        assert not any(a["speaking"] for a in client.get("/society/state").json()["agents"])
    finally:
        main._speak_acks.pop("x", None)


def test_page_is_served_in_the_societys_language(app):
    _main, client, _session = app
    for path in ("/", "/device/society/"):
        res = client.get(path)
        assert res.status_code == 200 and res.headers["content-type"].startswith("text/html")
        assert '<html lang="es-MX">' in res.text and "{{" not in res.text
        assert "/society/state" in res.text and "/voice" in res.text
    for old in ("/society", "/society/"):   # the society moved to the bare root; old links land there
        res = client.get(old, follow_redirects=False)
        assert res.status_code == 307 and res.headers["location"] == "/"


def test_the_page_frames_only_agent_pages(app):
    """The view iframes /agents/{name}/page/ — that route still refuses anything outside the page (path safety)."""
    _main, client, _session = app
    assert client.get("/agents/Relay/page/").status_code == 200
    assert client.get("/agents/Relay/page/../.las-agent.json").status_code == 404
    assert client.get("/agents/Relay/page/communication-files/../../.las-agent.json").status_code == 404
    assert client.get("/agents/Alpha/page/").status_code == 404
    assert client.get("/agents/Nobody/page/").status_code == 404


def test_the_template_has_no_unfilled_placeholders_but_lang():
    text = (Path(__file__).parent.parent / "cli" / "society_template.html").read_text(encoding="utf-8")
    import re
    assert set(re.findall(r"\{\{(\w+)\}\}", text)) == {"lang", "surface_css", "surface_js"}


# ── las society ──

def test_las_society_opens_the_view(monkeypatch):
    from cli.commands import society as mod
    opened = []
    monkeypatch.setattr(mod.browser, "front", lambda: "http://las.localhost:8700")
    monkeypatch.setattr(mod.browser, "open_once", lambda url, match: opened.append((url, match)) or "opened")
    assert CliRunner().invoke(mod.society, []).exit_code == 0
    assert opened[0][0] == "http://las.localhost:8700/"
    assert "http://las.localhost:8700/$" in opened[0][1]                # the bare root, exactly (not every agent page under it)
    assert "http://localhost:8700/society/" in opened[0][1]   # an older tab at the old address is reused too
    out = CliRunner().invoke(mod.society, ["Team Knowledge", "--print"])
    assert out.output.strip() == "http://las.localhost:8700/#/Team%20Knowledge" and len(opened) == 1


def test_las_society_is_registered():
    from cli.main import cli
    assert "society" in cli.commands


def test_an_exact_prefix_matches_only_the_root_and_its_anchors():
    from cli import browser
    s = browser._script("Google Chrome", "https://las.x/", ["https://las.x/$", "https://las.x/society/"])
    assert 'u is "https://las.x/" or u starts with "https://las.x/#"' in s and 'u starts with "https://las.x/society/"' in s
    assert 'u starts with "https://las.x/"' + ")" not in s


# ── las open ──

def test_las_open_opens_the_general_page_or_an_agents_once(monkeypatch):
    from cli.commands import open_cmd as mod
    opened = []
    monkeypatch.setattr(mod.browser, "front", lambda: "https://las.x")
    monkeypatch.setattr(mod.browser, "open_once", lambda url, match: opened.append((url, match)) or "focused")
    monkeypatch.setattr(mod, "_agents", lambda: [{"name": "dev-LAS", "has_page": True}, {"name": "Team Knowledge", "has_page": False}])
    out = CliRunner().invoke(mod.open_page, [])
    assert out.exit_code == 0 and opened[-1][0] == "https://las.x/" and "https://las.x/$" in opened[-1][1] and "tab reused" in out.output
    CliRunner().invoke(mod.open_page, ["DEV-las"])
    assert opened[-1][0] == "https://las.x/dev-las/" and "https://las.x/dev-las/" in opened[-1][1] and "https://las.x/dev-las$" in opened[-1][1]
    CliRunner().invoke(mod.open_page, ["team-knowledge"])   # no page yet: the general page, zoomed into it
    assert opened[-1][0] == "https://las.x/#/Team%20Knowledge"
    assert CliRunner().invoke(mod.open_page, ["nobody"]).exit_code != 0


def test_las_speaks_its_set_language_else_the_voices(tmp_path):
    from cli.society import las_locale
    f = tmp_path / "settings.json"
    assert las_locale(["es-MX", "es-MX", "en-US"], f) == "es-MX"          # nothing set: the voices decide
    f.write_text('{"locale": "en-US"}'); assert las_locale(["es-MX", "es-MX"], f) == "en-US"
    f.write_text('{"locale": "auto"}'); assert las_locale(["es-MX"], f) == "es-MX"


def test_the_app_name_is_never_translated():
    text = (Path(__file__).parent.parent / "cli" / "society_template.html").read_text(encoding="utf-8")
    assert "Sociedad" not in text and "sociedad" not in text


# ── one language for LAS's labels: `las lang` (the switch, the installers) ──

def test_ui_locale_follows_las_lang_else_the_agent(tmp_path):
    from cli.society import ui_locale, set_lang, lang_choice, lang_setting
    f = tmp_path / "settings.json"
    assert lang_choice(f) == "auto" and ui_locale("es-AR", f) == "es-AR" and ui_locale(None, f) == "en-US"
    f.write_text('{"keep": 1}')
    assert set_lang("en", f) == "en-US"
    assert json.loads(f.read_text()) == {"keep": 1, "locale": "en-US"}, "other keys survive"
    assert ui_locale("es-AR", f) == "en-US" and lang_choice(f) == "en" and lang_setting(f) == "en-US"
    set_lang("es", f); assert ui_locale("en-US", f) == "es-MX" and lang_choice(f) == "es"
    set_lang("auto", f); assert ui_locale("en-US", f) == "en-US" and lang_choice(f) == "auto"
    with pytest.raises(ValueError):
        set_lang("fr", f)


def test_las_lang_cli_writes_the_shared_setting(monkeypatch):
    import requests
    from cli import society
    from cli.commands.lang_cmd import lang
    def down(*a, **k):
        raise requests.ConnectionError("no backend in tests")
    monkeypatch.setattr(requests, "post", down)   # never the real backend: it would switch the real agents' voices
    out = CliRunner().invoke(lang, ["es"])
    assert out.exit_code == 0 and "es-MX" in out.output and society.lang_choice() == "es"
    assert "auto" in CliRunner().invoke(lang, ["auto"]).output


def test_the_lang_endpoint_reads_and_writes_las_lang(app):
    from cli import society
    _main, client, _session = app
    assert client.get("/settings/lang").json() == {"lang": "auto", "locale": "auto", "effective": "es-MX"}
    res = client.post("/settings/lang", json={"lang": "en"})
    assert res.status_code == 200 and res.json()["effective"] == "en-US" and society.lang_choice() == "en"
    switched = {c["agent"] for c in res.json()["voices"]}
    assert switched == {"Relay", "RelayRos"}, "every Spanish agent moved to English; Alpha already spoke it"
    relay = json.loads((_main.REGISTRY_FILE.parent / "relay" / ".las-agent.json").read_text())
    assert relay["locale"].startswith("en") and relay["languages"]["es"]["locale"] == "es-MX"
    assert '<html lang="en-US">' in client.get("/").text, "the general page follows it"
    assert client.post("/device/settings/lang", json={"lang": "es"}).json()["lang"] == "es"
    assert client.get("/device/settings/lang").json()["locale"] == "es-MX"
    assert client.post("/settings/lang", json={"lang": "fr"}).status_code == 422
    assert client.post("/settings/lang", json={"lang": "en"}, headers={"origin": "https://evil.example"}).status_code == 403
    assert client.post("/settings/lang", json={"lang": "en"}, headers={"origin": "https://las.ba-mac"}).status_code == 200


def test_a_served_agent_page_carries_las_lang_now(app, tmp_path):
    from cli import society
    _main, client, _session = app
    (tmp_path / "relay" / "communication.html").write_text(
        '<html lang="es-MX"><meta name="las-ui-lang" content="es-MX"><p>card</p></html>', encoding="utf-8")
    assert 'content="es-MX"' in client.get("/agents/Relay/page/").text, "auto: the agent's own locale"
    society.set_lang("en")
    for path in ("/agents/Relay/page/", "/device/agents/Relay/page/", "/relay/"):
        text = client.get(path).text
        assert 'name="las-ui-lang" content="en-US"' in text and '<html lang="es-MX">' in text, path


def test_both_pages_have_the_same_dock_language_mic_and_float_always_on_screen():
    root = Path(__file__).parent.parent / "cli"
    for name in ("society_template.html", "page_template.html"):
        text = (root / name).read_text(encoding="utf-8")
        dock_css = text.split(".dock {")[1].split("}")[0]
        assert "position: fixed" in dock_css and "top: max(16px" in dock_css, name   # top right, always on screen
        assert ".dock .lang" in text and ".dock .mic" in text and ".dock .float" in text, name
        assert "/settings/lang" in text and "className: 'lang'" in text and "className: 'float'" in text, name
        assert "documentPictureInPicture" in text and "float=1" in text.replace("'float', '1'", "float=1"), name


def test_las_pins_are_stored_newest_first_and_unpin_removes(tmp_path):
    from cli.society import las_pins, set_las_pin
    f = tmp_path / "settings.json"
    set_las_pin("A", "one", settings_file=f)
    set_las_pin("B", "two", settings_file=f)
    assert las_pins(f) == [{"agent": "B", "card": "two"}, {"agent": "A", "card": "one"}]
    set_las_pin("A", "one", pinned=False, settings_file=f)
    assert las_pins(f) == [{"agent": "B", "card": "two"}]


def test_the_way_up_is_the_house_in_the_docks_top_row_never_a_las_row():
    root = Path(__file__).parent.parent / "cli"
    page = (root / "page_template.html").read_text(encoding="utf-8")
    home = (root / "society_template.html").read_text(encoding="utf-8")
    surface = (root / "surface.js").read_text(encoding="utf-8")
    assert ".dock .home" not in page and "className: 'home'" not in page       # no card-like "‹ LAS" under the dock
    assert "const lasBar = " in surface and "knob('x'" in surface and "className: 'drag'" in surface
    assert "dock.insertBefore(lasMake('div', { className: 'bar' })" in surface   # a row of the dock, not an element of its own
    assert "lasBar({ es, shell, dock: dock() })" in page and "/friends`" in page and "'#/' + encodeURIComponent(f.container)" in page
    assert "lasBar({ es, shell, dock: oneMic })" in home and "topBar.up(name ? () => up() : null" in home   # in the zoom: one level up
    assert "fl = new URLSearchParams(location.search).has('float') ? '?float=1' : ''" in page  # the float stays in the float


def test_each_agent_is_a_link_and_one_tab_per_view_not_per_page():
    root = Path(__file__).parent.parent / "cli"
    home = (root / "society_template.html").read_text(encoding="utf-8")
    page = (root / "page_template.html").read_text(encoding="utf-8")
    assert "make('a', { href: urlOf(a.name), className: 'open' })" in home        # ⌘-click opens a card in a new tab
    assert "e.metaKey || e.ctrlKey" in home
    assert "newTab" not in home and "Abrir aparte" not in home
    for text in (home, page):                                                    # same agent = same view, on both pages
        assert "new BroadcastChannel('las-tabs')" in text and "data.view !== view" in text
    assert "'agent:' + name.toLowerCase()" in home and "'agent:' + named.toLowerCase()" in page


def test_home_cards_are_a_little_see_through_with_a_contrast_floor():
    home = (Path(__file__).parent.parent / "cli" / "society_template.html").read_text(encoding="utf-8")
    assert "color-mix(in srgb, var(--agent) var(--solid, 92%), transparent)" in home
    assert "setProperty('--solid', solidOf(a) + '%')" in home and ">= 4.5" in home


def test_a_page_opened_as_a_file_shows_the_mic_hint_only_on_the_mic():
    page = (Path(__file__).parent.parent / "cli" / "page_template.html").read_text(encoding="utf-8")
    assert "className: 'say hint'" in page
    assert ".dock:not(:has(.mic:is(:hover, :focus-visible))) .say.hint { display: none; }" in page


def test_an_unchanged_page_is_a_304_and_a_changed_one_is_not(app, tmp_path):
    _main, client, _session = app
    first = client.get("/agents/Relay/page/")
    tag = {"If-None-Match": first.headers["etag"]}
    assert client.get("/agents/Relay/page/", headers=tag).status_code == 304
    (tmp_path / "relay" / "communication.html").write_text("<!DOCTYPE html><p>new")
    again = client.get("/agents/Relay/page/", headers=tag)
    assert again.status_code == 200 and "new" in again.text


def test_an_open_page_is_told_the_moment_its_file_changes(app, tmp_path):
    _main, client, _session = app
    with client.websocket_connect("/live?page=Relay", headers={"origin": "http://las.localhost:8700"}) as ws:
        (tmp_path / "relay" / "communication.html").write_text("<!DOCTYPE html><p>new")
        assert ws.receive_text() == "changed"


@pytest.mark.parametrize("url, origin", [("/live?page=Relay", "https://evil.example"), ("/live?page=Alpha", None)])
def test_live_refuses_other_sites_and_agents_without_a_page(app, url, origin):
    from starlette.websockets import WebSocketDisconnect
    _main, client, _session = app
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(url, headers={"origin": origin} if origin else {}):
            pass


def test_a_page_has_one_address_for_a_browser_tab(app, monkeypatch):
    main, client, _session = app
    monkeypatch.setattr(main, "front_info", lambda: {"url": "https://las.ba-mac"})
    monkeypatch.setattr(main, "_door_answers", lambda url: True)
    tab = {"sec-fetch-dest": "document"}
    at = lambda url, host, **h: client.get(url, headers={"host": host, **tab, **h}, follow_redirects=False)
    for url, host in (("/agents/Relay/page/", "las.localhost:8700"), ("/relay/", "localhost:8700"), ("/Relay/", "las.ba-mac")):
        assert at(url, host).headers["location"] == "https://las.ba-mac/relay/", url
    assert at("/", "las.localhost:8700").headers["location"] == "https://las.ba-mac/"
    assert at("/relay/", "las.ba-mac").status_code == 200
    # the widget's window, an iframe and a script stay where they are
    assert at("/agents/Relay/page/", "localhost:8700", **{"user-agent": "Chrome/1 Electron/33"}).status_code == 200
    assert at("/agents/Relay/page/", "localhost:8700", **{"sec-fetch-dest": "iframe"}).status_code == 200
    # a door that is down: the short path, on the address that does answer
    monkeypatch.setattr(main, "_door_answers", lambda url: False)
    assert at("/agents/Relay/page/", "las.localhost:8700").headers["location"] == "http://las.localhost:8700/relay/"
    assert at("/relay/", "las.localhost:8700").status_code == 200


def test_the_las_page_shares_the_widget_pieces_with_every_agent_page_and_is_told_of_changes(app):
    main, client, session = app
    home = client.get("/").text
    assert "{{" not in home and "const lasSurface" in home and "html[data-door]" in home
    with client.websocket_connect("/live") as ws:
        session("Relay", "s1", "Fix the arm")
        assert ws.receive_text() == "changed"


def test_settings_and_keyboard_are_one_panel_shared_by_every_page(app):
    _main, client, _session = app
    root = Path(__file__).parent.parent / "cli"
    assert "const lasPanel" in client.get("/").text
    for name in ("society_template.html", "page_template.html"):
        text = (root / name).read_text(encoding="utf-8")
        assert "lasPanel({" in text and "'panel' in root.dataset" in text, name   # open, the page keeps its whole layout
    panel = (root / "panel.js").read_text(encoding="utf-8")
    assert "{{" not in panel and "expandWhenHidden" in panel
    assert panel.index("expandWhenHidden: on") < panel.index("stays(p.stay") and panel.rindex("farewell(mine, here))") > panel.index("toBrowser")


def test_an_agent_kept_at_the_top_is_told_to_the_las_page_and_can_go_back(app):
    _main, client, _session = app
    assert client.put("/society/top/Relay").json() == {"agents": ["Relay"]}
    assert client.get("/society/state").json()["top"] == ["Relay"]
    assert client.put("/society/top/Nobody").status_code == 404
    assert client.put("/society/top/Relay", headers={"Origin": "https://evil.example"}).status_code == 403
    assert client.delete("/society/top/Relay").json() == {"agents": []}


def test_every_shared_helper_the_pages_call_is_defined():
    """surface.js and panel.js are pasted into every page: a helper a page calls and they lost breaks every page at once."""
    import re
    root = Path(__file__).parent.parent / "cli"
    shared = (root / "surface.js").read_text(encoding="utf-8") + (root / "panel.js").read_text(encoding="utf-8")
    defined = set(re.findall(r"const (las[A-Z]\w*) =", shared))
    for name in ("page_template.html", "society_template.html"):
        text = (root / name).read_text(encoding="utf-8")
        own = set(re.findall(r"(?:const |function |window\.)(las[A-Z]\w*)", text))
        used = set(re.findall(r"(?<![.\w])(las[A-Z]\w*)\(", text + shared))
        assert used <= defined | own, f"{name}: {sorted(used - defined)} not defined in surface.js / panel.js"


def test_the_conversation_is_many_agents_logs_as_one_in_time_each_message_once(app, monkeypatch):
    import backend.main as main
    logs = {"A": [{"id": "1", "ts": 1, "from": "A", "to": "B", "text": "hola"}, {"id": "3", "ts": 3, "from": "queue", "to": "A", "text": "listo", "kind": "speak"}],
            "B": [{"id": "1", "ts": 1, "from": "A", "to": "B", "text": "hola"}, {"id": "2", "ts": 2, "from": "B", "to": "A", "text": "dale"}]}
    monkeypatch.setattr(main, "load_json", lambda path, default=None: {"A": {}, "B": {}} if path == main.REGISTRY_FILE else default)
    monkeypatch.setattr(main._chat, "query", lambda name, after=None, limit=100: [e for e in logs[name] if after is None or e["ts"] > after])
    r = main.conversation(agents="A,B,Ghost")
    assert r["agents"] == ["A", "B"] and [m["id"] for m in r["messages"]] == ["1", "2", "3"]
    assert [m["id"] for m in main.conversation(agents="", after=1)["messages"]] == ["2", "3"]


def test_the_docks_row_has_the_conversation_and_never_the_word_las():
    js = (Path(__file__).parent.parent / "cli" / "surface.js").read_text(encoding="utf-8")
    assert "knob('talk'" in js and "new CustomEvent('las:talk')" in js
    assert "textContent: 'LAS'" not in js
