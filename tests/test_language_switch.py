"""`las lang es|en` moves every agent's locale and voice together (cli/language_switch.py)."""
import json

from cli import language_switch, voice_catalog


def _agent(tmp_path, name, locale, voice):
    d = tmp_path / name
    d.mkdir()
    f = d / ".las-agent.json"
    f.write_text(json.dumps({"name": name, "locale": locale, "tts_voice": voice}))
    return f


def _read(f):
    return json.loads(f.read_text())


def test_english_voice_starts_from_the_english_part_of_the_spanish_blend(tmp_path):
    f = _agent(tmp_path, "Dev", "es-MX", "em_alex+am_onyx")
    changed = language_switch.switch("en", {"Dev": f})
    cfg = _read(f)
    assert cfg["tts_voice"] == "am_onyx" and cfg["locale"] == "en-US"
    assert cfg["languages"]["es"] == {"locale": "es-MX", "tts_voice": "em_alex+am_onyx"}
    assert changed == [{"agent": "Dev", "locale": "en-US", "tts_voice": "am_onyx", "was": "em_alex+am_onyx"}]


def test_switching_back_restores_the_exact_spanish_voice_and_keeps_the_english_one(tmp_path):
    f = _agent(tmp_path, "Dev", "es-MX", "em_alex+am_onyx")
    language_switch.switch("en", {"Dev": f})
    language_switch.switch("es", {"Dev": f})
    cfg = _read(f)
    assert (cfg["locale"], cfg["tts_voice"]) == ("es-MX", "em_alex+am_onyx")
    assert cfg["languages"]["en"]["tts_voice"] == "am_onyx"
    language_switch.switch("en", {"Dev": f})
    assert _read(f)["tts_voice"] == "am_onyx"


def test_voices_stay_unique_and_keep_their_gender_across_many_agents(tmp_path):
    spanish = [v["name"] for v in voice_catalog.catalog() if v["lang"].startswith("es") and voice_catalog.gender(v["name"]) == "male"][:40]
    files = {f"A{i:02d}": _agent(tmp_path, f"A{i:02d}", "es-ES", v) for i, v in enumerate(spanish)}
    changed = language_switch.switch("en", files)
    voices = [c["tts_voice"] for c in changed]
    assert len(changed) == len(files) and len(set(voices)) == len(voices)
    assert all(voice_catalog.gender(v) == "male" and voice_catalog.find(v)["lang"].startswith("en") for v in voices)


def test_an_agent_already_in_the_target_language_is_left_alone(tmp_path):
    f = _agent(tmp_path, "Eng", "en-US", "af_heart")
    assert language_switch.switch("en", {"Eng": f}) == []
    assert _read(f)["tts_voice"] == "af_heart"


def test_auto_changes_no_agent(tmp_path):
    f = _agent(tmp_path, "Dev", "es-MX", "em_alex")
    assert language_switch.switch("auto", {"Dev": f}) == []
    assert _read(f)["tts_voice"] == "em_alex"


def test_a_broken_file_is_never_rewritten(tmp_path):
    d = tmp_path / "Bad"; d.mkdir()
    f = d / ".las-agent.json"; f.write_text('{"name": "Bad", "locale": "es-ES",}')
    assert language_switch.switch("en", {"Bad": f}) == []
    assert f.read_text() == '{"name": "Bad", "locale": "es-ES",}'


# ── pairs(): the voice in each language, for the voice window to speak a clip in the language of its words ──

def test_pairs_gives_the_active_voice_the_kept_one_and_a_chosen_one_for_a_language_never_spoken(tmp_path):
    f = _agent(tmp_path, "Dev", "en-US", "af_sky")
    other = _agent(tmp_path, "Ops", "es-ES", "ef_dora+af_sky")   # the Spanish blend of af_sky is taken
    p = language_switch.pairs("Dev", _read(f), {"Dev": f, "Ops": other})
    assert p["en"] == {"locale": "en-US", "tts_voice": "af_sky"}
    assert p["es"]["locale"].startswith("es") and voice_catalog.find(p["es"]["tts_voice"])
    assert p["es"]["tts_voice"] != "ef_dora+af_sky", "unique among the agents of this machine, like a switch"
    assert _read(f) == {"name": "Dev", "locale": "en-US", "tts_voice": "af_sky"}, "nothing is written"
    # once a switch kept a pair, pairs() returns exactly that
    language_switch.switch("es", {"Dev": f})
    language_switch.switch("en", {"Dev": f})
    cfg = _read(f)
    assert language_switch.pairs("Dev", cfg, {"Dev": f}) == {"en": {"locale": "en-US", "tts_voice": "af_sky"},
                                                             "es": cfg["languages"]["es"]}
