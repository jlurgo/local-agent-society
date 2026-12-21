---
name: local-agent-widget
description: Open the local agent's page on this desktop (the classic widget is gone — the page replaced it).
allowed-tools: Bash(python3:*)
---

# /local-agent-widget — the agent's page on this desktop

**The classic widget was deleted (2026-12-17, docs/adr/0010).** On the desktop an agent IS its page: its
`communication.html`, served by the backend, shown as a window at any size from an icon to the whole screen.
This skill keeps its old name so `/local-agent-widget` still works; it opens the page.

## Steps

```bash
PATH="$HOME/.local/bin:$PATH" las page            # this folder's agent, on this desktop (made if missing)
PATH="$HOME/.local/bin:$PATH" las page --agent X  # another agent
PATH="$HOME/.local/bin:$PATH" las home            # the LAS page: every agent (= las page --home)
```

If no `.las-agent.json` is found, tell the user to run `las agent new NAME` first.

Report in one line: the page is open on this desktop.

## The page's controls

- **Size**: double-click the top strip; the window snaps between icon, title, notice, glance, page, left, right, full.
- **⚙ wheel** (in the dock): this agent's settings — color, transparency, always at the top, grow when you leave the
  desktop, voice, mute, language, delete. On the LAS page, every agent's.
- **⌨** (the sheet): write to the agent. **🎤** (the dock): hold to talk, tap for hands-free.
- **Right-click**: the window menu (sizes, close).

The voice is not the page's: one hidden window of the app speaks for every agent, so closing a page never silences it.
