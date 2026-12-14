"""Audio messages: every mic recording, kept on disk and passed through as sound.

LAS never turns audio into text (docs/adr/0009). A recording — from the
widget's mic, an agent page, the LAS home, a paired phone — is kept here as
the human made it, with a small JSON beside it, and the recipient agent is
sent a message that points at it: "an audio message for you, decode it". The
agent (Claude, Codex, …) does the listening; LAS is a tool for AI, not one.

    ~/.las/audio/<agent>/<YYYY-MM-DD>/<HHMMSS>-<id>.wav     the recording
    ~/.las/audio/<agent>/<YYYY-MM-DD>/<HHMMSS>-<id>.json    its data (sidecar)

The format is plain and standard, chosen for editing later, not for a
recogniser: WAV, the mic's own sample rate, 24-bit, mono or stereo as
captured, no echo cancellation, noise suppression or automatic gain. A phone
sends AAC (.m4a), kept as it came. There is no quality setting: one good
default for every agent.

Policy (~/.las/audio/settings.json, `las audio set`), only about disk space:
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
DEFAULTS = {"keep_raw": 10, "older": "lossless", "budget_gb": 20.0}
CHOICES = {"older": ("lossless", "compact", "keep")}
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
    _repoint_sidecar(wav, out)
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


# ── Recordings that arrive as a file (a page, the LAS home) ──────────────────
EXT = {"audio/wav": ".wav", "audio/x-wav": ".wav", "audio/wave": ".wav", "audio/webm": ".webm",
       "audio/ogg": ".ogg", "audio/mp4": ".m4a", "audio/x-m4a": ".m4a", "audio/flac": ".flac"}


def wav_info(data: bytes) -> dict:
    """{rate, channels, bits, duration_ms} from a PCM WAV header, {} if it isn't one."""
    import struct
    if len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        return {}
    pos, info = 12, {}
    while pos + 8 <= len(data):
        cid, size = data[pos:pos + 4], struct.unpack("<I", data[pos + 4:pos + 8])[0]
        if cid == b"fmt " and size >= 16:
            _fmt, ch, rate, byte_rate, _align, bits = struct.unpack("<HHIIHH", data[pos + 8:pos + 24])
            info.update(channels=ch, rate=rate, byte_rate=byte_rate, bits=bits)
        if cid == b"data" and info.get("byte_rate"):
            n = min(size, len(data) - pos - 8)
            return {"rate": info["rate"], "channels": info["channels"], "bits": info["bits"],
                    "duration_ms": int(n * 1000 / info["byte_rate"])}
        pos += 8 + size + (size & 1)
    return {}


def save_upload(agent: str, data: bytes, mime: str, root: Path | None = None, now: float | None = None) -> dict:
    """Keep a recording sent as a file under `agent`'s folder; → its {path, format, rate, …}."""
    import secrets
    t = now if now is not None else time.time()
    ext = EXT.get(mime, ".audio")
    stamp = time.localtime(t)
    folder = agent_dir(agent, root) / time.strftime("%Y-%m-%d", stamp)
    folder.mkdir(parents=True, exist_ok=True)
    kept = folder / f"{time.strftime('%H%M%S', stamp)}-{secrets.token_hex(4)}{ext}"
    kept.write_bytes(data)
    info = wav_info(data) if ext == ".wav" else {}
    fmt = f"wav-pcm{info['bits']}" if info.get("bits") else ("wav" if ext == ".wav" else ext.lstrip("."))
    return {"path": str(kept), "format": fmt, **{k: v for k, v in info.items() if k != "bits"}}


# ── The sidecar and the message ──────────────────────────────────────────────
ORIGINS = ("widget", "page", "home", "phone", "other")


def sidecar_of(path: str | Path) -> Path:
    return Path(path).with_suffix(".json")


def inside(path: str | Path, root: Path | None = None) -> bool:
    """Is `path` a recording under the audio folder (so a message may point at it)?"""
    try:
        real = Path(path).resolve(strict=True)
        return real.is_file() and real.is_relative_to((root or AUDIO_DIR).resolve())
    except (OSError, ValueError):
        return False


def write_sidecar(audio: dict, *, to: str, origin: str, recorded_by: str | None = None,
                  session: str | None = None, via: str | None = None, parts: list[str] | None = None,
                  now: float | None = None) -> Path:
    """The recording's data, beside it: who it is for, where it came from, how it sounds.

    Plain JSON (`"type": "las-audio"`), so any tool — an agent decoding it, an
    audio editor's script later — reads it without LAS.
    """
    t = now if now is not None else time.time()
    data = {
        "type": "las-audio", "version": 1,
        "path": audio["path"],
        **({"parts": parts} if parts and len(parts) > 1 else {}),
        "to": to,
        "from": "human",
        "origin": origin if origin in ORIGINS else "other",
        **({"recorded_by": recorded_by} if recorded_by and recorded_by != to else {}),
        **({"session": session} if session else {}),
        **({"via": via} if via else {}),
        "recorded_at": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(t)),
        **{k: audio[k] for k in ("format", "rate", "channels", "duration_ms", "lang") if audio.get(k) is not None},
    }
    out = sidecar_of(audio["path"])
    tmp = out.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(out)
    return out


def _repoint_sidecar(old: Path, new: Path) -> None:
    """A recording compressed to .m4a: its sidecar (same stem) now names the new file."""
    side = sidecar_of(old)
    try:
        data = json.loads(side.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    if data.get("path") == str(old):
        data["path"] = str(new)
        data["format"] = "m4a"
        side.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


_LANG_NAME = {"es": ("español", "Spanish"), "en": ("inglés", "English"), "pt": ("portugués", "Portuguese"),
              "fr": ("francés", "French"), "it": ("italiano", "Italian"), "de": ("alemán", "German")}
_ORIGIN_NAME = {"widget": ("el widget", "the widget"), "page": ("tu página", "your page"),
                "home": ("la página de LAS", "the LAS page"), "phone": ("el teléfono", "the phone"),
                "other": ("un micrófono", "a mic")}


def message_text(audio: dict, sidecar: Path | str, *, origin: str, spanish: bool, parts: list[str] | None = None) -> str:
    """The words the agent receives with an audio message: what it is, where, and to decode it.

    No transcript — there is none. One line, in the recipient's language.
    """
    i = 0 if spanish else 1
    bits = []
    if audio.get("duration_ms"):
        bits.append(f"{audio['duration_ms'] / 1000:.0f} s")
    lang = (audio.get("lang") or "").split("-")[0].lower()
    if lang:
        name = _LANG_NAME.get(lang, (lang, lang))[i]
        bits.append(f"en {name}" if spanish else f"in {name}")
    bits.append(("desde " if spanish else "from ") + _ORIGIN_NAME.get(origin, _ORIGIN_NAME["other"])[i])
    files = parts if parts and len(parts) > 1 else [audio["path"]]
    where = ", ".join(files)
    if spanish:
        head = f"🎙 Mensaje de audio para vos ({', '.join(bits)}). Decodificalo y actuá según lo que dice"
        many = f" — está en {len(files)} partes, en orden" if len(files) > 1 else ""
        return f"{head}{many}: {where} — sus datos: {sidecar}"
    head = f"🎙 Audio message for you ({', '.join(bits)}). Decode it and act on what it says"
    many = f" — it comes in {len(files)} parts, in order" if len(files) > 1 else ""
    return f"{head}{many}: {where} — its data: {sidecar}"
