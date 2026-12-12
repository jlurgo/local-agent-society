"""Dictation audio kept on disk (cli/audio_store.py) and its trip in a message."""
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


def test_defaults_are_max_quality_ten_untouched_lossless_after_and_a_budget(tmp_path):
    s = store.load_settings(tmp_path)
    assert s == {"quality": "max", "keep_raw": 10, "older": "lossless", "budget_gb": 20.0}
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


def test_a_page_recording_is_kept_and_queued_for_the_widgets_transcriber(tmp_path):
    import json
    data = wav(tmp_path / "src.wav", seconds=0.5).read_bytes()
    out = store.save_upload("Robo", data, "audio/wav", root=tmp_path / "audio", inbox=tmp_path / "inbox", now=1_700_000_000)
    kept = tmp_path / "audio" / "Robo"
    assert out["audio"]["path"].startswith(str(kept)) and out["audio"]["rate"] == 48000 and out["audio"]["duration_ms"] == 500
    notice = json.loads(next((tmp_path / "inbox" / "local-page").glob("*.json")).read_text())
    assert notice["type"] == "device-audio" and notice["target"] == {"agent": "Robo"} and notice["kept"]["path"] == out["audio"]["path"]
    # the consumer deletes its clip after delivery: the kept recording stays
    os.unlink(notice["path"])
    assert os.path.exists(out["audio"]["path"])
