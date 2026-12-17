"""What every page that is also a widget shares (docs/adr/0010): surface.{css,js} (sizes, transparency, door)
and panel.{css,js} (settings, keyboard),
put inside the page when it is rendered, so a page stays one file that opens anywhere."""
from __future__ import annotations

from pathlib import Path

HERE = Path(__file__).resolve().parent


def with_surface(template: str) -> str:
    for mark, kind in (("{{surface_css}}", "css"), ("{{surface_js}}", "js")):
        parts = [(HERE / f"{name}.{kind}").read_text(encoding="utf-8").rstrip("\n") for name in ("surface", "panel")]
        template = template.replace(mark, "\n".join(parts))
    return template
