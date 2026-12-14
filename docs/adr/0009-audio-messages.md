# ADR 0009 — Audio messages: LAS passes the human's voice through, never transcribes it

- Status: accepted, 2026-12-14
- Decided by: José (dictated, 2026-12-14)

## Context

Until v1.5.23 every mic recording was turned into text by LAS itself: a local
Whisper (`@xenova/transformers`, `whisper-base`, ~140 MB) inside the widget
process, a live preview pass every 1.5 s, a vocabulary fixer
(`cli/vocabulary.py`, `POST /dictation/fix`), a hidden decoder window for the
phone's AAC clips, and a page→widget detour (the page's WAV went through the
device inbox only so the widget could transcribe it). It was costly on the
Mac, often wrong, and it put an AI inside a tool whose point is to give AI
agents a life, a voice and an order — not to be one. Claude and Codex decode
audio better than LAS ever did.

## Decision

LAS captures, keeps and **passes the sound through**. The agent decodes it.

1. **Capture**, plainly and well: WAV, the mic's own sample rate, 24-bit,
   mono or stereo as captured, no echo cancellation, noise suppression or
   automatic gain (a phone sends AAC `.m4a`, kept as it came). Chosen for
   editing later, not for a recognizer. No quality setting: one default for
   every agent (the old `quality` key is ignored).
2. **Keep** every recording in `~/.las/audio/<agent>/<date>/HHMMSS-id.wav`,
   with a sidecar `HHMMSS-id.json` (`"type": "las-audio"`, `version`, `path`,
   `parts`, `to`, `from: "human"`, `origin`: widget | page | home | phone,
   `recorded_by`, `session`, `via`, `recorded_at`, `format`, `rate`,
   `channels`, `duration_ms`, `lang`). `lang` is the language the human chose
   to speak in (widget pref, or the page's EN | ES): a hint that saves the
   decoder a guess. The disk policy (`keep_raw`, `older`, `budget_gb`) is
   unchanged and moves the sidecar along when it compresses a file.
3. **Deliver** through one backend path, `_deliver_audio`:
   `POST /agents/{name}/audio` (a recording already in the audio folder: the
   widget's mic, the phone's clips) and `POST /agents/{name}/voice` (a page or
   the LAS home uploads the WAV; no detour through the widget any more). The
   envelope is a mic message (`source: human`, `from = to`), `kind: "audio"`,
   its `audio` ref (`path`, `meta`, `lang`, `duration_ms`, …) and one line of
   text in the recipient's language: "🎙 Mensaje de audio para vos (12 s, en
   español, desde el widget). Decodificalo y actuá según lo que dice: <wav> —
   sus datos: <json>". Routing (`sessions.target`), the chat, the widget's mic
   bubble and the phone's answer route (`via`) work as before. A shell child
   prints an audio message, never runs it (it is not `kind=command`).
4. **Removed**: the widget's Whisper and its model cache (deleted at start),
   the live preview, the "dictate into the ⌨ box" draft, the non-speech
   filter, the decoder window, `cli/vocabulary.py`, `las vocab`,
   `POST /dictation/fix`, and the `@xenova/transformers` / `sharp`
   dependencies. The ⌨ box stays for typing.
5. **The agent decodes.** The `las-agent` skill tells every agent how: a local
   speech-to-text such as OpenAI Whisper (`whisper <file> --model turbo
   --language <lang> --output_format txt`), then act on what was said. Voice
   sessions (ADR 0008) get the same instruction; "nueva conversación" is now
   recognized by the agent, which answers `[las-new-conversation]`.

## Consequences

- No AI runs inside LAS; the widget is lighter (no ONNX, no 140 MB model) and
  `las update` alone brings this to every machine.
- Decoding costs move to the agent's machine and tooling. Neither Claude Code
  nor Codex hears audio natively today, so an agent needs a speech-to-text CLI
  (`brew install openai-whisper`); without one it says so and asks the human
  to type. When a runtime gains native audio input, nothing in LAS changes.
- The human's recordings are first-class, standard files with their data
  beside them — ready for the audio-editing helpers to come.
- The phone app's `device-audio-result` no longer carries `text`/`chars`; an
  ok result says `delivered: "audio"`.
