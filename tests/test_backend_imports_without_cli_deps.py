"""The backend runs in its own venv (backend/requirements.txt), which has no
`requests`. Whatever cli module the backend imports must load without it —
uy-mac's home page came up empty because /society/state imported
cli.commands.page, whose package __init__ imported requests at module level."""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

CODE = """
import sys
sys.modules['requests'] = None  # as in the backend venv: import requests -> ImportError
from cli.commands.page import on_color
from cli.commands import page
from cli import society, hierarchy
assert on_color('#000000') == '#ffffff'
print('ok')
"""


def test_cli_modules_the_backend_uses_import_without_requests():
    r = subprocess.run([sys.executable, "-c", CODE], cwd=ROOT, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "ok"
