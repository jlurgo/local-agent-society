import json

import backend.neighbors as nb


def test_a_neighbors_hold_lapses_on_its_own():
    now = [0.0]
    holds = nb.RemoteHolds(ttl_s=30, clock=lambda: now[0])
    holds.record("uy-mac", True)
    assert holds.held() and holds.holders() == ["uy-mac"]
    now[0] = 29.9
    assert holds.held()
    now[0] = 30.1
    assert not holds.held(), "a lost release can't silence this machine for good"


def test_a_release_ends_the_hold_at_once():
    holds = nb.RemoteHolds()
    holds.record("uy-mac", True)
    holds.record("uy-mac", False)
    assert not holds.held()


def test_only_neighbors_mic_holds_count():
    msg = {"from": "joel-win", "signal": nb.mic_hold_signal(True)}
    assert nb.parse_recv(msg, ["uy-mac"]) is None, "a friend in another city keeps talking"
    assert nb.parse_recv({**msg, "from": "uy-mac"}, ["uy-mac"]) == ("uy-mac", True)
    assert nb.parse_recv({"from": "uy-mac", "signal": {"type": "other"}}, ["uy-mac"]) is None
    assert nb.parse_recv("junk", ["uy-mac"]) is None


def test_the_neighbor_list_persists(tmp_path):
    path = tmp_path / "nearby.json"
    load = lambda p, d: json.loads(p.read_text()) if p.exists() else d
    save = lambda p, data: p.write_text(json.dumps(data))
    lst = nb.NeighborList(path, load, save)
    lst.add("uy-mac"); lst.add("uy-mac"); lst.add("ba-win")
    assert nb.NeighborList(path, load, save).all() == ["ba-win", "uy-mac"]
    assert lst.remove("ba-win") == ["uy-mac"]
    assert nb.valid_env("uy-mac") and not nb.valid_env("Bad Name")


def test_parse_speaking_only_from_neighbors():
    assert nb.parse_speaking({"from": "uy-mac", "signal": nb.speaking_signal(True)}, ["uy-mac"]) == ("uy-mac", True)
    assert nb.parse_speaking({"from": "x", "signal": nb.speaking_signal(True)}, ["uy-mac"]) is None
    assert nb.parse_speaking({"from": "uy-mac", "signal": nb.mic_hold_signal(True)}, ["uy-mac"]) is None
    assert nb.parse_recv({"from": "uy-mac", "signal": nb.speaking_signal(True)}, ["uy-mac"]) is None


def test_floor_one_voice_at_a_time_across_machines():
    from backend import neighbors as n
    # nobody speaking: go
    assert n.floor_is_mine("ba-mac", 10.0, {})
    # a neighbor already speaking before our claim: wait
    assert not n.floor_is_mine("ba-mac", 10.0, {"uy-mac": 9.0})
    # both claimed at the same moment: the lower env name goes first, on both sides
    assert n.floor_is_mine("ba-mac", 10.0, {"uy-mac": 10.2})
    assert not n.floor_is_mine("uy-mac", 10.0, {"ba-mac": 10.2})
    # no env name here: never jump in
    assert not n.floor_is_mine("", 10.0, {"uy-mac": 10.2})


def test_remote_holds_remember_when_a_turn_began():
    from backend import neighbors as n
    t = [100.0]
    h = n.RemoteHolds(ttl_s=5, clock=lambda: t[0])
    h.record("uy-mac", True)
    t[0] = 102; h.record("uy-mac", True)   # renewal keeps the start
    assert h.since("uy-mac") == 100.0
    h.record("uy-mac", False)
    assert h.since("uy-mac") is None
