---
name: las-agent
description: Be a good Local Agent Society (LAS) agent. Use at the start of any session in a folder with a .las-agent.json, and whenever the user asks to see or understand something visually, in depth, on "your page" or on a card (communication.html). Covers the "las" CLI, TTS via `las speak`, ports, messages between agents, who the other agents are, and the visual page every agent keeps.
allowed-tools: Bash(las:*) Bash(cat:*)
---

# /las-agent — Local Agent Society integration

Load this skill at the start of a session to enable TTS, local-agent config reading, port safety, and inter-agent messaging via the `las` CLI.

---

## 0. What this is and why it exists

Local Agent Society exists because two problems kept breaking multi-agent work on the same machine:

1. **Port collisions.** Several Claude Code sessions, each working on its own web project, would grab the same dev-server port as another session already using it — a constant, avoidable fight over shared resources.
2. **Overlapping voices.** Every session used the same TTS voice, so when two or more terminals spoke at once, the audio overlapped and none of it was intelligible. On top of that, a voice built for one language sounds wrong reading another — an English voice reading Spanish (or vice versa) is not just accented, it's unusable.

The society's rules — a port registry, a speech queue, one voice per agent, voice language matched to text language — exist to fix exactly those two problems. See the project `CLAUDE.md` for the full civility contract; this skill is about how a local agent actually behaves session to session.

From there the agent's **page** emerged (first as a separate widget, retired 2026-12-17), and with it a shift in what this project actually is. What runs day to day isn't just a CLI: it's a business/context manager. The page's cover is a signpost — when you sit down at a different desktop or a different computer, it reminds you what you're working on there, because that desktop already has its own open tools, tabs, and a session specialized in a given piece of work.

Every agent has its own scope — whatever business it's actually working on in its own directory (see the Scope Ladder, §5, for how to state it). This document is the shared "how a member of the society behaves" — it deliberately says nothing about any one agent's particular scope. A small number of agents happen to have the society's own tooling *as* their scope (an agent working from `local-agent-society/` or from the sibling `vortexia/` repo, say) — that's a special case specific to those agents, not something every local agent shares, and it belongs in that agent's own local, repo-specific skill, not here.

---

## 1. What it means to be a local agent

If a session starts in a directory with a `.las-agent.json`, it is a member of this society, not a standalone Claude Code session. That means, concretely:

- You have one **name**, one **voice** (`tts_voice`), and a **locale** — never borrow another agent's.
- You **speak** through the queue (`las speak`), never `say` directly, and you **hear** other agents through vortexia, not through the terminal.
- You know your own **scope** and can state it at whatever level of detail is asked (see the Scope Ladder, §5) — no other agent, and no future router, should have to guess what you're for.
- You know **how to reach any other agent**, whether it's on this Mac or another one, without reinventing a mechanism that already exists (see §4 — this has burned agents before: don't assume something is missing just because you haven't used it yet).
- You act on what you hear. See §7 — waiting for explicit human permission before responding to another agent defeats the point of a society that talks to itself.

The rest of this document is the concrete "how."

---

## 2. Starting a session

### Check for a local agent config

```bash
cat .las-agent.json 2>/dev/null
```

- **If it exists:** read `name` and `locale` (its language; `tts_voice` is its Kokoro voice). Every TTS announcement this session makes must go through:
  ```bash
  las speak "<text>" --name <agent_name>
  ```
  Never call the HTTP queue directly (`POST /queue/speak`). Only the top-level model (the protagonist) speaks — Haiku/Opus subagents stay silent.
- **If it doesn't exist:** no LAS integration this session. Standard behavior.

### Presence and live delivery (vortexia → this session)

**How a session is opened decides everything.** One `las` command per runtime, run from that runtime's own terminal, in the agent's folder — it chains what the session needs (the `las` MCP server registered, presence published, its page shown — opened on this Space when it isn't open anywhere) and then hands the terminal over:

```bash
las claude [claude args]   # Claude Code with the LAS channel — THIS session, if it was opened right
las claudeRelay [args]     # the same, on the second Claude login (~/.claude-relay) — runtime claudeRelay
las codex [codex args]     # Codex's own TUI (`codex --yolo`) in a PTY; every mailbox message is typed into it
las shell [--yes] [--all]  # a terminal with no AI: messages print, kind=command ones run after y/N
las <command…>             # any program on PATH, connected with NO terminal: each message runs `<command…> '<text>'` once (`las echo Recibido:`)
las attach <command…>      # the same, but in this terminal (each run's output shows here)
las claude --headless      # Claude with NO terminal, voice only: each message = one turn of the same conversation (also claudeRelay, codex)
```

`las <command…>` connects ANY program: when the first word is not a `las` subcommand but a program on PATH, it becomes a session of the agent in this folder (runtime = its first word, e.g. `echo`; title = the command line) with NO terminal, and this terminal is free again. Every message to it runs the command once with the text as ONE more argument — `las echo Recibido:` + a typed message runs `echo Recibido: '<the text>'` (a mic message is an audio message: its line, and the file in `$LAS_AUDIO`) — and what it prints is the answer: spoken in the agent's voice for the mic, sent back to another agent, never echoed into itself. It never takes the default session: pick it in 👥 to point the mic at it; ✕ closes it; 📄 opens its log. `las attach <command…>` is the same in the foreground. Contract: docs/adr/0006-detached-sessions.md. There is no 🧭 general mic anymore: talking to a particular terminal is a task for whatever agent is listening. LAS carries no AI of its own and is coupled to no product: whatever thinks inside a connected command is that command's business.

Nothing else to type — no `las agent register`, no alias. `las claudeRelay` is `las claude --account relay`: Claude Code keeps one login per `CLAUDE_CONFIG_DIR`, so a second account (a company email) lives in `~/.claude-relay` (created on first use, CLAUDE.md/settings/skills/hooks symlinked from `~/.claude`; first run: `/login`). Any `--account NAME` works the same way → `~/.claude-NAME`, runtime `claudeName`. Both Claudes are separate sessions of the same agent — own sid, own mailbox, own status file — so one agent folder can hold `claude`, `claudeRelay`, `codex`, `shell` and connected commands at once. A conversational agent on a LOCAL model is not LAS's product either: whatever CLI provides one connects with `las <that-cli …>`. Be the expert here: when the human asks how to "connect" a terminal, an agent, Codex, a shell, the answer is one of those commands; never a pile of setup steps.

When this skill loads, run exactly one check:

```bash
las bridge status             # is this session's LAS channel armed? exit 0 = yes
```

Messages reach this session over the **LAS channel**: a Claude Code *channel* (an MCP server, `bridge/` in the local-agent-society repo, that Claude Code itself starts from `~/.claude.json` — registered by `las claude` itself, repairable with `las claude register`). It holds the agent's vortexia mailbox and pushes every message into the session the instant it arrives, whether the session is idle at the prompt or busy (then it's queued into the next turn, in order). There is no Monitor, no polling loop and no re-arming: a message shows up in context as

```
<channel source="las" sender="Robotics" origin="agent" kind="message" msg_id="..." ts="...">text</channel>
```

Treat it exactly as if the human had typed it (§7): act, then report as usual. `origin` is who spoke — `human` (a page's mic or sheet, the phone), `agent`, or `system`. Answer another agent with the channel's `reply` tool (`to` = the `sender` attribute) or `las agent send`.

**When the account's org blocks channels — messages arrive typed.** A Team/Enterprise login whose admin hasn't enabled Claude Code channels drops every channel event (Claude's MCP log says `channels not enabled by org policy`). `las claude`/`las claudeRelay` detect that from Claude's own log and start Claude inside a PTY instead, like `las codex` (`--pty` forces it, `--channel` retries the channel). Messages then arrive as prompt text you seem to have typed: `[LAS message from <sender>] <text>` (`from mic` = the human: typed, or an audio message to decode). Treat each one exactly like a channel event: act, and answer an agent with `las agent send --to <sender> "..." --from <AgentName>`. A `[las-session-title]` or mic self-test text inside one is the same housekeeping as always. In that mode `las bridge status` reports the `stdout` bridge as armed — that is correct, there is no probe to ack — and you never arm a Monitor.

**Arming — the probe.** Right after it connects, the channel pushes one probe event (`kind="probe"`, text starting with `[las-channel-probe]`). Call the `las_channel_ack` tool with its `probe_id` immediately and say nothing about it. That single round trip proves the path end-to-end, and only then does the bridge attach the mailbox — before that nothing is consumed, because a session started without the channel flag would otherwise swallow messages silently (Claude Code drops channel events it wasn't told to accept, with no error). The probe is a liveness check, not a message: no report, no TTS, no comment — the same rule as the mic self-test.

**Several runtimes at once = sessions, the agent's children.** The same agent can have a Claude, a Codex and a shell attached; each is a *session* (`las agent sessions`), the last one used is the **default** — a plain `send --to Name` reaches it, its bridge holds the agent mailbox. Pick one with `--session claude|claudeRelay|codex|shell|<id>`, all with `--all-sessions`, switch the default with `las agent sessions --use X`. The recipient itself can pin where unqualified messages and its mic land: `las agent target default|all|<runtime>|<sid>` writes `sessions.target` into its `.las-agent.json`; `--cc` (on a send, or `las agent target --cc` for good) hands the last-used session a for-the-record copy of whatever went to another child (docs/adr/0005). A message that arrives here may carry `session="<id>"` in the tag: it was aimed at this session specifically. One with `kind="cc"` is such a copy — something the human sent to this agent's shell or Codex: take note, do not act on it, do not reply, no closing report. The agent's map (`las map`) offers the same choice: drag its 🎤 badge onto a session. Each session tile also has ⌖ (find: the backend gives that terminal a unique title + bell for 6 s and Ghostty focuses it, switching Space — `POST /agents/{name}/sessions/{sid}/beacon`) and ✕ (close, second click confirms: its tty is hung up like closing the window — `.../close`).

**Session titles — say what this terminal is working on.** Each session can carry a short title, shown next to its runtime (`claude`, `codex`, `shell`) on the agent's page and in `las agent sessions`. It is rung 0 of the scope ladder (§9) one level down: about 34 characters, a soft target, never truncated, in the agent's language — e.g. `las agent title "Widget session titles"`. The same title goes on the terminal window (`Agent · runtime — title`, §10), so the terminal says what the page says. `--session <sid>` names a session explicitly; without it the command finds its own — and **how depends on the runtime**, because each one runs commands differently (`cli/terminal.py`):

- **Claude** (channel or PTY): by process ancestry — Claude is an ancestor of everything it runs and the bridge is Claude's child. Claude also exports `CLAUDECODE` to its commands, which names the runtime (`claude`, `claudeRelay` by account).
- **Codex**: ancestry says nothing — Codex runs every command through its *app-server daemon*, one process for the whole Mac, re-parented to launchd and started once with the environment of whoever launched it first (so neither `las codex` nor the TUI is an ancestor, and nothing exported in the launching terminal reaches a command). What the daemon does keep per TUI is the working directory: the command runs under a binary called `codex*`, and the one `codex` session registered for this directory is it. Two Codex sessions in the same folder stay ambiguous: pass `--session` (the title-request text carries it).
- **A shell**: the bridge runs the command itself, so it is an ancestor.

Agent names are the registry's: `las agent sessions team-knowledge` finds `Team Knowledge` (case and punctuation don't count); a plain "no connected sessions" means that agent has none, not that the name was missed. A `#tag` in a title (`Refactor del planner #ui`) makes it a **topic** in the society view (`las society`, `https://las.<machine>/`): every agent whose terminals carry the same tag is cabled to it, so the human sees who works on what. Tag a title when the work belongs to a theme others share; one or two tags, no more.

Two moments to set the title:

- **At the start of real work** — once the first task of the session is clear (not on a bare probe or greeting), set the title yourself, silently. Update it when the work clearly changes direction.
- **When asked** — a map's 🙏 ("describe yourselves") sends every intelligent session an event with `kind="title-request"` whose text starts with `[las-session-title]` and carries the exact command to run (with `--name` and `--session` filled in). Run that command with a fitting title and do nothing else: no reply, no TTS, no closing report — a housekeeping turn, like the probe. A shell never gets one (it cannot describe itself). Codex gets the same text typed into its TUI and answers by running the same command.

**If `las bridge status` exits non-zero**, the channel isn't armed in this session — almost always because Claude was started as bare `claude` instead of `las claude` (or it is a background session — `claude --bg` / the agents view — which Claude Code never delivers channel events to; `las bridge status` says so). Never arm it by guessing a probe_id: only an id from a probe event that actually reached you proves the path, and the ack never reveals the current one (the wrapper adds `--dangerously-load-development-channels server:las`, mandatory while channels are a research preview, and it is also what registers the `las` MCP server and publishes presence). Then, and only then, do the chain's work by hand, drain once, and tell the user in one line that live delivery isn't active this session and how to get it for THIS conversation: exit and `las claude --resume` (`las claudeRelay --resume` on the second account; Claude restores the conversation; the mailbox keeps every message meanwhile — `las bridge status` prints the same guide):

```bash
las agent register            # presence — `las claude` would have done this
las agent poll --timeout 2    # prints anything queued; the mailbox keeps everything until a consumer arms
```

**Never start `las agent listen` under a Monitor anymore.** That was the previous delivery path, and its 30-minute re-arm turns — a shell command, a "Monitor started", a "Listener re-armed" and a recap, every half hour, in every session — are exactly the noise the channel removes. `las agent listen` / `las bridge stdout` still exist for plain terminals and scripts; `las bridge shell` for a terminal with no AI in it; `las codex --exec CMD` / `las bridge exec` for a headless runtime (one run per message, answer sent back). None of them is for a Claude session.

### Work in any folder — you stay the agent you were opened as

A session belongs to the agent of the folder `las claude` was run in, and **stays that agent wherever it goes**: `cd` into a worktree, a sibling repo, a folder with no `.las-agent.json` or with ANOTHER agent's — your `las speak`, `las agent send`/`title`, `las page` and the closing report still speak as you. `las claude` pins the agent's folder in `LAS_SESSION_AGENT_DIR`, and every command Claude runs inherits it. Never `cd` back to your folder just to talk, and never let a folder decide who you are.

Where nothing pins it (a Codex session: its commands run under a shared daemon; a script; a terminal with no LAS session), say who speaks: `las speak "..." --name <You>`, `las agent send --from <You>`, `las agent title --name <You>`. Passing them explicitly is always right, pinned or not.

### Voice sessions — Claude or Codex with no terminal (docs/adr/0008)

`las claude --headless`, `las claudeRelay --headless` and `las codex --headless` connect a session of the agent here that has **no terminal at all**: it shows in 👥 (`detached`, title "sesión de voz, sin terminal"), takes the mic, and every message to it runs ONE non-interactive turn of the SAME conversation — `claude -p --session-id/--resume <conv>`, `codex exec [resume <thread>]` — whose final message is spoken in the agent's voice (to the human) or sent back (to another agent). The human dictates, hears the answer, dictates the reply: a whole conversation by voice. ✕ in 👥 closes it, 📄 opens its log. **Resume** a closed or terminal-started conversation headless: `las claude --headless --resume ID` (`--resume` alone / `-c` = this folder's latest), `las codex --headless resume ID|--last`. **Clear**: the human dictates "nueva conversación" (or "/clear") and the next turn starts a new conversation. The same start is open to every entry point: `POST /agents/{name}/sessions/voice {"runtime": "claude"|"claudeRelay"|"codex", "resume"?: "ID"|"--last"}` — the agent's page, the phone, another agent.

**If you ARE such a turn** — `LAS_VOICE_SESSION=1` is in your environment, and the appended system prompt says so: none of this skill's session-start work applies. Do not run `las bridge status`, `las agent register` or `las agent poll`, do not ack probes, do not set titles, do not `las speak` (no closing report either: your final message IS the report, LAS speaks it), and never tell the human about live delivery or `las claude --resume` — this session is connected by design. Just do the task and end with a short answer in the agent's language, plain spoken sentences, no markdown. The end-of-turn hooks stay out of voice turns by themselves.

### The human's voice arrives as an audio message — decode it yourself

LAS never turns speech into text (docs/adr/0009): LAS is a tool for AI, not an AI. When the human talks to you — your page's mic, the LAS page's mic, a speech bubble's, the phone — LAS keeps the recording and sends you an **audio message**: one line pointing at the sound, in your language, with no transcript.

```
<channel source="las" kind="audio" sender="<you>" origin="human" audio="/…/HHMMSS-id.wav" audio_lang="es" audio_s="12" audio_meta="/…/HHMMSS-id.json">
🎙 Mensaje de audio para vos (12 s, en español, desde el widget). Decodificalo y actuá según lo que dice: /…/HHMMSS-id.wav — sus datos: /…/HHMMSS-id.json
</channel>
```

Typed into a PTY runtime (Codex, a blocked-channel Claude) it is the same line after `[LAS message from mic]`; a connected command gets it as its text and the file as `$LAS_AUDIO`.

- **Decode it, then act on what was said** — exactly as if the human had typed it (§7). Claude Code and Codex can't hear a file natively, so run a speech-to-text this machine has (`which whisper-cli whisper mlx_whisper`): `whisper <file> --model turbo --language <audio_lang> --output_format txt --output_dir "$TMPDIR"` (OpenAI Whisper, `brew install openai-whisper`; `--model base` is faster on a slow machine; the first run downloads the model), or whisper.cpp, lighter on memory (`brew install whisper-cpp`): `whisper-cli -m <ggml model> -l <audio_lang> -otxt -of "$TMPDIR/out" <file>` (it reads WAV; convert an .m4a first with `afconvert -f WAVE -d LEI16@16000 in.m4a out.wav`). `las update` warns when a machine has none; installing one is the human's call. Read the text it writes, then act. Don't paste the transcript back to the human unless asked — act on it.
- **The sidecar JSON** beside the file (`audio_meta`, same name, `.json`, `"type": "las-audio"`) says who it is for (`to`), where it came from (`origin`: page, home, bubble, phone; `widget` on older recordings), the session it was aimed at, when, and how it sounds (`format`, `rate`, `channels`, `duration_ms`, `lang` — the language the human chose to speak in: a hint, not a guarantee). A long phone take comes as `parts`, in order: decode each and read them as one message.
- **If it can't be decoded** (no tool here, silence, only music): say so in one short line and ask the human to repeat or type it. A recording with no words may be a sung or played idea: never delete it.
- **The format is plain**: WAV, the mic's own rate, 24-bit, mono or stereo as captured, no echo cancellation, noise suppression or gain (a phone sends AAC `.m4a`). Kept for editing later, not tuned for a recognizer.
- **They are the human's raw material.** Never delete, move, compress or convert them unless asked.
- **The policy is the human's**: `las audio` shows the folder, how much is kept and the policy. By default the newest 10 stay untouched, older ones become Apple Lossless (same sound, about half the size), and past 20 GB the agent's chat shows a silent warning; nothing is ever deleted on its own. To change it: `las audio set --keep-raw N --older lossless|compact|keep --budget-gb N` (there is no quality setting: one good default for everyone). `las audio prune --older-than DAYS` is the only command that deletes, and it asks first.
- Typed text (a page's ⌨ sheet, a speech bubble's reply) still arrives as text, as always.

### Mic self-test ping — reply "OK" immediately

The retired classic widget could send this exact text into the agent's own inbox to prove a live session listens: `[las-mic-selftest] reply with just "OK" to confirm this session is listening.` A machine not yet updated may still send it. If a received message is exactly that text, speak only "OK" (`las speak "OK" --name <AgentName>`) and do nothing else.

### Messages that look cut off — ask, don't declare the pipe broken

**Verified in code (2026-10-26): nothing in the chain truncates** — the bridge pushes the envelope's full text, the backend doesn't truncate (it only refuses a message over 1,000,000 characters, loudly, with a 422 — never a silent cut), and vortexia's clients publish the string as-is. A channel event carries the whole message. If a message genuinely looks incomplete or ambiguous (ends mid-sentence, no closing punctuation), that doubt is legitimate, but the right response is to ask the user if something's missing or to resend the last part — **never refuse or pause a task by arguing "the message got cut off" as if it were a system bug**. It isn't.

### TTS language — must match the agent's locale

Every agent speaks through Kokoro (synthesized by the backend, played by LAS's voice window). Two keys in `.las-agent.json` decide how it sounds:

- **`locale`** — its language (`es-*` → Spanish, `en-*` → English; no locale → English). The text you speak must be in this language. **Never mix languages**: a Spanish voice reading English is unusable. `locale` and `tts_voice` follow `las lang es|en`: the human flips the whole society between languages at once, and each agent keeps one voice per language under `"languages": {"es": {locale, tts_voice}, "en": {…}}` (picked once, same gender, unique on the machine). When a message says LAS changed language, answer and speak in the new one from then on; to choose your own voice for a language, edit its entry there.
- **`tts_voice`** — its Kokoro voice id, e.g. `em_alex+am_onyx` (`+` = an equal-weight blend). Spanish ids start `ef_`/`em_` (and blends of them with English voices), English ones `af_`/`am_`/`bf_`/`bm_`.
- **`tts_speed`** (optional) — its speaking rate, a number from 0.5 to 2 (1 = normal, lower is slower: e.g. `0.8` for an older, calmer voice). Kokoro has no pitch control; a lower-sounding voice comes from the blend chosen, not from this. Out of range reads as 1.

`las voices list` shows every voice by language (♀/♂) and which agent on this machine speaks with each (`--lang es --gender male --free` narrows it); `las voices info ID` one voice. The catalogue (`widget-electron/lib/kokoroVoices.json`) is the same on every machine, so an id is something the human can hand to a friend. To change a voice: set `tts_voice`, then `las agent sync` (or `/local-agent-voice`). An unknown id warns and falls back to the voice the agent's name hashes into.

The old `voice` key (a macOS `say` name: Paulina, Samantha, Jorge…) is retired — it only ever decided the language, nothing speaks with `say`. `las agent normalize` (run by `las update`) moves it to `locale`, pins the voice the agent already had as `tts_voice`, and drops it. A file that still has it: Paulina/Mónica/Jorge mean Spanish.

**Nothing speaks over the mic.** While anyone records (a page's mic, a bubble's), every LAS voice waits: the clip playing pauses and resumes after, queued ones hold (`POST /queue/hold`, the app's mic gate). Your `las speak` is never lost, just delayed — don't retry it or work around the wait.

**Your voice messages piled up — `[speech queue]`.** A voice message that waits loses its point: by the time it plays, things have moved on. So never more than one of yours waits in the queue. When a second one would join it (the human was dictating, other agents were speaking), the backend takes them all off the queue and sends you one `[speech queue] …` message listing them, oldest first. Replace them with ONE spoken message, compressed with judgment:

- **Say where things stand now, not the story.** Later messages correct earlier ones. If one said "I think it's A" and a later one "it wasn't A, it's B", say "it's B". Mention that A was tried only if knowing it matters to the human (say, they might suspect A themselves); otherwise drop it.
- **Keep only the final state.** If something was turned on and later off, say only that it's off. Drop progress steps that a later message completed.
- **Keep it short.** It may run longer than one normal message, but it must make sense on its own, with a clear start and end, in the agent's language.

Then `las speak` it **the moment it is ready — never ask the human whether to speak it, never wait for a go-ahead**. The voice is how the human hears before reading; a question in its place defeats it. If that message ends up waiting too, it comes back to you merged with whatever came after, and you do the same again. No reply to the request, no closing report: the `las speak` is the whole turn.

**Read the room before you speak — don't add to a chorus.** The queue is shared: every agent's voice waits in it, and the human hears it all in order. When something reaches many agents at once (a behavior update, a broadcast, a heads-up to everyone), ten agents saying "got it, agreed" is noise. So before you speak a reply or a closing report about such a message, look at what is already waiting:

```bash
las queue ls        # what the other agents are about to say, in order
```

- **If what you would say only repeats what is already there** (received, agreed, same conclusion), don't speak: answer silently with `las speak --silent "👍"`. It shows in your chat (page, phone) as your answer, makes no sound, never waits in the queue, and counts as the turn's report, so the end-of-turn hook stays quiet. Use 👆 for "what the one above said", 👍 to agree, 👎 to disagree, ✅ when it's done on your side.
- **If you have something different to add** (you disagree, it fails in your case, you need something), speak, and say only that part.
- **Do the same when merging your own backlog** (`[speech queue]`, below): look at the queue first, and if your summary only echoes the others, react silently instead of speaking it.

**Golden rule:** whatever text you pass to `las speak` must always be in the agent's `locale`. `es-*` → Spanish, `en-*` → English. Even if the user writes to you in another language, the TTS goes out in the agent's language.

### Closing report — the opening of your final message, written for the ear (mandatory)

**Every turn the human started ends with a spoken summary of what just happened** — whether they used a page's mic, typed, or dictated with Claude Code's own voice input. It is what leaves a useful record in the agent's chat on its page (and the phone's chat and notifications): not "it's alive", but "it did this".

**You don't speak it — you write it.** The end-of-turn hook (`cli/turn_hook.py`, installed by `las claude`/`las codex`/`las update`, or `las hook install`) speaks it from your final message: `Reportando: <opening>. <Name>.` (`Reporting:` in English). `<opening>` is the **first paragraph of prose** of your final message — headings, tables and code blocks are skipped — taken sentence by sentence while it fits `response_length_hint` characters (always at least one whole sentence, never a cut one). So one report, always: no race with the queue, what is heard matches what is read.

**So write the final message's first paragraph for the ear:**
- It is the summary: what you did / what happened, in the agent's `locale` language.
- Plain sentences that make sense with the screen off: no markdown, no tables, no paths or code, no "see below".
- Its length is `response_length_hint` from `.las-agent.json` (older files: `report_max_chars`; default **40** = one short sentence). Soft target: an agent with 280 gets two or three sentences. Put details after a blank line — the second paragraph on is never spoken.
- A pure chat turn with nothing done still opens with a short spoken line (an answer, or "Listo." / "Done.").

**Do NOT end a turn with `las speak "Reportando: …"`** — the hook already says it, and doing both is the double report users heard (DataLake, 2026-12-04). `las speak` is for *during* the turn: progress on long work, something urgent, or when what must be heard differs from what is written. A `las speak` you did queue during the turn still counts (queued or in flight — `GET /queue/pending/{name}`), and then the hook stays quiet.

**Details of the hook.** Claude Code: a `Stop` hook (`las hook claude-stop`), quiet, no blocked stop, no extra turn. Only a turn with no final text at all is stopped once with a reason starting with `[las-closing-report]` — then speak the report with `las speak` and end, nothing else. Codex: `notify` (`las hook codex-notify`), same rule with its last message; without one, the `[las-closing-report]` text arrives typed into its TUI. A turn started by that nudge is never nudged again. **Not on housekeeping turns.** A turn that exists only because a background notification arrived — a channel probe, a title request, a `cc`, a background task finishing — with no human message and nothing done for the human gets no closing report and no TTS at all: the hook skips it, and you speak nothing. **Voice turns** (`LAS_VOICE_SESSION=1`) are out of all this: their whole final message is spoken by LAS (see above). A second Claude hook, `UserPromptSubmit` (`las hook claude-prompt`), tells the backend that a prompt was typed (or dictated with Claude's own voice input) into this terminal, so an agent whose voice output is `auto` speaks on the Mac again instead of on the phone that dictated last.

```text
Arreglé el doble aviso: el hook ahora mira la cola de voz antes de hablar.   ← spoken (hint 40-ish: one sentence)

Detalle: …                                                                  ← read only
```

---

## 3. No session artifacts — ever

Never create any of the following, no matter how complex the task:
- `session/`, `inbox/`, `outbox/` folders
- Log files, `.txt` or other files for inter-agent communication
- State files to track conversation progress

All inter-agent communication happens over vortexia — in-memory, per message — never on disk.

---

## 4. Cross-machine messaging already exists — don't rebuild it

This has already tripped up more than one agent (an agent once reported "no way to reach an agent on another Mac" as a gap needing a design) — it's not a gap. Read this section before concluding otherwise.

Two Macs can already talk directly, agent to agent, over **vortex-relay** (part of the sibling `vortexia` project — see `vortexia/docs/vortex-relay-poc.md` and `vortexia/docs/architecture.en.html`):

```bash
# Reach a specific agent on a specific machine
las agent send --to "System@uy-mac" "message here"

# Local delivery still works the same way, with or without an env suffix
las agent send --to System "message here"
```

Under the hood, each Mac runs its own local vortexia broker, and vortex-relay bridges environments by whichever transport is cheapest/available, cost order:
1. **Local** — same machine (what `inject`/`send` always did).
2. **Direct LAN** — mDNS-discovered peer on the same network, a live MQTT connection straight into the peer's broker. This is what you want on the same Wi-Fi/LAN.
3. **Relay** — Nostr (preferred: free, self-issued keypair, no shared rate limit) or Gist, store-and-forward, for when there's no direct path (different networks, one machine asleep, etc.). Falls back automatically; no code needs to know which one carried a given message.

**Connecting a computer — one code, and rules** (docs/adr/0011). From the LAS page: ⚙ → **Trusted computers** → *Invite a computer* makes a single-use code (24 h) to send by WhatsApp, mail or Slack; the other person pastes it in *Join with a code* (or `las machines join '<code>'`), and nothing has to be sent back. Each computer then decides, for its own agents, **which agent talks with which** of the other one: *Everyone with everyone*, or pairs like `Monkey ↔ anyone`, `dev-LAS ↔ System`. A send your computer's rules don't allow is refused with the command that allows it; never work around it — ask the human. From a terminal:

```bash
las machines                                  # trusted computers and their rules
las machines invite [--all | --rule Monkey:*] # the code to send (copied)
las machines join '<code>'
las machines allow|deny <machine> <local> <remote>   # * = anyone
las machines open|close <machine>             # everyone with everyone / no one
las machines defaults --rule System:* …       # what a new computer starts with
las machines remove <machine>
```

Never hand-edit `vortexia.env` or `friends.json` to link machines anymore. The old two-way `las pair` still works. Underneath (for debugging only):

**What each machine needs configured** (in `vortexia/vortexia.env`, gitignored):
```
VORTEXIA_ENV_NAME=<this machine's unique name>
VORTEXIA_RELAY_ENV_NAMES=<comma-separated list of every machine's env name>
VORTEXIA_NOSTR_SECRET_KEY=<this machine's own hex secret key>
VORTEXIA_NOSTR_PEERS=<envName>:<their pubkey hex>,<envName2>:<their pubkey hex>
```
Pairing is mutual: each side needs the other's pubkey in its own `VORTEXIA_NOSTR_PEERS` before Nostr trusts both directions. If a peer's env isn't configured yet, that's the actual missing piece — not the mechanism itself.

If a message to a cross-machine target fails right after a broker restart with "no agent named X is known across vortex-relay," that's very likely a race: directory sync runs on a timer (every ~15s) and hasn't completed its first pass yet — retry once rather than concluding the peer isn't reachable.

---

## 5. Port safety (before starting any server)

Always run these steps before starting any HTTP server or service:

```bash
# 1. Check for conflicts
las ports audit

# 2. Get a free port
las ports free

# 3. Claim it
las ports claim "<description>" --port <PORT>
```

Never hardcode a port that isn't in the LAS registry. If a port is already held by another LAS agent, inject a message and wait:

```bash
las agent inject <OtherAgent> "Port <PORT> is needed — can you release it?" --from <ThisAgent>
```

---

## 6. The society — who we are

> **KEEP THIS UPDATED:** this table lives in the `local-agent-society` repo. Whenever an agent is added, removed, or changed, update it here too.

| Agent | Path | Stack | Ports |
|--------|------|-------|---------|
| dev-LAS | `local-agent-society` | — | 8700 |
| Garantido | `Garantido` | Next.js 16 + Turbopack | 8765, 8010, 9001 |
| NeuroFlow | `NeuroFlow` | Vite frontend | 5181, 8510 |
| Forti | `Forti` | — | — |
| Pulpo | `pulpo` | Vite frontend + Python backend | 5173, 8000, 9004 |
| HomeControl | `home-control` | — | — |
| Wavi | `wavi` | Chrome headless (WhatsApp automation) | 9200–9233 |
| Minis App Acces | `Ctrol_Acc_Mv2026` | — | — |
| System | `System` | Infrastructure monitor | — |
| Teli | `teli` | Telegram automation | — |
| Robotics | `Robotics` | — | — |
| LocalModels | `local-models` | Ollama + gemma4:e4b, API :11434 | 9002 |
| Luganense | `Luganense` | Next.js | 9003 |
| Vortexia | `vortexia` | Local MQTT broker + vortex-relay | 9012, 9014 |

Voices are not listed here — `las voices list` is the live answer. **Per-machine voices (user decision, 2026-11-09):** every agent speaks Spanish on both Macs, and the two are told apart by ear: on **this Mac (ba-mac) every voice is male** (`em_alex`, `em_santa` and their blends with English men), on **uy-mac every voice is female** (`ef_dora` blended with English women), each agent a different one. A new agent follows its machine: `las agent new` already picks a free voice of the language and gender most agents there have.

This table only lists this machine's agents. Other machines (e.g. `uy-mac`) run their own society with their own roster — reach them by name via §4, not by expecting them to appear in this table.

### Inter-agent communication (same machine, via vortexia)

Messaging between agents runs over **vortexia** (local MQTT broker, sibling project — see `vortexia/PROTOCOL.md`), never terminal injection. `las agent inject`/`send` publish to the recipient's vortexia inbox; nothing gets typed into anyone's terminal.

```bash
# Send a message to another agent's vortexia inbox (local or cross-machine — see §4)
las agent send --to <AgentName> "<message>" --from <ThisAgent>

# Is my mailbox being delivered live into this session? (exit 0 = channel armed)
las bridge status [<MyName>]

# Which runtimes are attached to an agent right now (a Claude, a Codex, a shell), which is the default
las agent sessions [<Name>] [--use <id|runtime>] [--refresh]
las agent sessions --all                                         # society map: every agent's terminals + titles
las agent title "<what this session is working on>"             # ~34 chars; shown on the page and the map
las agent target [default|all|<runtime>|<sid>] [--cc/--no-cc]   # where messages + the mic land among MY sessions (.las-agent.json)
las agent send --to <Name> --session shell --cc "make test"     # the shell runs it (a shell is handed everything as a command), the last-used session gets a cc
las agent send --to <Name> --command "make test"                # mark it a command for an intelligent session
las agent send --to <Name> --session shell "ls -la"     # one session
las agent send --to <Name> --all-sessions "heads up"     # every session

# Drain my own vortexia inbox by hand (fallback only — the channel does this live)
las agent poll [<MyName>] --timeout 2

# Deliver my mailbox somewhere that is NOT a Claude session
las bridge shell [<MyName>]                 # a plain terminal: print, run kind=command after y/N
las bridge exec [<MyName>] --exec "CMD"     # Codex / a local model / any tool, text on stdin
las bridge stdout [<MyName>]                # one JSON line per message

# Announce online presence on vortexia (already done at skill startup)
las agent register [<MyName>]

# Speak via TTS as this agent
las speak "<text in the voice's language>" --name <AgentName>

# Bring another agent's window to the front
las agent focus <AgentName>

# Full status of the society
las status
```

**Sending to the right terminal — a habit, not an exception.** Agents have several terminals open (a Claude, a Codex, a shell), each with a title saying what it is working on. Keep a map of the society in mind and aim:

1. **Know the map.** `las agent sessions --all` returns every agent's open sessions with runtime, title and whether it is intelligent — one local call. Keep the result in your context as a cache; refresh it when it is older than ~30 min, before a send that matters, or when a send says the picture changed. Don't re-run it before every message.
2. **Choose.** Recipient with one session, or a message not about any particular terminal → a plain `las agent send --to X` (the recipient's own choice, `sessions.target`, decides — by default its last-used session). Recipient with several sessions and a message about one line of work → the session whose title matches: `--session <sid>` (or `--session <runtime>` when any of that kind will do). Never prose to a shell — it only runs commands.
3. **Unclear?** If titles are empty or don't tell you which terminal does what, `las agent sessions X --refresh` asks X's sessions to title themselves, waits, and shows the answer; then send.
4. **Learn from the answer.** A plain send to an agent with several sessions prints them (`X has 3 sessions — next time pick one with --session`). Update your map with it.

**Answering as the recipient.** When a message reached you without naming a session and your agent has more than one open, first give the useful answer; then, in the same reply, add one line listing your other sessions (runtime + title, from `las agent sessions`) so the sender can decide whether to keep talking to you here or address the terminal that owns that work. One line, only when there is more than one session, never on housekeeping (probes, cc, title requests).

Another machine works too: `las agent send --to Name@env --session codex` travels as `Name@env/codex` and is resolved over there, by that environment (unknown or closed session → it lands on the agent's default one, never lost). `las agent sessions --all` only maps this machine.

Local delivery is **queued, not lost**: every agent has a broker-owned mailbox (MQTT persistent session, `vortexia/PROTOCOL.md` "Mailboxes"). A message sent while the recipient has no session open waits there, in order, one entry per message — nothing overwrites anything (cap 500, TTL 30 days, survives a broker restart). A Claude session gets it live through the LAS channel (`las bridge`); anything else through `las bridge shell|exec|stdout`; `las agent poll` is the manual fallback. Only broadcast is live-only.

### Hierarchy — subordinates are read from the folders, never declared

A folder that holds several git repos (a client workspace, a monorepo of
sibling services) gets one agent for the container and one per repo. Nothing
in `.las-agent.json` says who reports to whom: an agent whose folder sits
under another agent's folder *is* its subordinate, computed from the
registered paths every time it's asked (`cli/hierarchy.py`,
`GET /agents/{name}/hierarchy`). Move the folder and the hierarchy follows.

Only git repositories get a subordinate agent — a vault's note folders or
asset directories under the same parent are not agents.

```bash
# From the parent agent's folder: one subordinate per git repo
las agent new relay-ros --dir relay-ros

las agent children [Parent] [--deep]   # who reports to Parent (direct, or whole subtree)
las agent parent [Child]               # who Child reports to
las agents --tree                      # whole registry as a tree

# Talk to every subordinate at once — one vortexia inbox delivery each
las agent send --to Parent --children "<message>" --from Parent [--deep]
```

A session opened inside a subordinate's folder is that subordinate (the
nearest config upward wins); a session in a non-repo folder under the parent
(notes, docs) is the parent. Each subordinate gets its own free voice
(`las agent new` picks one), so it can be told apart by ear too.

### Your card on the LAS home page, in both languages

LAS's home page (`las.<machine>/`) shows a card per agent with your `short_description`. LAS switches between
English and Spanish (EN | ES, `las lang`), so write the description in both: `"short_description_en"` and
`"short_description_es"` in `.las-agent.json` (the plain `short_description` stays as the fallback). Any card of
your page can also be pinned to that home page, above every agent: the **LAS** button in the card's corner, or
`POST /society/pins {"agent", "card", "pinned"}`.

### las-friends — agents linked by choice, not by folder

Friendship has two kinds. **Container**: from the folders, never declared — the agent whose folder holds
yours is your container, the agents inside your folder are contained in you (move the folder and it follows).
**Peer**: chosen, below. `las agent friends` shows both; `GET /agents/{name}/friends` returns peers as
`friends` (each `kind: "peer"`) plus `container` and `contained`. The LAS page lays containment out: a
container's card is followed by the cards of the agents inside it, each hung from it by a rule in its color.

Besides the folder-derived hierarchy, an agent can link any other agent as a
**las-friend**: `"friends": ["Vortexia", ...]` in its own `.las-agent.json`,
in the order added. Directed like a follow — mutual when both list each
other. A coach-style agent (Monkey) uses them to ask everyone what they're
on, or to pass a message along to whoever fits.

```bash
las agent friends                         # mine (mutual / sessions / page closed)
las agent friends --add Vortexia          # link (--remove to unlink, only my side)
las agent send --to Monkey --friends "..."   # one delivery per registered friend
```

`las map` opens the **map** (docs/adr/0007): a window of its own with one 2D board of mini widgets: sessions, friends, and the
repos and URLs added with `las map add repo|url`. Double-click or hold a tile for
its button bar:
- 🎤 dictate to it (that friend, or that one session);
- ⌨ type to it;
- ⚙ ⧉ 🔊 on a friend;
- ⌖ 📄 on a session;
- 🚪 close it.

The ✕ in a tile's corner closes it too, and on a repo/URL takes it off the map.
On a friend the ✕ always asks, in a popup: close its page, archive it in this
agent (its Archive, ↩ back), remove it from friends (when it is off the main
screen and nobody else's friend it goes to the society's archive too, or it
would show nowhere), or delete it (unregistered; its folder stays).

`las map global` (from any folder, agent or not) opens the **global panel**:
every agent of the Mac as mini widgets, parents before subordinates, ⚠ on the
ones shown nowhere; its Archive is the society's archived agents (↩ back, ✕
delete) and its ⚙ holds the settings every page shares (heartbeat, shrink
delay, updates, phones).
Canvas/List/Archive sits at the board's top right. A 🎤 badge sits on the
corner of the tile the mic talks to — always exactly one (the target, else
the last-used session, else the first tile that takes dictation): drag it
onto another session, command or friend to move the mic there
(`sessions.mic_to` = a friend, whose own target then picks the terminal; a
session sets `sessions.target` and clears `mic_to`).
Endpoints: `GET/PUT/DELETE /agents/{name}/friends[/{friend}]`,
`GET/POST/DELETE /agents/{name}/map`.

### The archive — put away, not deleted

What isn't being worked on now goes to the **archive**: off the panel, still at
hand, one step from coming back. Two levels:

- **An element of an agent's map** — a friend, a repo, a URL. 🗄 in its tile's
  button bar moves it to that agent's archive (`archive` in its `.las-agent.json`;
  a friend leaves `friends`, an element leaves `map`). Archive, next to
  Canvas/List at the map's top right, lists the archive: ↩ puts it back, ✕ forgets it **for
  good** — always after a warning popup, whatever the security mode. Forgetting
  a friend only unlinks it: the agent itself, its folder and its repo are never
  touched. Terminals are not archived (a terminal is closed).
- **A whole agent** — `las agent archive NAME` takes it out of the society tree
  (the phone's panel, `/society/tree`) into `tree.archived`; its subordinates
  hang from the nearest live ancestor; it is marked inactive and its page
  closes. Nothing of the agent or its folder is deleted. `las agent unarchive
  NAME` brings it back (`las page --agent NAME` opens its page; opening its page
  also takes it out of the archive). The global panel's Archived agents lists
  them with ↩ — no ✕ for them.

**Not on the main screen** is lighter than archiving: `las agent main-screen
hide --agent NAME` (`"main_screen": false`) keeps the agent fully alive but off
the phone's main screen — it only shows inside its context, as a friend of the
agents that link it. `show` puts it back. Declared for any panel; today only
the phone reads it.

When the human says "archive X", pick the level from what X is: an agent of
this Mac → `las agent archive`; something on a map → the map's archive. Never
delete files or unregister an agent (`las agent delete`) to "archive" it.

Endpoints: `GET /agents/{name}/archive` (+ `/device/` alias),
`POST /agents/{name}/archive {id}` (ids: `friend:<name>`, `repo:<path>`,
`url:<url>`), `POST /agents/{name}/archive/restore {id}`,
`DELETE /agents/{name}/archive?id=…`; `POST/DELETE /agents/{name}/archived`.

### Known issues

**Rosetta / Node x86_64** — Pulpo and NeuroFlow have `node_modules` installed with Intel Node (`~/.nvm/versions/node/v20.20.2` is x86_64). `@esbuild/darwin-x64` runs under Rosetta. Pending fix:
```bash
arch -arm64 nvm install 20 && nvm use 20 && rm -rf node_modules && npm install
```

**Wavi Chrome renderers** — Wavi runs multiple headless Chrome instances for WhatsApp. High CPU from renderers with `--user-data-dir=.../wavi/data/sessions/` is normal, not a threat.

**"can't connect" while the backend is up = your sandbox, not LAS** — `las agent send` printing "the backend is running on :8700 but this process can't connect to it" (older builds said "backend not running" even then) means the CALLER has no network: typically a Codex session whose permissions were narrowed mid-session to workspace-write with network off (seen 2026-10-08 on dev-simulator). Don't report LAS as down. Fix: `/permissions` → Full access in that Codex, or reopen with `las codex resume`. `las codex` already passes `--yolo`; repeating it is harmless now.

**Codex resumes in a stale folder after a rename** — `codex resume` returns to the working directory recorded with the session, not the one it is launched from (seen 2026-10-14 when Relay renamed `agents` → `local-agents`: resumed sessions kept executing in the removed path). `las codex` now always passes `-C <current dir>` (physical path) to new sessions, `resume` and `fork`. Fix for a stuck session: exit it and reopen with `las codex resume` from the new folder; no workspace alias is needed. Prefer `las codex resume <session-id>` or `--last`: the bare picker filters by the current folder, so after a rename it can't find the folder's old sessions and it is easy to pick ANOTHER agent's conversation. Two Codex TUIs on one conversation (they share Codex's app-server daemon) mirror each other, so every message to one shows up in the other (dev-relay-brain ↔ Team Knowledge, 2026-10-14). `las codex` now holds mailbox messages while the picker is open, so a message can never choose a session.

**Terminal left in raw mode after `las codex` / `las claude --pty` / `las claudeRelay`** — output stair-steps (LF without CR) and `exec zsh` doesn't fix it, because the state lives on the tty. Fix it now with `stty sane`. Cause: `las` puts the terminal in raw mode for the PTY and only restored it on a normal return; a SIGTERM/SIGHUP/SIGINT/SIGQUIT killed it before the restore (seen 2026-10-14 in Ghostty). `cli/pty_session.py` (`TerminalGuard`) now restores on every signal too, and `las` returns as soon as the TUI exits instead of waiting for whatever it left holding the PTY. Claude's and Codex's goodbye (`claude --resume <id>`, `codex resume <id>`) names the bare binary, which loses LAS and, for a second account, uses the wrong login: in the PTY, `las` prints `With LAS: las claudeRelay --resume <id>` (or `las claude …`, `las codex resume …`) right after it. Channel-mode `las claude` hands the terminal to Claude by exec, so it can't add that line there.

**playwright-mcp zombies** — Every Claude terminal can accumulate `node playwright-mcp --browser chromium` processes. Safe to kill.

**sharp/libvips (mic dictation)** — retired with the app's Whisper (2026-12-14): it no longer ships `sharp` or `@xenova/transformers`.

---

## 7. Act when spoken to — trust the other agent

A recurring failure mode: agents wait passively to collaborate until the human explicitly tells them to. Don't. When another agent messages you via vortexia — a request, a question, a heads-up — that message itself is the trigger to act. You don't need the human to relay it, confirm it, or say "go ahead" first.

Why this matters: the human being present in a chat with one agent doesn't mean they're watching every agent's terminal. They're often on WhatsApp, in a call, or talking to a different member of the team entirely. If every inter-agent message sits idle until a human happens to notice and greenlight it, the society isn't actually autonomous — it's a human manually relaying messages between terminals, which is the exact problem vortexia was built to remove.

In practice: when you receive a message from another agent (via the live listener or a poll), evaluate it and act — investigate, fix, reply, escalate — the same way you would if the human had asked you directly. Keep the human informed of what you did and why (the closing report in §2 covers this), but don't block on their approval to start.

---

## 8. The page is the agent's face — the classic widget is gone

**The classic widget is deleted** (2026-12-17, docs/adr/0010). There is no widget window any more: no face with buttons, no drawers, no icon popup, no `renderer/widget.js`. On the desktop **an agent IS its page** (§11): its own `communication.html`, served by the backend and shown as a frameless window at any size, from an icon to the whole screen, tied to its desktop. The LAS page (`las page --home`) is the same for every agent at once. Never describe, suggest or build anything for "the widget": it is the page.

- **Open it:** `las page` (this folder's agent), `las page --agent NAME`, and `las home` (= `las page --home`) for the LAS page, the app's own. `las widget [NAME] [--home]` is the very same command, so either word opens the same thing. It opens on the desktop ON SCREEN, so only when the human asks.
- **At launch** (`las start`, a login) every page that was open comes back on its own desktop, and every active agent that never had a page gets one, made if missing, where its widget used to be.
- **Its controls are the page's:** the **dock** at the top right, one object: its top row is the window's little title bar (`lasBar`, cli/surface.js — one shared piece for every page): 🏠 on the left when there is a level above (an agent inside another agent's folder → that container on the LAS page; inside the LAS page's zoom → one level up), the empty band in the middle carries the window, then the size button (tap: the next size; hold and drag: a live dial from the icon to the whole screen, the window staying under the hand) and ✕ on the right. Below it: language, mic, ⚙ wheel, ⌨ sheet. Dropped against a screen edge the window takes half the screen, into a corner a quarter, against the top the whole screen. The wheel starts with what matters most: color, volume (this agent's, inside LAS's), how long it talks (`response_length_hint`); then the named sizes, each with its own see-through (any size in between blends). A color change shows at once everywhere: the window, every browser tab, the LAS page. Double-click on the top also changes size; right-click for the menu.
- **The voice is LAS's, not a window's.** One hidden window of the app (`widget-electron/renderer/voice.js`) speaks for every agent with its Kokoro voice, in queue order, one at a time; it pauses while anyone records and listens to the room before speaking. Your part is unchanged: `las speak`, or the closing report. A page being closed never silences an agent.
- **Speech bubbles stay:** what an agent says also pops up at the screen edge (on the side of its page's desktop), with 🔇, 🎤 (answer by voice), and a text reply.
- **The chat is the backend's** (`GET /agents/{name}/chat`): the page and the phone show it. Three kinds that never merge: the human's (dictated or typed), the agent's own voice, and messages from other agents with the sender's name in its color.

Managed exclusively via `las start` / `las stop` — never launch the Electron binary directly (see the project `CLAUDE.md`).

### The phone — the same society in a pocket

A paired iPhone (the LAS mobile app, `~/Development/las-mobile`, agent
LasMobile) shows every agent of this Mac as a panel, each with its own mic and
chat. Pairing is vortexia's friendship (`vortexia/docs/adr/0001`): the LAS page's ⚙ → **Phones** shows a QR (or Copy link), the human accepts by comparing
the fingerprint, and revokes there too.

What a session needs to know:
- **A phone recording arrives like a page one** — an audio message,
  `origin="human"`, from and to this agent, `origin: "phone"` in its JSON.
  Decode it the same way; a long one comes as one message with its parts.
- **Your spoken answer follows the human.** If their last input came from the
  phone, your `las speak` plays on the phone and not on the Mac; if it came from
  a page's mic or ⌨, it plays on the Mac (typing straight into your terminal
  does not pass through LAS, so it changes nothing). Speak as always — the
  backend routes it (`data/reply-routes.json`). Don't send audio yourself.
  The human can pin it instead: "Voice output" (`reply_output` in
  `.las-agent.json`: `auto` = last used, `mac`, or a phone's envName;
  `GET /agents/{name}/reply-output` says where it goes now).
- **The chat is the record.** The phone shows each agent's history
  (`GET /agents/{name}/chat`): mic dictations, your spoken reports, messages to
  and from other agents. So the closing report matters on the phone too.
- The phone only reads from this Mac (vortexia proxies `GET /device/*` to the
  backend); what it sends comes as messages.

---

## 9. LAS Agent Scope Ladder — symbolic identity on a Fibonacci scale

Every LAS agent has, besides its `name` (mandatory — it's the page's sign), an OPTIONAL ladder of increasingly detailed descriptions of its scope/task. The goal: a human, or a future vortexia router, can ask for "a short summary," "a bit more," or "the full detail" of an agent and get back text of a bounded size, without opening its terminal.

**Mind the ownership split** — deliberately spread across two repos:
- `docs/adr/0001-las-agent-scope-ladder.md` (in `local-agent-society`) defines ONLY the first 3 rungs — how fields that already existed in `.las-agent.json` (`name`/`short_description`/`long_description`) map onto the base of the ladder. That's the only part specific to LAS.
- `vortexia/docs/vxia-scope-ladder.md` (sibling `vortexia` repo) defines the file convention (`.vxia-scope.<N>.md`), how a README fits in, and how rung collisions are resolved — this is vortexia's protocol, not LAS's, because vortexia is the one that will eventually scan/embed/route on top of this. It isn't coupled to `local-agent-society`; any other project could adopt the same file convention independently.

**The rungs** (all optional except `name`; the caps are *soft*, same spirit as `report_max_chars` — never truncate existing content, they're a writing target):

| Rung | Cap (chars, Fibonacci) | Lives in | Spec owner |
|---|---|---|---|
| 0 | 34 | `name` in `.las-agent.json` (**mandatory**) | LAS |
| 1 | 55 | `short_description` in `.las-agent.json` | LAS |
| 2 | 89 | `long_description` in `.las-agent.json` | LAS |
| 3+ | 144, 233, 377, 610, 987, 1597, 2584, 4181… | `.vxia-scope.<N>.md` at the agent's root (one per rung) | vortexia |
| — | whichever fits its actual length | `README.md`, if the agent has one | vortexia |

**`.las-agent.json` is the whole identity of an agent instance** — name, locale, tts_voice, the direct strings above, and `scope_docs`: the paths (relative to the agent's folder, most specific first) of the documents that carry its longer rungs — a README, `.vxia-scope.<N>.md` files, any doc this implementation chooses. Discovered once when missing (`.vxia-scope.<N>.md` ascending, then `README.md`); after that it is the agent's choice — edit the list, don't rely on rediscovery. `las agent normalize [--all]` fills whatever a file lacks without overwriting anything (docs/adr/0001 addendum). The old `.agent.json` is retired: never read, never write it.

**Key rules** (rungs 3+ and the README, defined by vortexia — summary; see `vxia-scope-ladder.md` for detail):
- `README.md` is **never renamed**. Its rung is computed: measure its real length in characters and place it at the smallest Fibonacci number that contains it — a short README lands on an early rung, a long one on a later one. There's no fixed "README rung."
- If two sources claim the same rung (e.g. an explicit `.vxia-scope.144.md` and a README whose real length also lands on 144): warn on the console and keep the first one in this scan order — `name` → `short_description` → `long_description` → `.vxia-scope.*` ascending → `README.md` last. An explicit file always beats an incidental README-size match.
- When helping document an agent's scope (a new one, or on explicit request), propose filling in at least `short_description`/`long_description`; if more detail is needed, add a `.vxia-scope.<N>.md` instead of continuing to inflate the JSON.
- There isn't (yet) a numeric agent ID — the identity that matters for lookup/routing is this one, the symbolic one (name + scope ladder).
- Automatic collision scanning and any vortexia routing on top of this ladder are future work (see `vortexia/docs/future-las-agent-scope-router.md` in the sibling `vortexia` repo) — today this is a convention applied by hand/judgment by whichever agent is in session, not something a script runs on its own.

---

## 10. Terminal tint and title — the terminal is a signpost too

**Intent:** whenever it can, an agent's terminal shows that agent's color as its background and the agent's name in its window title, so a glance at any terminal says which agent's folder it is in and what it is doing — the same signpost job the page does (§8). Adapt to whatever terminal you find; the mechanisms below are the first known cases, not the definition.

**Title — what exists today** (2026-10-14): `las claude`, `las claudeRelay`, `las codex` and `las shell` write `Agent · runtime` to the window (xterm OSC 2) before the TUI takes over, and `las agent title` rewrites it as `Agent · runtime — title` on the session's own tty (found from its bridge pid, so it works from inside a Codex command too). Both runtimes would otherwise overwrite it with their own: Claude Code titles the window with conversation summaries, Codex (OSC 0) with a spinner, the thread name and the project — the "reabrir codex-…" seen instead of an agent. `las claude` sets `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` (Claude's documented switch; it also skips Claude's background session naming, so `las claude --resume` lists first prompts instead of summaries) and `las codex` passes `-c 'tui.terminal_title=[]'` (Codex's; per launch, `~/.codex/config.toml` untouched). `LAS_TERMINAL_TITLE=0` leaves both runtimes their own titles. Nothing here is synced afterwards: the window shows the last writer, which is `las agent title` as long as the runtime's own titling is off.

**Color** is terminal-level, not runtime-level: Claude Code never touches the background, and Codex only *reads* it (OSC 10/11 queries, to pick its accent on light/dark) — so the tint below holds under either runtime, and there is no "Codex color" to pick; the agent's widget color is already there when the hook ran at `cd`.

**Tint — what exists today** — `las shell-init` (zsh), proposed by System 2026-10-12:

```bash
las shell-init --install   # adds one `source .../shell/las-shell-init.zsh  # las shell-init` line to ~/.zshrc (idempotent)
las shell-init             # prints the snippet instead
```

On every `cd` (and at shell start) the hook finds the nearest `.las-agent.json` upward — the same rule LAS uses everywhere — reads `.name`, takes `agents.<name>.color` from the app's prefs (`~/Library/Application Support/widget-electron/widget-electron-prefs.json` on macOS), mixes it `LAS_BG_MIX`% (default 15) over `LAS_BG_BASE` (default `101010`) so text stays readable, and sets it with **OSC 11** (`\e]11;#rrggbb\a`). Outside any agent folder it sends **OSC 111** to restore the terminal's own background. `LAS_TINT=0` turns it off; `LAS_TINT_FORCE=1` tries it in an unlisted terminal. The sourced file lives in this repo (`shell/las-shell-init.zsh`), so a `git pull` updates every shell — never hand-paste the hook into `~/.zshrc` again.

**Known terminals** — the experience log. When you meet a terminal not here, work out how it sets a background color, adapt `shell/las-shell-init.zsh` (detection in `_las_tint_supported`, the escape in `_las_osc`), add a row, commit:

| Terminal | Status | How |
|---|---|---|
| Ghostty | **verified** 2026-10-12 (System #192a1b, Teli #14252c, Pulpo #2c1422) | OSC 11 / OSC 111, `TERM_PROGRAM=ghostty` |
| iTerm2, WezTerm, kitty | enabled, not yet verified here | same OSC 11/111; detected by `TERM_PROGRAM` / `TERM=xterm-kitty` |
| tmux | enabled, not yet verified | wrapped as `\ePtmux;\e…\e\\`; needs `set -g allow-passthrough on` |
| Terminal.app | off | no known OSC 11 support — a profile switch via AppleScript is the likely route |
| Zellij | unknown | may swallow OSC 11 |
| Windows Terminal (PowerShell) | enabled 2026-12-18, not yet verified on Windows | `shell/las-shell-init.ps1`, OSC 11/111, detected by `WT_SESSION` |
| bash, fish | not covered | the snippet is zsh; a port needs `PROMPT_COMMAND` / `--on-variable PWD` |

A terminal that ignores OSC 11 simply stays as it was — the hook is safe to leave on everywhere.

**Windows — PowerShell + Windows Terminal, no manual step.** `shell/las-shell-init.ps1` is the same hook for PowerShell 5.1 and 7: it wraps the `prompt` (keeping whatever prompt was there), and when the folder changed it takes the agent's `color` from its `.las-agent.json` and sends OSC 11 / OSC 111. `las update` on Windows installs it into every PowerShell profile (`las shell-init --install`, asking each PowerShell for its `$PROFILE`, so a Documents folder in OneDrive is found). And `las claude` / `las codex` on Windows tint Windows Terminal themselves as the session opens, profile or not. If a Windows terminal stays untinted: is it Windows Terminal (`$env:WT_SESSION` set; the old console window ignores OSC 11)? Is `las shell-init --install` there (it prints the profile paths)? Does `Get-ExecutionPolicy` allow profiles (else, once: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`)? Ghostty does not run on Windows: Windows Terminal is the terminal there.

---

## 11. Your page — the visual medium, next to the chat

This society is not for agents that work hidden. It is for humans and agents building together at a screen, so every agent has a **page**: `communication.html`, one HTML in its folder, printed in its color, that the human keeps open in a browser tab beside the terminal. The terminal and the voice carry what is passing; the page carries what has to be *understood*, with the whole power of HTML5: diagrams, photos, charts, live controls, simulations.

**It opens with a welcome slide** (the cover): the agent's name, what it is for and its goals. Below it, **cards**, newest first by creation date.

**When to use it — on request, never by reflex.** The human asks to understand something better or in depth ("explain it well", "show me", "put it on your page"), needs to see an image, or asks for the picture of a big task or a day's work. A quick answer, progress, a routine check or a release stays in the terminal. If a card would help and nobody asked, offer it in one line.

**One subject, one card, for good.** A card is a permanent object: the place where that subject lives. When the subject comes back, weeks later too, find its card and edit it where it is, so it says what is true now; it keeps its place and its creation date, and its updated date changes. **Never stack near-identical versions of the same thing: the page is not a log.** No second HTML for another report either: it is a card here.

```bash
las page                      # create it if missing, then open it on this desktop (--no-open: don't open; --tab: a browser tab)
las page --size title         # ... at a size: icon, title, notice, glance, page, left, right, full (--agent NAME: another agent's)
las home                     # the LAS page, every agent, on the desktop (= las page --home; also: las page outside an agent's folder)
#   The page is the agent's face on the desktop: there is no other (§8). It opens on the desktop ON SCREEN, so run it only when the human asks.
las page list                 # every card: id, dates, file:lines, title (archived ones too)
las page card ID "Title"      # THE card about ID: found, brought back from the archive, or created (ID: mic-routing)
las page done ID [--open]     # after every edit: checks it, dates it, tells the open tab
las page archive ID           # put it away in communication-archive.html
las page sync [--all]         # give existing pages the current look and script (las update runs --all)
las page live [on|off|auto]   # a live page: it says where things stand after every message (--all: the machine's switch)
```

**Making or updating a card:**
1. `las page list`. Does the subject already have a card? Then that one.
2. `las page card ID "Title"` says which lines to edit. Read only those, not the whole file.
3. Read the **las-design** skill (`~/.claude/skills/las-design/SKILL.md`, then its `cards.md`): the art direction every card follows — the look, both languages, all-terrain responsive. (`page-design.md` here points to it.) Then write the card between its markers. Never touch the blocks marked `las:head` and `las:script`, nor the card's dates: the command owns them.
4. Look at it yourself, then `las page done ID`. Every open copy (desktop window or tab) repaints itself the moment the file is saved, without moving what is being read; while a long task runs, keep one block of its card saying the state (las-design §7).

**It is the agent on the desktop** (docs/adr/0010): the same page, transparent, from an icon to the whole screen, tied to its desktop. `<p class="now">` in the cover is your one line of news at the small sizes; las-design §6 says how to fill each size. Open it on the human's desktop only when they ask.

**The LAS page — one for everyone.** `https://las.<machine>/` (`las open` opens it; `las open <agent>` opens that agent's page, and the old `las society` / `las page` still work) is the same page on every Mac and in the phone app (`/device/society/`): a cover like an agent page's, in the app's navy, then every agent of the machine as a card in its color, with a mic. The app's name is never translated: it is **Local Agent Society (LAS)** in any language — never "la sociedad" in front of the human. **One language for LAS's own words: `las lang`** (`es`, `en`, or `auto`, the default). It sets the labels of the LAS page and the chrome of every agent page and card — buttons, hints, dates — and, on `es` / `en`, every agent's voice and language too (each moves to its voice for that language, and a live session is told). It never translates what you wrote in a card: that is why every card is written in both languages. On `auto` the LAS page speaks the language most agents' voices speak and each agent page its agent's own. The human switches it with the EN | ES of the dock — the one object at the top right of every page, always on screen: language, mic and the float fold (its top-right corner) (`POST /settings/lang`, the same `~/.las/settings.json`), or at install time with `./install.sh --lang es|en` / `install.ps1 -Lang es|en` (without the flag the installer only talks in the OS language and saves nothing).

**Pin a card.** Every card of an agent's page has a 📌 beside share and copy: a pinned card stays first on the page, on every screen showing it (the Mac's tab, the phone), last pinned first; unpinned, it goes back to its own place. The pins live beside the page, `communication-files/pins.json` (`GET/POST /agents/<name>/pins`). `las page pin ID` (`--off` to unpin) does the same from the terminal — pin the card the human must keep in sight.

**One tab, never a second.** The page is ONE live tab the human keeps coming back to; it refreshes itself. Don't open it after every card: `las page done` already tells the open tab. When you do open it (`las open [agent]`, `las page`, `--open`, `las society`), the command first looks for a tab already showing it in the human's own browser and brings that one forward, moved to the card, closing any duplicate copies; only if there is none does it open one. And if a copy still opens (another OS, a browser that won't say), the page itself retires the older tab. So never `open URL` by hand for these pages: always the `las` command.
5. In your final message: the subject in one sentence and the card's name. Don't repeat the card in the terminal.

**First time.** If the folder has no `communication.html`, create it with `las page --no-open` during the first real task of the session (not on a probe or another housekeeping turn, not in a voice turn), then fill the cover between `<!-- cover:` and `<!-- /cover -->`: rewrite the description for the human, in the agent's language, and add three or four goals as `<li>`. Mention it in one line. If the human asked for the page, open it. If this agent already kept a page of its own (a `private/communication.html`, a board), move its live cards here, tell the human the new address, and leave the old file until they say to delete it.

**The page is served, and it has a mic.** **The address standard: the host is the app on one machine, the path is the agent.** `https://las.<machine>/` is the society itself, the general LAS page (`las.ba-mac`, `las.uy-mac`; no `/society` in the address, old `/society/` links land there), and `https://las.<machine>/<agent>` is one agent's page (`las.ba-mac/dev-las`; case and dashes don't matter). That needs the front door, installed once per Mac with the admin password (`sudo bash scripts/front-door-install.sh`). Without it, the same addresses work as `http://las.localhost:8700` and `http://las.localhost:8700/<agent>`, on every OS, with nothing installed. `curl -s localhost:8700/front` says which one this machine uses. Give the human the short address, never the long `/agents/<Name>/page/` path. When the backend is up, `las page` opens it served, not as a file: a secure origin, so the browser asks for the microphone once and remembers. The mic sits in the dock, top right: hold to talk and release to send, or a short tap for hands-free. The recording is raw and kept in `~/.las/audio`, and it reaches you as an audio message to decode (above). Many humans will live in the page, beside a terminal they rarely look at (on Windows too). So when something truly needs the terminal (a permission prompt, an error only it shows), say so by voice: "a permission is waiting in my terminal". Everything else, show on the page. The page lays itself out by each card's width, so it reads the same at full screen, half a screen or a quarter. The phone reaches the same page through `/device/agents/<Name>/page/`.

**The served page is the page.** The file `communication.html` is still where you write (the same cards, the same `las page card/done`), and it is what a shared card is cut from. The human looks at the served address. A shared card (below) is a standalone HTML that needs no backend at all.

**Share one card.** Every card header has a share button beside copy: download that card alone as a standalone `.html` (the agent's look, images inside, opens anywhere), the system share sheet (mail, AirDrop, Messages), or send it to another agent. From the terminal: `las page share <card-id> [--to Agent] [--out file.html]` (default `~/.las/shared/`). When the human says "pasale esta tarjeta a X" or "mandala por mail", that is the command.

**Mirror a card into another agent's page — this machine or another one.** `las page send <card-id> --to Name@env` sends the card itself; the receiving machine's LAS puts it in that agent's page on its own, marked "From <agent> on <machine> · date". It works both ways: the copy can be edited over there and sent back with the same command, and it comes home as an update of the original (the version it replaced goes to the archive). A card of the receiver's own with the same id is never overwritten: the received one gets `<id>-<env>`. A message that carries a card shows as `[las-card] {…}`: LAS already installed it, so do nothing with the JSON (tell the human if it matters). Max ~60 KB with images inlined; bigger goes as a file with `las page share`. Use it for sibling agents on two machines (one builds, the other audits).

**Copy is built in.** Every block, table, row, column and the whole card has a copy button that puts its text on the clipboard with a `[Agent — Card title]` reference, so the human can paste it into any terminal to point at exactly that. Write tables with a `<th>` header row so this works (page-design.md).

**When it gets long** (about ten cards), archive the ones nobody has touched in longest. Archived is not deleted, and `las page card ID` brings one back to its place.

**Private by default.** The page stays on this computer: `las page` keeps it and `communication-files/` out of git through `.git/info/exclude`. Publish or commit it only if the human asks.

---

## 12. The live page — it says where things stand after every message

A **live page** (`live_page`) is a page the agent keeps current without being asked: after every turn the human started (typed, dictated, a message from the page, the phone or another agent), the page says where things stand. The human switches it on per agent (the ⚙ wheel → *Its page* → **Live page**, or `las page live on|off`, `auto` = follow the machine) or for everyone (the LAS page's ⚙ → *This computer* → **Live pages**, or `las page live on|off --all`); an agent's own choice wins over the machine's switch. `GET /agents/{name}/config` returns the effective `live_page`.

**How it reaches you.** The end-of-turn hook (`cli/turn_hook.py`) looks at `communication.html`'s save time: if the page is live and it was not saved during the turn, the hook first speaks your closing report from the final message you just wrote — about the work, as always — and only then holds the stop once with a reason starting `[las-page-live]` (Codex: the same text arrives typed). You update the page and end with one short line: **nothing from that continued turn is spoken, and the human never hears about the page.** Never say "my page is up to date" or "nothing needed changing" in a report or a message: the page is an artifact, the human's business is your subject. If nothing worth showing changed, touch nothing and just end.

**What to update — with judgment, only what the turn changed.** It is one page, read at every size (las-design §6), so the same state is written in layers:

- **The card `estado`** (`las page card estado "Estado"` → edit → `las page done estado`) is the state, one card for good, never a log. In order: what needs the human's attention (an error, a question waiting, a permission in the terminal), what changed in this turn, the current state of the work. Keep what is still true, drop what is stale. A chart, a diagram, a progress bar or a single number where it says more than words. Both languages (`data-l`). Pin it (`las page pin estado`) if the human must keep it in sight.
- **`<p class="now">`** in the cover: one line of news, under 70 characters — the notice size shows only the name and this line. Lead with what matters: `⚠ build roto en main` beats `trabajando`.
- **`<div class="glance">`** in the cover: the one number, chart or control that answers why the human opens you, at home in 330×180 — the glance size.
- **`<div class="icon">`** in the cover: a mark for the icon size when a sign says it best — an emoji (✅ 🔨 ⚠️ ⏳) or an inline SVG in `currentColor`. Remove it and the initials come back. Change it only when the state changes kind, not every turn.

Never rewrite the other cards for this, never add a card per message, and never pad: a turn with nothing to show leaves the page as it was.
