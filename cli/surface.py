"""What every page that is also a widget shares (docs/adr/0010): surface.css and surface.js,
put inside the page when it is rendered, so a page stays one file that opens anywhere."""
from __future__ import annotations

from pathlib import Path

HERE = Path(__file__).resolve().parent


def with_surface(template: str) -> str:
    for mark, name in (("{{surface_css}}", "surface.css"), ("{{surface_js}}", "surface.js")):
        template = template.replace(mark, (HERE / name).read_text(encoding="utf-8").rstrip("\n"))
    return template
