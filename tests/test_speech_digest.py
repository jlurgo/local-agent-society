"""backend/speech_digest.py — which backlogs are due, and the settings' bounds."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "backend"))
import speech_digest as d  # noqa: E402


def q(*items):
    return [{"name": n, "text": t, "ts": ts} for n, t, ts in items]


def test_due_needs_both_the_count_and_the_wait():
    queue = q(("A", "1", 0), ("A", "2", 10), ("B", "x", 0), ("A", "3", 20))
    assert d.due(queue, now=29, after=3, wait_s=30) == {}
    assert d.due(queue, now=30, after=3, wait_s=30) == {"A": [0, 1, 3]}
    assert d.due(queue, now=100, after=4, wait_s=30) == {}


def test_due_is_per_agent_and_skips_muted_and_off():
    queue = q(*[("A", str(i), 0) for i in range(3)], *[("B", str(i), 0) for i in range(3)])
    assert set(d.due(queue, 60, 3, 30)) == {"A", "B"}
    assert set(d.due(queue, 60, 3, 30, skip={"B"})) == {"A"}
    assert d.due(queue, 60, 0, 30) == {}


def test_clean_settings_defaults_and_clamps():
    assert d.clean_settings(None) == d.DEFAULTS
    assert d.clean_settings({"summarize_after": "5", "summarize_wait_s": -1}) == {"summarize_after": 5, "summarize_wait_s": 0}
    assert d.clean_settings({"summarize_after": -1})["summarize_after"] == 0
    assert d.clean_settings({"summarize_after": "x"})["summarize_after"] == 2


def test_request_lists_the_clips_and_how_to_answer():
    text = d.request_text("Arca", ["on", "off"], 30)
    assert "1. on\n2. off" in text and '--name Arca' in text and "30 s" in text
    assert "for more than" not in d.request_text("Arca", ["on", "off"], 0)


def test_defaults_merge_as_soon_as_a_second_clip_arrives():
    assert d.DEFAULTS == {"summarize_after": 2, "summarize_wait_s": 0}
    assert d.due(q(("A", "hola", 5), ("A", "procesando", 5)), now=5, **{"after": 2, "wait_s": 0}) == {"A": [0, 1]}
    assert d.due(q(("A", "hola", 5)), now=5, after=2, wait_s=0) == {}


def test_the_request_says_speak_it_at_once_never_ask():
    text = d.request_text("Robo", ["uno", "dos"], 0)
    assert "the moment it is written" in text and "Never ask the user whether to speak it" in text


def test_the_request_asks_for_the_conclusion_not_the_story():
    text = d.request_text("Robo", ["creo que es A", "no era A, es B"], 0)
    assert "say it is B" in text and "not the story" in text


def test_the_request_offers_a_silent_answer_when_it_would_only_echo_the_queue():
    text = d.request_text("Robo", ["recibido"], 0)
    assert "las queue ls" in text and 'las speak --silent \"👍\" --name Robo' in text
