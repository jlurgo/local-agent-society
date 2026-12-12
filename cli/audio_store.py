"""Dictation audio kept on disk: every mic recording, at the quality the human chose.

The widget records a raw copy of each dictation (no echo cancellation, no
noise suppression, no automatic gain: what the mic heard) and writes it here
as a WAV at the mic's own sample rate, 24-bit. The message that carries the
transcription also carries the path, so an agent — or, later, the helpers that
make music with the human's voice — can go back to the sound itself.

    ~/.las/audio/<agent>/<YYYY-MM-DD>/<HHMMSS>-<id>.wav     newest: untouched
    ~/.las/audio/<agent>/<YYYY-MM-DD>/<HHMMSS>-<id>.m4a     older: compressed

Policy (~/.las/audio/settings.json, `las audio set`):
  quality      max      WAV, native rate, 24-bit (the default)
               voice    no raw copy is kept at all (transcription only)
  keep_raw     10       the newest N recordings stay exactly as recorded
  older        lossless older ones become Apple Lossless (.m4a, about half the
                        size, bit-identical sound) — `compact` = AAC 256 kbps,
                        `keep` = leave them as WAV
  budget_gb    20       above this the human is warned (never deleted)

Nothing is ever deleted on its own: past the budget the agent's chat shows a
silent warning with what `las audio` can do about it.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

AUDIO_DIR = Path(os.getenv("LAS_AUDIO_DIR", str(Path.home() / ".las" / "audio")))
DEFAULTS = {"quality": "max", "keep_raw": 10, "older": "lossless", "budget_gb": 20.0}
CHOICES = {"quality": ("max", "voice"), "older": ("lossless", "compact", "keep")}
WARN_EVERY_S = 24 * 3600
_SAFE = re.compile(r"[^A-Za-z0-9._ -]+")


def settings_file(root: Path | None = None) -> Path:
    return (root or AUDIO_DIR) / "settings.json"


def load_settings(root: Path | None = None) -> dict:
    try:
        stored = json.loads(settings_file(root).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        stored = {}
    return clean_settings({**DEFAULTS, **(stored if isinstance(stored, dict) else {})})


def clean_settings(s: dict) -> dict:
    out = dict(DEFAULTS)
    for key, allowed in CHOICES.items():
        if s.get(key) in allowed:
            out[key] = s[key]
    try:
        out["keep_raw"] = max(0, min(int(s.get("keep_raw", DEFAULTS["keep_raw"])), 10_000))
    except (TypeError, ValueError):
        pass
    try:
        out["budget_gb"] = max(0.1, float(s.get("budget_gb", DEFAULTS["budget_gb"])))
    except (TypeError, ValueError):
        pass
    return out


def save_settings(patch: dict, root: Path | None = None) -> dict:
    merged = clean_settings({**load_settings(root), **patch})
    path = settings_file(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    stored = {k: v for k, v in json.loads(path.read_text(encoding="utf-8")).items()} if path.exists() else {}
    stored.update({k: merged[k] for k in DEFAULTS})
    path.write_text(json.dumps(stored, indent=2) + "\n", encoding="utf-8")
    return merged


def agent_dir(agent: str, root: Path | None = None) -> Path:
    name = _SAFE.sub("_", agent).strip(" .") or "agent"
    return (root or AUDIO_DIR) / name


def recordings(root: Path | None = None) -> list[Path]:
    """Every kept recording, newest first."""
    base = root or AUDIO_DIR
    if not base.exists():
        return []
    files = [p for p in base.glob("*/*/*") if p.suffix in (".wav", ".m4a", ".flac", ".webm", ".ogg") and p.is_file()]
    return sorted(files, key=lambda p: p.stat().st_mtime, reverse=True)


def usage(root: Path | None = None) -> dict:
    files = recordings(root)
    raw = [p for p in files if p.suffix == ".wav"]
    return {
        "count": len(files),
        "bytes": sum(p.stat().st_size for p in files),
        "raw_count": len(raw),
        "raw_bytes": sum(p.stat().st_size for p in raw),
        "newest": str(files[0]) if files else None,
    }


def _encoder(older: str) -> list[str] | None:
    """The command that turns a WAV into the `older` format, or None if this machine can't."""
    if sys.platform == "darwin" and Path("/usr/bin/afconvert").exists():
        return ["/usr/bin/afconvert", "-f", "m4af", "-d", "alac"] if older == "lossless" else \
               ["/usr/bin/afconvert", "-f", "m4af", "-d", "aac", "-b", "256000"]
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        return [ffmpeg, "-loglevel", "error", "-y", "-i"]
    return None


def compress(wav: Path, older: str) -> Path | None:
    """Replace `wav` by its compressed twin (same name, .m4a); keeps its date. None if it couldn't."""
    cmd = _encoder(older)
    if not cmd:
        return None
    out = wav.with_suffix(".m4a")
    tmp = wav.with_suffix(".tmp.m4a")
    if cmd[0].endswith("afconvert"):
        args = cmd + [str(wav), str(tmp)]
    else:
        codec = ["-c:a", "alac"] if older == "lossless" else ["-c:a", "aac", "-b:a", "256k"]
        args = cmd + [str(wav)] + codec + [str(tmp)]
    try:
        subprocess.run(args, check=True, capture_output=True, timeout=600)
    except (OSError, subprocess.SubprocessError):
        tmp.unlink(missing_ok=True)
        return None
    if not tmp.exists() or tmp.stat().st_size == 0:
        tmp.unlink(missing_ok=True)
        return None
    st = wav.stat()
    tmp.replace(out)
    os.utime(out, (st.st_atime, st.st_mtime))
    wav.unlink()
    return out


def maintain(root: Path | None = None, now: float | None = None) -> dict:
    """Apply the policy: compress raw recordings past the newest `keep_raw`, then check the budget.

    Returns the usage, what was compressed, and a `warning` (text) when the
    folder is over budget and the human wasn't warned in the last day.
    """
    base = root or AUDIO_DIR
    s = load_settings(base)
    compressed = []
    if s["older"] != "keep":
        files = recordings(base)
        for wav in [p for p in files[s["keep_raw"]:] if p.suffix == ".wav"]:
            if compress(wav, s["older"]):
                compressed.append(str(wav.with_suffix(".m4a")))
    use = usage(base)
    budget = int(s["budget_gb"] * 1024 ** 3)
    warning = None
    if use["bytes"] > budget:
        stamp = base / ".warned"
        t = now if now is not None else time.time()
        try:
            last = float(stamp.read_text())
        except (OSError, ValueError):
            last = None
        if last is None or t - last >= WARN_EVERY_S:
            stamp.parent.mkdir(parents=True, exist_ok=True)
            stamp.write_text(str(t))
            warning = (f"⚠️ Audios: {use['bytes'] / 1024 ** 3:.1f} GB guardados, más que el límite de {s['budget_gb']:g} GB. "
                       f"`las audio` muestra qué ocupa lugar; `las audio compress` comprime los viejos, "
                       f"`las audio set --budget-gb N` sube el límite. No se borró nada.")
    return {**use, "settings": s, "compressed": compressed, "budget_bytes": budget, "warning": warning}


# ── Recordings that arrive as a file (the agent's page) ──────────────────────
EXT = {"audio/wav": ".wav", "audio/x-wav": ".wav", "audio/wave": ".wav", "audio/webm": ".webm",
       "audio/ogg": ".ogg", "audio/mp4": ".m4a", "audio/x-m4a": ".m4a", "audio/flac": ".flac"}
PAGE_ENV = "local-page"   # the inbox folder (and `from`) of clips recorded by a page on this machine


def device_inbox() -> Path:
    """Where the widget's device-audio consumer picks clips up (widget-electron/lib/deviceAudio.js)."""
    first = (os.getenv("VORTEXIA_DEVICE_INBOX") or "").split(os.pathsep)[0]
    return Path(first) if first else Path(__file__).resolve().parents[2] / "vortexia" / "data" / "device-inbox"


def wav_info(data: bytes) -> dict:
    """{rate, channels, duration_ms} from a PCM WAV header, {} if it isn't one."""
    import struct
    if len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        return {}
    pos, info = 12, {}
    while pos + 8 <= len(data):
        cid, size = data[pos:pos + 4], struct.unpack("<I", data[pos + 4:pos + 8])[0]
        if cid == b"fmt " and size >= 16:
            _fmt, ch, rate, byte_rate = struct.unpack("<HHII", data[pos + 8:pos + 20])
            info.update(channels=ch, rate=rate, byte_rate=byte_rate)
        if cid == b"data" and info.get("byte_rate"):
            n = min(size, len(data) - pos - 8)
            return {"rate": info["rate"], "channels": info["channels"], "duration_ms": int(n * 1000 / info["byte_rate"])}
        pos += 8 + size + (size & 1)
    return {}


def save_upload(agent: str, data: bytes, mime: str, session: str | None = None,
                root: Path | None = None, inbox: Path | None = None, now: float | None = None) -> dict:
    """Keep a recording sent as a file, then queue it for transcription to `agent`.

    The kept copy is hard-linked into the device inbox (a copy if links can't
    be made), so the consumer deleting its clip after delivery leaves the
    recording here. The sidecar is written last, atomically: the consumer
    scans for it.
    """
    import hashlib
    import secrets
    t = now if now is not None else time.time()
    ext = EXT.get(mime, ".audio")
    stamp = time.localtime(t)
    folder = agent_dir(agent, root) / time.strftime("%Y-%m-%d", stamp)
    folder.mkdir(parents=True, exist_ok=True)
    kept = folder / f"{time.strftime('%H%M%S', stamp)}-{secrets.token_hex(4)}{ext}"
    kept.write_bytes(data)
    info = wav_info(data) if ext == ".wav" else {}
    audio = {"path": str(kept), "format": "wav" if ext == ".wav" else ext.lstrip("."), **info}
    sha = hashlib.sha256(data).hexdigest()
    box = (inbox or device_inbox()) / PAGE_ENV
    box.mkdir(parents=True, exist_ok=True)
    clip = box / f"{sha}{ext}"
    if not clip.exists():
        try:
            os.link(kept, clip)
        except OSError:
            shutil.copyfile(kept, clip)
    notice = {"type": "device-audio", "from": PAGE_ENV, "label": "page", "path": str(clip), "sha256": sha, "mime": mime,
              "target": {"agent": agent, **({"session": session} if session else {})},
              "capturedAt": int(t * 1000), "kept": audio,
              **({"durationMs": info["duration_ms"]} if info.get("duration_ms") else {})}
    tmp = box / f".{sha}.json.tmp"
    tmp.write_text(json.dumps(notice), encoding="utf-8")
    tmp.replace(box / f"{sha}.json")
    return {"audio": audio, "queued": str(clip)}
