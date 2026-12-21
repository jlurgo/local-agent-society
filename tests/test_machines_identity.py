"""Inviting or joining a computer needs this one to have a society identity (vortexia.env): without it,
vortexia never answers a pairing request, and the human must be told that, not "it needs its update"."""
import sys
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient


class _NoStartThread(threading.Thread):
    def start(self):
        pass


@pytest.fixture
def main(monkeypatch):
    sys.path.insert(0, str(Path(__file__).parent.parent))
    sys.modules.pop("backend.main", None)
    monkeypatch.setattr(threading, "Thread", _NoStartThread)
    import backend.main as main
    monkeypatch.undo()
    monkeypatch.setattr(main, "_loopback_only", lambda _request: None)
    return main


CODE = "vxpair:1?env=ba-mac&pk=" + "b98fd7165fc8db3ca02b" * 3 + "&t=abc&role=env"


def test_without_an_identity_both_say_so_at_once(main, monkeypatch):
    monkeypatch.setattr(main, "_me", lambda: {"name": "", "fingerprint": ""})
    asked = []
    monkeypatch.setattr(main._machine_control, "request", lambda *a, **k: asked.append(a) or None)
    client = TestClient(main.app)
    for path, body in (("/machines/join", {"code": CODE}), ("/machines/invite", {})):
        r = client.post(path, json=body)
        assert r.status_code == 409, path
        assert "no society identity yet" in r.json()["detail"] and "vortexia.env" in r.json()["detail"]
    assert asked == [], "vortexia is never asked: it could not answer"


def test_with_an_identity_a_silent_vortexia_is_still_reported_as_such(main, monkeypatch):
    monkeypatch.setattr(main, "_me", lambda: {"name": "javi-mac", "fingerprint": "AAAA"})
    monkeypatch.setattr(main._machine_control, "request", lambda *a, **k: None)
    r = TestClient(main.app).post("/machines/join", json={"code": CODE})
    assert r.status_code == 503 and "can't join with a code yet" in r.json()["detail"]
