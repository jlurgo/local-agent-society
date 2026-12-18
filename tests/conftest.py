"""
Keeps the suite out of the production log: backend/logging_config.py
opens backend/logs/backend.log at import, and every test that imports
backend.main would otherwise leave its fake agents' TTS warnings there for
an operator to misread. The override must be in place before that first
import, hence at conftest import time.

(It used to also write every run's results into docs/boarding.html; that page
is now a feature guide and carries no test results.)
"""
import os
import tempfile

os.environ.setdefault("LAS_BACKEND_LOG_DIR", tempfile.mkdtemp(prefix="las-backend-test-logs-"))
# Importing backend/main.py must not start fetching GitHub in the background (backend/updates.py).
os.environ.setdefault("LAS_NO_UPDATE_CHECK", "1")
os.environ.setdefault("LAS_NO_WIDGET_WATCHDOG", "1")  # importing backend/main.py must never reopen the real widget


import pytest


@pytest.fixture(autouse=True)
def _isolated_las_settings(tmp_path_factory):
    """`las lang` lives in ~/.las/settings.json: no test reads (or writes) the operator's real one.
    Its own MonkeyPatch: fixtures that call `monkeypatch.undo()` mid-setup must not undo this."""
    from cli import society
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(society, "SETTINGS_FILE", tmp_path_factory.mktemp("las-settings") / "settings.json")
        yield


@pytest.fixture(autouse=True)
def _no_pinned_session_agent(monkeypatch):
    # `las claude` pins LAS_SESSION_AGENT_DIR into os.environ (tested launches do too), and a real session running
    # the suite carries it: either would make every cwd-based lookup answer the pinned agent.
    monkeypatch.delenv("LAS_SESSION_AGENT_DIR", raising=False)
