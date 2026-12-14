# Handoff — dev-LAS, 2026-12-14

Written at the end of a long session (LAS v1.5.8 → v1.5.23, all pushed to `main`, both Macs updated).
Start here in the next session. Priorities first; the long-term vision is at the end, to take lightly.

---

## 1. TOP PRIORITY — audio is passed through, never transcribed by LAS

José's decision (2026-12-14, in his words, condensed):

> We no longer turn audio into text. LAS only captures the audio file, in good quality (normal for a Mac or PC,
> nothing exotic, the best of the options we have), and sends a message through the channel like today, saying
> "decode this audio — message from X", or pointing to a JSON / folder with the audio and its data. Transcription
> costs a lot here and is not good; Claude and Codex do it much better. It is an AI task, and LAS is a tool *for*
> AI, not an AI provider. LAS gives agents life, context, order, expression, identity, style, vibe.

### What to do

Review **the whole audio flow, end to end**, and replace every transcription by a pass-through:

1. **Capture** — good quality, plain: the device's native rate, mono or stereo as captured, lossless (WAV) or a
   high-bitrate standard codec; no echo cancellation / noise suppression / auto-gain games. Every capture point:
   - the widget mic (`widget-electron/renderer/widget.js` — record → `blobToMono16kPCM` → `transcribeAudio`;
     16 kHz mono is a Whisper format, not a quality choice: drop it),
   - the agent page's mic (`cli/page_template.html`, 24-bit WAV at the mic's rate → `POST /agents/{name}/voice`),
   - the LAS home page's one mic (`cli/society_template.html`, same endpoint),
   - the phone app's clips (LasMobile; same inbox),
   - voice sessions (`POST /agents/{name}/sessions/voice`, `cli/voice_session.py`).
2. **Keep** — `cli/audio_store.py` already keeps every recording in `~/.las/audio/<agent>/<date>/`. Make that the
   one place, with a small JSON beside each clip (who, to whom, when, duration, format, page/widget/phone, session).
3. **Deliver** — the channel message carries no transcript: something like
   `kind="audio"`, text "Audio message from José — decode it: /Users/…/143521-af6f8b79.wav (47 s)", with the
   `audio=` / `audio_s=` attributes the channel already has (see the `<channel … audio="…" audio_s="…">` events),
   or a path to the JSON. The agent (Claude, Codex) listens/decodes it itself.
4. **Remove LAS's transcription**: the Whisper pipeline in the widget (`widget-electron/main.js` ~L2583,
   `Xenova/whisper-base`, its model cache), the "transcriber inbox" the backend hands clips to
   (`backend/main.py` `agent_voice` docstring, `audio_store.save_upload(... queued)`), `/dictation/fix` and
   `cli/vocabulary.py` (they only exist to repair transcripts), the backlog digest of clips if it depends on text
   (`backend/speech_digest.py`). Check what else imports them before deleting. Remote users must get this by
   `las update` alone (and the Whisper model cache can be cleaned).
5. **Notifications too** — review the notification flow (the "sent" / "listening" / "sending" feedback in widget,
   pages and phone; what the agent receives; what the human sees when the agent got the audio). It must stay
   honest: the human sees "sent to X", the agent gets "audio from José", nothing pretends there is a transcript.
6. **Tell the agents** — update `.claude/skills/las-agent/SKILL.md` (and `CLAUDE.md` if it mentions dictation
   text): a mic message is an audio file to decode, how to read its JSON, how to reply. Then broadcast to every
   agent of both Macs (System@uy-mac relays to uy-mac).

Open questions to settle quickly (decide, don't stall — memory rule "be autonomous"):
- Can every runtime decode audio? Claude Code: check how a session can listen to a .wav (a tool, a skill, a
  provider-side feature). Codex: same. If one cannot yet, say so plainly to José with the options.
- Format: WAV 24-bit at native rate is the simplest lossless choice; if size matters, FLAC or Opus at high
  bitrate. Pick one, document it.

## 2. Then — the phone app looks exactly like LAS (LasMobile)

Asked to LasMobile on 2026-12-14 (no reply yet): the app shows the same LAS pages (`/device/society/`,
`/device/agents/<name>/page/`) as the phone-size version of the LAS home, same template and aesthetic (cover,
halftone, color slabs, the dock without its mic), and **several computers**: each machine's society one under the
other (machine name as a band title), or a machine picker — never a plain list. Read the reply, agree on what LAS
must serve (e.g. an endpoint listing paired machines, or a stacked page), build our side.

## 3. Smaller pending items

- **Agents without a page** (System, VisitasPSR…) show the plain "Todavía no tiene página" box, which José
  called unacceptable: render a cover in the agent-page style instead (when `communication.html` is missing,
  `_page_response` can render `cli.commands.page._render(config, "page", 0)` in memory; the home's zoom then
  always uses the iframe).
- **The LAS home page** should reach the level of the agents' cards: redo it following `las-design` (the skill
  written this session), not patch it.
- **Dictation language** does not follow EN | ES (widget `prefs.micLanguage`, default `es`). Moot once audio is
  passed through (item 1): the agent decodes whatever language was spoken.
- **Not verified yet**: `las lang en` on the real agents (it moves every voice and tells live sessions; simulated
  on copies of the 28 configs: unique, same gender, exact round trip); release-to-send after dragging the home mic
  onto another agent; Windows changes (install.ps1 skills loop, ancestor-process check; winbench unreachable).
- **Bilingual pages**: done by AppDelSur, billing, coach, DataLake, dev-relay-agents, dev-relay-api,
  dev-simulator, dev-ui, RuGIAR, sim-site; "nothing to do" from System, Wavi, Monkey, System@uy-mac;
  relay-infra and dev-bedside deferred. The rest have the request in their mailbox.
- **Joel Salinas** (Windows): waiting for his `vxfriend:joel-win:…` code, then `las pair <code>`.
- **Code cleanup** (Fable's list): `bindMic` single use, unused T keys (`noPage`, `focusNote`), `.band > .note`,
  unused CSS vars (`--ease`, `--ok`, `--warn` in the home), `MINT` duplicating `--mint`, stale comments,
  `_las_locale` repeated, duplicated share message, `install.sh` ignoring `LAS_LANG`, JS shared by both templates.

## 4. Long-term vision — take it lightly

Ideas José mentioned; keep them in mind, don't build them unasked:
- A **settings wheel** in the dock; for now it would open the widget's settings (all panels). Language could move
  into it as one more setting.
- The LAS design as a living, professional standard nourished by the web (`las-design` is its seed).
- The phone app and every screen as one consistent magazine across machines.

## 5. What this session shipped (for reference)

| version | what |
|---|---|
| 1.5.8–1.5.13 | float control, bilingual cards (`data-l`), terminal from the widget fixed (ancestor check, Windows too), every agent gets a card, peer vs container friendship |
| 1.5.14–1.5.16 | home redesign (LAS flush left, halftone, navy under the agents, pinned cards), lighter `las update` |
| 1.5.17–1.5.18 | PTY deadlock fix (`las codex`), home mic neutral at rest + drag to retarget, topics removed |
| 1.5.19 | home empty on uy-mac: backend venv lacked `requests` (lazy import) |
| 1.5.20 | home responsive for a big monitor zoomed out |
| 1.5.21 | **the dock**: EN/ES + mic + float fold as one object, bottom right, home and agent pages |
| 1.5.22 | **`las lang es|en` switches every agent's voice and locale** (`languages.es/en` in `.las-agent.json`, `cli/language_switch.py`), 183 English pair blends |
| 1.5.23 | **`las-design` skill** (look, halftone, dock, bilingual, all-terrain responsive); agent cards full width; home mic back to white on release, gradual ink |
