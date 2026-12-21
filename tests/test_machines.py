"""Trusted machines (docs/adr/0011): the rules, their store, the invitation's rules applied when it is used, the
refusal on a send LAS's own rules don't allow, and the CLI."""
import json
import sys
from pathlib import Path

import pytest
from click.testing import CliRunner

sys.path.insert(0, str(Path(__file__).parent.parent / "backend"))
import backend.machines as m  # noqa: E402


def _io():
    def load(path, default):
        try:
            return json.loads(Path(path).read_text())
        except (OSError, ValueError):
            return default

    def save(path, data):
        Path(path).write_text(json.dumps(data))
    return load, save


@pytest.fixture
def store(tmp_path):
    return m.RuleStore(tmp_path / "machine-rules.json", *_io())


def test_a_rule_lets_two_agents_talk_both_ways_and_star_is_anyone():
    rules = [{"local": "Monkey", "remote": "*"}, {"local": "dev-LAS", "remote": "System"}]
    assert m.allows(rules, "Monkey", "billing")
    assert m.allows(rules, "dev-las", "system"), "names are matched the way the registry matches them"
    assert not m.allows(rules, "dev-LAS", "billing")
    assert not m.allows(rules, "Wavi", "System")
    assert not m.allows([], "System", "System"), "linked but silent"
    assert m.allows(m.EVERYONE, "anyone", "at all")


def test_rules_are_cleaned_and_everyone_swallows_the_rest():
    assert m.clean_rules([{"local": "A", "remote": "B"}, {"local": "A", "remote": "B"}, {"local": "", "remote": "x"}, "junk",
                          {"local": "A@ba-mac", "remote": "B"}]) == [{"local": "A", "remote": "B"}]
    assert m.clean_rules([{"local": "A", "remote": "B"}, {"local": "*", "remote": "*"}]) == m.EVERYONE


def test_a_machine_linked_before_rules_existed_is_everyone_with_everyone(store):
    assert store.rules("uy-mac") == m.EVERYONE and not store.has("uy-mac")
    store.set_rules("javier-mac", [{"local": "Coach", "remote": "*"}])
    assert store.rules("javier-mac") == [{"local": "Coach", "remote": "*"}]
    store.forget("javier-mac")
    assert store.rules("javier-mac") == m.EVERYONE


class _Log:
    def info(self, *_a): pass
    def warning(self, *_a): pass


def test_an_invitation_once_used_gives_the_new_machine_the_rules_it_was_made_with(store, monkeypatch):
    ctl = m.Control(lambda: 1, store, _Log())
    sent = []
    monkeypatch.setattr(ctl, "request", lambda topic, body, timeout=6.0: sent.append((topic, body)) or {"ok": True})
    store.remember_invite("s1", [{"local": "Monkey", "remote": "*"}], 10 ** 15)
    ctl._on(m.PAIR_EVENTS_TOPIC, json.dumps({"type": "paired", "sessionId": "s1", "envName": "javier-mac"}).encode())
    assert store.rules("javier-mac") == [{"local": "Monkey", "remote": "*"}]
    assert store.invite("s1") is None, "single use"


def test_a_computer_joining_with_our_code_is_accepted_without_a_human(store, monkeypatch):
    ctl = m.Control(lambda: 1, store, _Log())
    decided = []
    monkeypatch.setattr(m.threading, "Thread", lambda target, args, daemon: type("T", (), {"start": lambda self: decided.append(args)})())
    store.remember_invite("mine", [], 10 ** 15)
    pending = {"pending": [{"sessionId": "mine", "role": "env", "envName": "javier-mac"},
                           {"sessionId": "phone", "role": "device", "envName": "x"},
                           {"sessionId": "other", "role": "env", "envName": "y"}]}
    ctl._on(m.PAIR_PENDING_TOPIC, json.dumps(pending).encode())
    assert decided == [(m.PAIR_DECIDE, {"sessionId": "mine", "accept": True})], "only our own computer invitations, never a phone's"


@pytest.fixture
def main(tmp_path, monkeypatch):
    import backend.main as main
    monkeypatch.setattr(main, "_machine_rules", m.RuleStore(tmp_path / "rules.json", main.load_json, main.save_json))
    return main


def test_a_send_this_side_does_not_allow_is_refused_with_the_way_to_allow_it(main, monkeypatch):
    main._machine_rules.set_rules("joel-win", [{"local": "dev-LAS", "remote": "System"}])
    monkeypatch.setattr(main._machine_control, "friends", [{"envName": "joel-win", "role": "env"}, {"envName": "uy-mac", "role": "env"}])
    assert main._machine_refusal("dev-LAS", "System@joel-win") is None
    why = main._machine_refusal("Monkey", "System@joel-win")
    assert "las machines allow joel-win Monkey System" in why
    assert main._machine_refusal("Monkey", "System@uy-mac") is None, "a machine with no rules yet: everyone"
    assert main._machine_refusal("Monkey", "System") is None


def test_an_invitation_code_is_read_before_joining(main):
    code = "Te paso esto: vxpair:1?env=ba-mac&pk=b98fd7165fc8db3ca02b207b0e8bb849&t=x&role=env&r=wss%3A%2F%2Fnos.lol 👍"
    info = main._parse_invite(code)
    assert info["name"] == "ba-mac" and info["fingerprint"] == "B98F·D716·5FC8·DB3C" and info["uri"].endswith("nos.lol")
    with pytest.raises(main.HTTPException):
        main._parse_invite("vxpair:1?env=ba-mac&pk=aa&t=x&role=device")
    with pytest.raises(main.HTTPException):
        main._parse_invite("vxfriend:ba-mac:abc")


def test_las_machines_allow_on_an_everyone_machine_says_how_to_restrict(monkeypatch):
    from cli.commands import machines as cmd
    puts = []
    monkeypatch.setattr(cmd.api, "get", lambda path: {"machines": [{"name": "uy-mac", "rules": [{"local": "*", "remote": "*"}]}]})
    monkeypatch.setattr(cmd.api, "put", lambda path, data: puts.append(data) or {"name": "uy-mac", "rules": data["rules"]})
    out = CliRunner().invoke(cmd.machines, ["allow", "uy-mac", "Monkey", "*"])
    assert puts == [] and "las machines close uy-mac" in out.output
    CliRunner().invoke(cmd.machines, ["close", "uy-mac"])
    assert puts == [{"rules": []}]


def test_vortexias_rules_are_the_ones_shown_and_checked_once_it_keeps_them(main, monkeypatch):
    main._machine_rules.set_rules("javier-mac", [{"local": "*", "remote": "*"}])
    monkeypatch.setattr(main._machine_control, "friends", [{"envName": "javier-mac", "role": "env", "rules": [{"local": "Coach", "remote": "*"}], "fingerprint": "AAAA·BBBB"}])
    assert main._rules_for("javier-mac") == [{"local": "Coach", "remote": "*"}]
    assert main._machine_refusal("Monkey", "x@javier-mac") and main._machine_refusal("Coach", "x@javier-mac") is None
    assert main._machine_view(main._machine_control.friends[0])["fingerprint"] == "AAAA·BBBB"


# ── an agent's link (docs/adr/0012) ──

def test_an_agents_link_names_its_agent_and_vortexia_gets_the_code_without_it(main):
    info = main._parse_invite("vxpair:1?env=uy-mac&pk=b98fd7165fc8db3ca02b207b0e8bb849&t=x&role=env&r=wss%3A%2F%2Fnos.lol&a=Coach%20Bot")
    assert info["agent"] == "Coach Bot" and info["name"] == "uy-mac"
    assert "&a=" not in info["uri"] and info["uri"].endswith("nos.lol")


def test_a_link_that_re_pairs_a_known_computer_adds_its_conversation_and_takes_none_away(store, monkeypatch):
    ctl = m.Control(lambda: 1, store, _Log())
    monkeypatch.setattr(ctl, "request", lambda topic, body, timeout=6.0: {"ok": True})
    store.remember_invite("s1", [{"local": "DataLake", "remote": "*"}], 10 ** 15, "DataLake",
                          {"uy-mac": [{"local": "dev-LAS", "remote": "System"}]})
    ctl._on(m.PAIR_EVENTS_TOPIC, json.dumps({"type": "paired", "sessionId": "s1", "envName": "uy-mac"}).encode())
    assert store.rules("uy-mac") == [{"local": "dev-LAS", "remote": "System"}, {"local": "DataLake", "remote": "*"}]
    store.remember_invite("s2", [{"local": "DataLake", "remote": "*"}], 10 ** 15, "DataLake", {"uy-mac": m.EVERYONE})
    ctl._on(m.PAIR_EVENTS_TOPIC, json.dumps({"type": "paired", "sessionId": "s2", "envName": "uy-mac"}).encode())
    assert store.rules("uy-mac") == m.EVERYONE, "everyone with everyone stays everyone"


def _agents(main, tmp_path, monkeypatch, *names):
    registry = {}
    for n in names:
        d = tmp_path / n
        d.mkdir()
        (d / ".las-agent.json").write_text(json.dumps({"name": n}))
        registry[n] = {"path": str(d)}
    reg = tmp_path / "registry.json"
    reg.write_text(json.dumps(registry))
    monkeypatch.setattr(main, "REGISTRY_FILE", reg)
    monkeypatch.setattr(main, "_me", lambda: {"name": "ba-mac", "fingerprint": ""})


def test_a_link_from_this_same_computer_just_makes_the_two_agents_friends(main, tmp_path, monkeypatch):
    _agents(main, tmp_path, monkeypatch, "System", "DataLake")
    req = type("R", (), {"client": type("C", (), {"host": "127.0.0.1"})()})()
    res = main.join_machine(main.JoinRequest(code="vxpair:1?env=ba-mac&pk=aa&t=x&role=env&a=DataLake", agent="System"), req)
    assert res["state"] == "here" and res["friend"] == "DataLake"
    assert [f["name"] for f in main._friends_view("System")["friends"]] == ["DataLake"]


def test_a_connection_is_handed_to_the_agent_who_should_have_it_and_its_rule_follows(main, tmp_path, monkeypatch):
    _agents(main, tmp_path, monkeypatch, "System", "Coach")
    monkeypatch.setattr(main._machine_control, "friends", [{"envName": "javier-mac", "role": "env"}])
    monkeypatch.setattr(main._machine_control, "push_rules", lambda env: None)
    main._machine_rules.set_rules("javier-mac", [{"local": "System", "remote": "Tito"}])
    main._link_friend("System", "Tito@javier-mac", True, trusted=True)
    res = main.move_friend("System", "Tito@javier-mac", main.MoveFriendRequest(to="Coach"))
    assert [f["name"] for f in res["from"]["friends"]] == [] and [f["name"] for f in res["to"]["friends"]] == ["Tito@javier-mac"]
    assert main._machine_rules.rules("javier-mac") == [{"local": "Coach", "remote": "Tito"}]
