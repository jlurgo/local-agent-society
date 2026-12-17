---
name: local-agent-society
description: Multi-agent society for Claude Code. Each project folder gets a named agent that shares a port registry, communicates via vortexia (a local MQTT broker), and announces via macOS TTS.
version: 2.0.0
author: josetabuyo
requires: macOS, Python 3.10+, Node.js 18+, Claude Code CLI, iTerm2
---

# Local Agent Society

A system that turns Claude Code sessions into a coordinated society of agents.

## Concepts

- **Agent** — a named identity tied to a project directory (e.g. `System`, `Garantido`), declared in that directory's `.las-agent.json`
- **Voice** — each agent has one unique TTS voice with a fixed language
- **Widget** — an always-on-top floating tray window showing the agent name on every Space
- **Inject** — send a message to another agent via `las agent inject` or `POST /agents/{name}/inject`, delivered over vortexia (`las/agent/{name}/inbox`) into a broker-owned mailbox, and from there live into the recipient's Claude Code session by the LAS channel (`bridge/`, sessions started with `las claude`) — or into a plain terminal / any other runtime with `las bridge shell|exec|stdout`; `las agent poll` drains it by hand

## Install

```bash
git clone https://github.com/josetabuyo/local-agent-society
cd local-agent-society
./install.sh
```

`./uninstall.sh` removes the system; `./update.sh` pulls latest and reinstalls. These are also reachable as `las install` / `las uninstall` / `las update`.

## Usage

Open a terminal in any project folder:
```
las agent new MyProject
```

That's it. The command handles the rest: it writes `.las-agent.json`, registers the agent with the backend, assigns a voice, and opens the widget.

Once registered, key day-to-day commands are `las agent inject NAME "msg"` (send NAME a message over vortexia), `las agent poll` (drain your own vortexia inbox), `las widget [NAME]` (reopen a widget), and `las ports claim APP` (safely grab a port before starting a server).

## Skills

| Skill | Description |
|-------|-------------|
| `/local-agent-voice [VoiceName]` | Change the agent's TTS voice |
| `/local-agent-pronunciation <text>` | Set phonetic hint for TTS |
| `/local-agent-widget` | Open the agent's page on this desktop (the widget is gone) |

## API

Backend runs at `http://localhost:8700`. Full endpoint list is in `README.md`; the ones most relevant to agent-to-agent coordination:

| Endpoint | Description |
|----------|-------------|
| `GET /agents` | List all registered agents |
| `POST /agents/{name}/inject` | Publish a message to the agent's vortexia inbox |
| `GET /agents/{name}/vortexia/poll` | Drain the agent's vortexia inbox |
| `GET /ports` | Port registry |
| `GET /ports/free` | Get a free port |
| `POST /ports/claim` | Atomically claim + register a port |
| `POST /queue/speak` | Enqueue a TTS message |
| `POST /attribution` | Record file attribution |
| `GET /attribution?file=...` | Who wrote what |
| `GET /docs` | Interactive API docs (Swagger UI) |
