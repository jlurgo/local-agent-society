"""Audio messages kept on disk (cli/audio_store.py) and their trip in a message — never transcribed."""
import os
import struct
import sys

import pytest

from cli import audio_store as store
from cli.pty_session import format_injection


def wav(path, seconds=0.1, rate=48000, mtime=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    frames = int(rate * seconds)
    data = b"\x00\x00\x00" * frames
    header = b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 3, 3, 24) + b"data" + struct.pack("<I", len(data))
    path.write_bytes(header + data)
    if mtime:
        os.utime(path, (mtime, mtime))
    return path


def test_defaults_are_ten_untouched_lossless_after_and_a_budget_and_no_quality_setting(tmp_path):
    s = store.load_settings(tmp_path)
    assert s == {"keep_raw": 10, "older": "lossless", "budget_gb": 20.0}
    store.settings_file(tmp_path).write_text('{"quality": "voice"}')
    assert "quality" not in store.load_settings(tmp_path), "an old quality setting is ignored: one default for everyone"
    assert store.save_settings({"keep_raw": 3, "older": "bogus", "budget_gb": -1}, tmp_path)["keep_raw"] == 3
    assert store.load_settings(tmp_path)["older"] == "lossless" and store.load_settings(tmp_path)["budget_gb"] == 0.1


@pytest.mark.skipif(sys.platform != "darwin", reason="afconvert is macOS")
def test_only_recordings_past_the_newest_n_are_compressed_losslessly_and_keep_their_date(tmp_path):
    store.save_settings({"keep_raw": 2}, tmp_path)
    files = [wav(tmp_path / "Robo" / "2026-12-12" / f"10000{i}-x.wav", mtime=1_000_000 + i) for i in range(4)]
    r = store.maintain(tmp_path)
    assert sorted(r["compressed"]) == sorted(str(f.with_suffix(".m4a")) for f in files[:2])
    assert files[3].exists() and files[2].exists() and not files[0].exists()
    assert int(files[0].with_suffix(".m4a").stat().st_mtime) == 1_000_000
    assert store.usage(tmp_path)["raw_count"] == 2


def test_older_keep_compresses_nothing(tmp_path):
    store.save_settings({"keep_raw": 0, "older": "keep"}, tmp_path)
    wav(tmp_path / "Robo" / "d" / "a.wav")
    assert store.maintain(tmp_path)["compressed"] == []


def test_over_budget_warns_once_a_day_and_deletes_nothing(tmp_path):
    store.save_settings({"budget_gb": 0.1, "older": "keep"}, tmp_path)
    big = tmp_path / "Robo" / "d" / "big.wav"
    big.parent.mkdir(parents=True)
    with open(big, "wb") as f:
        f.truncate(int(0.11 * 1024 ** 3))
    first = store.maintain(tmp_path, now=1000)
    assert first["warning"] and "No se borró nada" in first["warning"] and big.exists()
    assert store.maintain(tmp_path, now=2000)["warning"] is None
    assert store.maintain(tmp_path, now=1000 + store.WARN_EVERY_S)["warning"]


def test_a_typed_runtime_sees_where_the_recording_is():
    env = {"from": "Robo", "source": "human", "text": "hola", "audio": {"path": "/x/y.wav"}}
    assert format_injection(env) == "[LAS message from mic] hola [audio: /x/y.wav]"
    assert format_injection({"from": "A", "text": "hi"}) == "[LAS message from A] hi"


def test_a_page_recording_is_kept_with_its_format_read_from_the_wav(tmp_path):
    data = wav(tmp_path / "src.wav", seconds=0.5).read_bytes()
    audio = store.save_upload("Robo", data, "audio/wav", root=tmp_path / "audio", now=1_700_000_000)
    assert audio["path"].startswith(str(tmp_path / "audio" / "Robo"))
    assert audio["rate"] == 48000 and audio["channels"] == 1 and audio["duration_ms"] == 500 and audio["format"] == "wav-pcm24"
    assert os.path.exists(audio["path"])


def test_the_sidecar_says_who_where_and_how_it_sounds(tmp_path):
    import json
    audio = {"path": str(wav(tmp_path / "Robo" / "d" / "120000-ab.wav")), "duration_ms": 100, "rate": 48000, "channels": 1,
             "format": "wav-pcm24", "lang": "es"}
    side = store.write_sidecar(audio, to="Robo", origin="widget", recorded_by="Other", session="claude-1", now=1_700_000_000)
    assert side == tmp_path / "Robo" / "d" / "120000-ab.json"
    data = json.loads(side.read_text())
    assert data["type"] == "las-audio" and data["to"] == "Robo" and data["from"] == "human" and data["origin"] == "widget"
    assert data["recorded_by"] == "Other" and data["session"] == "claude-1" and data["lang"] == "es" and data["rate"] == 48000
    assert store.write_sidecar(audio, to="Robo", origin="bogus").read_text().count('"origin": "other"') == 1


def test_the_message_points_at_the_sound_and_asks_to_decode_it_in_the_agents_language(tmp_path):
    audio = {"path": "/a/Robo/d/1.wav", "duration_ms": 12_400, "lang": "es"}
    es = store.message_text(audio, "/a/Robo/d/1.json", origin="phone", spanish=True)
    assert es.startswith("🎙 Mensaje de audio") and "12 s" in es and "en español" in es and "desde el teléfono" in es
    assert "Decodificalo" in es and "/a/Robo/d/1.wav" in es and "/a/Robo/d/1.json" in es
    en = store.message_text(audio, "/x.json", origin="widget", spanish=False, parts=["/p1.m4a", "/p2.m4a"])
    assert en.startswith("🎙 Audio message") and "in Spanish" in en and "2 parts, in order: /p1.m4a, /p2.m4a" in en


def test_only_recordings_under_the_audio_folder_may_be_sent(tmp_path):
    inside = wav(tmp_path / "audio" / "Robo" / "d" / "a.wav")
    outside = wav(tmp_path / "elsewhere.wav")
    assert store.inside(inside, tmp_path / "audio")
    assert not store.inside(outside, tmp_path / "audio")
    assert not store.inside(tmp_path / "audio" / "Robo" / "d" / "missing.wav", tmp_path / "audio")


@pytest.mark.skipif(sys.platform != "darwin", reason="afconvert is macOS")
def test_compressing_a_recording_moves_its_sidecar_along(tmp_path):
    import json
    f = wav(tmp_path / "Robo" / "d" / "a.wav")
    store.write_sidecar({"path": str(f), "format": "wav-pcm24"}, to="Robo", origin="widget")
    out = store.compress(f, "lossless")
    data = json.loads(store.sidecar_of(out).read_text())
    assert data["path"] == str(out) and data["format"] == "m4a"
