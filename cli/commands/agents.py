import datetime
from cli.oscompat import open_url
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import quote
import click
from cli import api
from cli.commands import complete_agent_names, complete_voice_names
from cli.commands._agent_common import resolve_agent_name
from cli.agent_config import (TARGET_ALL, TARGET_DEFAULT, TITLE_SOFT_CAP, BrokenAgentConfig, normalized_agent_config,
                              read_agent_config, write_agent_config)
from cli.path_utils import AGENT_CONFIG_FILENAME, agent_config_path
from cli.hierarchy import tree_lines
from cli import terminal


@click.group()
def agent():
    """Manage agents.

    Cross-machine messaging already exists — don't rebuild it. `send --to
    "Name@env"` reaches an agent on a different Mac via vortex-relay (LAN
    direct when possible, falling back to a Nostr relay). See `las agent
    send --help` and the /las-agent skill before assuming this needs a
    new mechanism.
    """


@click.command("agents")
@click.option("--inactive", "inactive_only", is_flag=True, help="Show only inactive (put-away) agents.")
@click.option("--active", "active_only", is_flag=True, help="Show only active agents (default: shows all).")
@click.option("--tree", "as_tree", is_flag=True, help="Render the folder-derived hierarchy (parents above their subordinates).")
def agents_list(inactive_only, active_only, as_tree):
    """List all registered agents."""
    data = api.get("/agents")
    if not data:
        click.echo("No agents registered.")
        return
    if as_tree:
        for line in tree_lines(data, marker=lambda n, i: "  (inactive)" if i.get("inactive") else ""):
            click.echo(line)
        return
    if inactive_only:
        data = {n: i for n, i in data.items() if i.get("inactive")}
    elif active_only:
        data = {n: i for n, i in data.items() if not i.get("inactive")}
    if not data:
        click.echo("No matching agents.")
        return
    from cli import voice_catalog
    click.echo(f"{'Name':<20} {'Voice':<28} {'Status':<10} {'Path'}")
    click.echo("-" * 90)
    for name, info in data.items():
        status = "inactive" if info.get("inactive") else "active"
        voice = voice_catalog.voice_of(name, _config_at(info.get("path")))[0] or "?"
        click.echo(f"{name:<20} {voice:<28} {status:<10} {info.get('path','?')}")


def _config_at(path) -> dict:
    """The .las-agent.json in `path` ({} when there is none or it is unreadable)."""
    file = agent_config_path(path) if path else None
    try:
        return read_agent_config(file) if file else {}
    except Exception:
        return {}


def _society_defaults(registry: dict) -> tuple[str, str | None]:
    """(locale, gender) most agents on this machine have — what a new agent starts with."""
    from collections import Counter
    from cli import voice_catalog
    configs = [_config_at(info.get("path")) for info in registry.values()]
    locales = Counter(voice_catalog.locale_of(c) for c in configs if c)
    locale = locales.most_common(1)[0][0] if locales else "en-US"
    lang = locale.split("-")[0]
    genders = Counter(voice_catalog.gender(c["tts_voice"]) for c in configs
                      if c and voice_catalog.locale_of(c).startswith(lang) and voice_catalog.find(c.get("tts_voice") or ""))
    gender = genders.most_common(1)[0][0] if genders else None
    return locale, (gender if gender in ("female", "male") else None)


@agent.command("new")
@click.argument("name")
@click.option("--voice", default=None, shell_complete=complete_voice_names,
              help="Kokoro voice id (`las voices list`). Default: a free one, of the language and gender most agents here have.")
@click.option("--locale", default=None, help="Language, e.g. es-MX or en-US. Default: the one most agents here have.")
@click.option("--dir", "target_dir", default=None,
              help="Directory for the agent (default: current directory).")
def new(name, voice, locale, target_dir):
    """Create a new agent: writes .las-agent.json, registers with backend, launches widget."""
    cwd = Path(target_dir).resolve() if target_dir else Path.cwd()

    # Ensure target dir exists
    cwd.mkdir(parents=True, exist_ok=True)

    # Guard: don't overwrite an existing agent (new or legacy filename)
    existing_file = agent_config_path(cwd)
    if existing_file:
        existing = json.loads(existing_file.read_text()).get("name", "?")
        click.echo(f"Error: {existing_file} already exists (agent '{existing}'). "
                   "Use `las agent rename` or delete it first.")
        raise SystemExit(1)
    agent_file = cwd / AGENT_CONFIG_FILENAME

    # Language and voice: what is given, else what the society here has.
    from cli import voice_catalog
    default_locale, gender = _society_defaults(api.get("/agents") or {})
    if voice:
        known = voice_catalog.find(voice)
        if not known:
            click.echo(f"Error: unknown voice '{voice}' — see `las voices list`.")
            raise SystemExit(1)
        locale = locale or known["lang"]
    locale = locale or default_locale
    if not voice:
        query = f"/voices/random?locale={quote(locale)}" + (f"&gender={gender}" if gender else "")
        voice = (api.get(query) or {}).get("voice") or voice_catalog.hashed_voice(name, locale)
    chosen_voice = voice

    # Write .las-agent.json
    # The canonical shape (cli/agent_config.py normalized_agent_config):
    # response_length_hint is a soft target for this agent's own spoken
    # lines, never a truncation; the descriptions start empty and scope_docs
    # lists whatever identity docs the folder already has (README, ...).
    agent_data = normalized_agent_config(
        {"name": name, "locale": locale, "tts_voice": chosen_voice, "created": str(datetime.date.today())}, cwd)
    try:
        agent_file.write_text(json.dumps(agent_data, indent=2, ensure_ascii=False))
    except OSError as exc:
        click.echo(f"Error: could not write {agent_file}: {exc}")
        raise SystemExit(1)
    click.echo(f"Created {agent_file}")

    # Register with backend
    api.post("/agents", {
        "name": name,
        "path": str(cwd),
    })
    click.echo(f"Registered '{name}' with backend.")

    # Launch widget
    open_url(f"localagentsociety://{quote(name, safe='')}?action=reopen")
    click.echo(f"Widget launched.")

    # Announce
    lang = locale.split("-")[0]
    greeting = f"Hello, I am {name}, ready." if lang != "es" else f"Hola, soy {name}, listo."
    api.post("/queue/speak", {"text": greeting, "name": name})

    click.echo(f"\nAgent '{name}' created — voice: {chosen_voice}, locale: {locale}")


@agent.command("restore")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def restore(name):
    """Restore .las-agent.json from backend registry (use if accidentally deleted)."""
    cwd = Path.cwd()
    agents = api.get("/agents")
    if not agents:
        click.echo("Error: no agents registered in backend.")
        raise SystemExit(1)

    if name:
        info = agents.get(name)
        if not info:
            click.echo(f"Error: agent '{name}' not found in backend.")
            raise SystemExit(1)
    else:
        info = next((v for v in agents.values() if Path(v.get("path", "")) == cwd), None)
        if not info:
            click.echo(f"Error: no agent registered for {cwd}. Pass NAME explicitly.")
            raise SystemExit(1)
        name = info.get("name") or next(k for k, v in agents.items() if v is info)

    target = cwd / AGENT_CONFIG_FILENAME
    from cli import voice_catalog
    data = normalized_agent_config({
        "name": name,
        "locale": info.get("locale") or voice_catalog.legacy_locale(info.get("voice")) or "en-US",
        "pronunciation": info.get("pronunciation") or name,
        "created": info.get("registered_at", "")[:10],
    }, cwd)
    try:
        target.write_text(json.dumps(data, indent=2, ensure_ascii=False))
    except OSError as exc:
        click.echo(f"Error: could not write {target}: {exc}")
        raise SystemExit(1)
    click.echo(f"Restored {AGENT_CONFIG_FILENAME} for '{name}' (voice: {data['tts_voice']}).")


@agent.command("sync")
def sync():
    """Sync the agent config in the current directory to the backend registry."""
    p = agent_config_path(Path.cwd())
    if not p:
        click.echo(f"Error: no {AGENT_CONFIG_FILENAME} in current directory.")
        raise SystemExit(1)
    d = json.loads(p.read_text())
    payload = {
        "name":          d["name"],
        "path":          str(Path.cwd()),
        "pronunciation": d.get("pronunciation"),
    }
    api.post("/agents", payload)
    click.echo(f"Synced '{d['name']}' to backend.")


@agent.command("normalize")
@click.argument("name", required=False, shell_complete=complete_agent_names)
@click.option("--all", "every", is_flag=True, help="Every registered agent on this machine.")
@click.option("--dry-run", is_flag=True, help="Only say which files would change.")
def normalize(name, every, dry_run):
    """Bring .las-agent.json to the canonical shape — fill what is missing, never overwrite what is there.

    Adds any missing locale, pronunciation, response_length_hint, descriptions,
    scope_docs (discovered: .vxia-scope.<N>.md, then README.md) and the
    sessions section, in one fixed key order. A file that is not valid JSON is
    reported and left alone.
    """
    registry = api.get("/agents") or {}
    names = sorted(registry) if every else [resolve_agent_name(name)]
    changed = 0
    for n in names:
        path = registry.get(n, {}).get("path")
        file = agent_config_path(path) if path else None
        if not file:
            click.echo(f"  {n}: no {AGENT_CONFIG_FILENAME} at {path or '?'}")
            continue
        try:
            current = read_agent_config(file, strict=True)
        except BrokenAgentConfig as exc:
            click.echo(f"  {n}: {exc} — fix it by hand")
            continue
        fixed = normalized_agent_config(current, file.parent)
        if fixed == current and list(fixed) == list(current):
            click.echo(f"  {n}: ok")
            continue
        added = [k for k in fixed if k not in current]
        dropped = [k for k in current if k not in fixed]
        changed += 1
        what = ([f"{'would add' if dry_run else 'added'} {', '.join(added)}"] if added else []) + \
               ([f"{'would drop' if dry_run else 'dropped'} {', '.join(dropped)}"] if dropped else [])
        click.echo(f"  {n}: {'; '.join(what) or 'key order'}")
        if not dry_run:
            write_agent_config(file, fixed)
    click.echo(f"{changed} file(s) {'to change' if dry_run else 'changed'} of {len(names)}.")


@agent.command("delete")
@click.argument("name", required=False, shell_complete=complete_agent_names)
@click.option("--yes", is_flag=True, help="Skip confirmation prompt.")
def delete(name, yes):
    """Unregister an agent from the backend (does not delete files)."""
    name = resolve_agent_name(name)
    if not yes:
        click.confirm(f"Unregister '{name}' from the backend?", abort=True)
    api.delete(f"/agents/{name}")
    click.echo(f"Agent '{name}' unregistered.")


@agent.command("focus")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def focus(name):
    """Bring the agent's iTerm2 window to the front."""
    name = resolve_agent_name(name)
    result = api.post(f"/agents/{name}/focus", {})
    focused = result.get("focused", False)
    click.echo(f"{name}: {'focused' if focused else 'session not found'}")


@agent.command("inject")
@click.argument("name", shell_complete=complete_agent_names)
@click.argument("message")
@click.option("--from", "from_agent", default=None, help="Sender name shown to the recipient")
def inject(name, message, from_agent):
    """Send a message to another agent via vortexia (las/agent/<name>/inbox)."""
    payload = {
        "message": message,
        "source": "agent" if from_agent else "external",
    }
    if from_agent:
        payload["from_agent"] = from_agent
    result = api.post(f"/agents/{name}/inject", payload)
    injected = result.get("injected", False)
    if injected:
        status = "sent via vortexia"
    else:
        status = "vortexia unreachable — not delivered (is `vortexia start` running?)"
    click.echo(f"{name}: {status}")


@agent.command("send")
@click.argument("message")
@click.option("--to", default=None, help="Exact agent name, optionally \"Name@env\" for a specific environment (cross-machine)")
@click.option("--scope", default=None, help="Free-text scope/intent instead of an exact name — broadcasts to whoever matches, possibly more than one agent")
@click.option("--from", "from_agent", default=None, help="Sender name shown to the recipient(s)")
@click.option("--children", "to_children", is_flag=True,
              help="Deliver to every subordinate of --to (agents whose folder sits under its folder) instead of to --to itself")
@click.option("--deep", is_flag=True, help="With --children: the whole subtree, not only direct subordinates")
@click.option("--friends", "to_friends", is_flag=True,
              help="Deliver to every las-friend of --to (the `friends` list in its .las-agent.json) instead of to --to itself")
@click.option("--session", "session", default=None, help="Only one of the recipient's connected sessions: a session id, or a runtime (claude, claudeRelay, codex, shell). Default: the last one used.")
@click.option("--all-sessions", is_flag=True, help="Every connected session of the recipient, one delivery each (like --children, but across its runtimes).")
@click.option("--cc", is_flag=True, help="Also hand the recipient's last-used session a for-the-record copy (kind cc) when the message goes to another session — e.g. a command for its shell that its Claude should know about.")
@click.option("--command", "as_command", is_flag=True, help="Mark the message as a command (kind command): a shell session runs it after y/N. A shell session is handed everything as a command anyway; use this to make an intelligent session run it too.")
def send(message, to, scope, from_agent, to_children, deep, to_friends, session, all_sessions, cc, as_command):
    """Generic send: point-to-point (--to) or scope broadcast (--scope), local or cross-machine.

    Replaces `inject`'s exact-name-only, single-machine model with one
    primitive that also reaches another environment (a different Mac,
    via vortex-relay — see vortexia/docs/vortex-relay-poc.md):

    \b
      las agent send --to System "..."            # local, or vortex-relayed if not found locally
      las agent send --to "System@uy-mac" "..."    # explicit, disambiguates a name collision
      las agent send --scope "facturacion, pagos" "..."   # broadcast; 0, 1, or several may reply
      las agent send --to RelayRobotics --children "..."  # every subordinate of RelayRobotics (see `las agent children`)
      las agent send --to Monkey --friends "..."           # every las-friend of Monkey (see `las agent friends`)
      las agent send --to Robo --session shell "ls -la"    # one connected session of Robo (see `las agent sessions`)
      las agent send --to Robo --all-sessions "heads up"   # every connected session of Robo
      las agent send --to Robo --session shell --cc "make test"   # the shell runs it (after y/N), Robo's Claude gets a cc

    With no --session/--all-sessions the recipient's own choice applies
    (`las agent target`): its last-used session, all of them, or one.

    `inject` still works unchanged for existing scripts/skills — this is
    the new generic entry point going forward, not a replacement in place.
    """
    if bool(to) == bool(scope):
        raise click.UsageError("exactly one of --to or --scope is required")
    if (to_children or deep) and not to:
        raise click.UsageError("--children/--deep need --to <ParentAgent>")
    if to_friends and (not to or to_children):
        raise click.UsageError("--friends needs a plain --to <Agent> (not with --children)")
    group = to_children or to_friends
    if (session or all_sessions) and (not to or group or scope):
        raise click.UsageError("--session/--all-sessions need a plain --to <Agent>")
    if session and all_sessions:
        raise click.UsageError("--session and --all-sessions are exclusive")
    if cc and (not to or group or scope or all_sessions):
        raise click.UsageError("--cc needs a plain --to <Agent> (it copies the last-used session; with --all-sessions it already gets the message)")

    payload = {"message": message, "source": "agent" if from_agent else "external"}
    if from_agent:
        payload["from_agent"] = from_agent

    if to_children:
        # Hierarchy is folder-derived (cli/hierarchy.py) — ask the backend,
        # which owns the registry.
        info = api.get(f"/agents/{quote(to, safe='')}/hierarchy?deep={'true' if deep else 'false'}")
        _fan_out(to, [c["name"] for c in info.get("children", [])], payload, "subordinates", "" if deep else " (try --deep)")
        return
    if to_friends:
        info = api.get(f"/agents/{quote(to, safe='')}/friends")
        _fan_out(to, [f["name"] for f in info.get("friends", []) if f.get("registered")], payload, "friends", " (add one with `las agent friends --add NAME`)")
        return

    if to and "@" in to and (session or all_sessions):
        # Another machine: the session travels in the address
        # (Name@env/<sid|runtime|*>, vortexia/PROTOCOL.md) and is resolved
        # there, by the recipient's own environment.
        payload["to"] = f"{to}/{session or '*'}"
    elif to:
        payload["to"] = to
        if session:
            payload["session"] = session
        if all_sessions:
            payload["all_sessions"] = True
        if cc:
            payload["cc"] = True
    else:
        payload["scope"] = scope
    if as_command:
        payload["kind"] = "command"

    result = api.post("/agents/send", payload)
    injected = result.get("injected", False)
    mode = result.get("mode", "?")
    relayed = result.get("relayed", False)
    target = to or f'scope "{scope}"'
    if injected:
        status = f"sent via vortexia ({mode}{', vortex-relay' if relayed else ''})"
        if mode == "session":
            status = f"sent to session {session or result.get('targets', ['?'])[0]!r} via vortexia"
        elif mode == "all-sessions":
            status = "sent to every connected session via vortexia"
        if result.get("fallback_from"):
            status += f" (its target {result['fallback_from']!r} is not connected — went to the last-used session)"
        if result.get("cc"):
            status += " + cc to the last-used session"
    else:
        status = "vortexia unreachable — not delivered (is `vortexia start` running?)"
    click.echo(f"{target}: {status}")
    if result.get("notice"):  # that machine lists no such agent: probably a typo
        click.echo(f"  ⚠️  {result['notice']}", err=True)
    others = result.get("sessions") or []
    if injected and to and not session and not all_sessions and len(others) > 1:
        # The recipient's own choice decided; say there was one to make.
        click.echo(f"  {to} has {len(others)} sessions — next time pick one with --session:")
        for s in others:
            click.echo("    " + _session_line(s))


def _fan_out(to: str, targets: list, payload: dict, what: str, empty_hint: str = "") -> None:
    """One point-to-point send per target, so each lands in its own vortexia inbox; exit 1 if any was not delivered."""
    if not targets:
        click.echo(f"{to}: no {what}{empty_hint}")
        return
    failures = 0
    for target in targets:
        ok = api.post("/agents/send", {**payload, "to": target}).get("injected", False)
        failures += 0 if ok else 1
        click.echo(f"{target}: {'sent via vortexia' if ok else 'not delivered'}")
    click.echo(f"{to}: {len(targets) - failures}/{len(targets)} {what} reached")
    if failures:
        raise SystemExit(1)


def _session_line(s: dict) -> str:
    title = f'"{s["title"]}"' if s.get("title") else "(no title yet)"
    flags = ("  *default" if s.get("default") else "") + ("" if s.get("intelligent", True) else "  [commands only]")
    return f"{s['sid']:<28} {s.get('runtime', '?'):<11} {title}{flags}"


@agent.command("friends")
@click.argument("name", required=False, shell_complete=complete_agent_names)
@click.option("--add", "add", multiple=True, shell_complete=complete_agent_names, help="Link this agent (repeatable).")
@click.option("--remove", "remove", multiple=True, shell_complete=complete_agent_names, help="Unlink this agent (repeatable).")
def friends(name, add, remove):
    """An agent's las-friends, of both kinds — show them, add or remove peers.

    \b
    Two kinds of friendship:
      peer       chosen: listed in `friends` of .las-agent.json (--add / --remove)
      container  from the folders: the agent whose folder holds this one is its
                 container, the agents inside its folder are contained in it.
                 Never declared: move the folder and it follows.

    \b
      las agent friends                    # the friends of the agent in the cwd
      las agent friends --add Vortexia     # link one (it is mutual when Vortexia links back)
      las agent friends --remove Vortexia  # unlink it (only this side)
      las agent friends --add coach@uy-mac # another Mac: Name@env, over vortex-relay
      las agent send --to Monkey --friends "¿en qué andan?"   # message all of them

    Stored as `friends` in the agent's .las-agent.json; the widget's children
    drawer shows them (list and panel tabs) next to its sessions.
    """
    name = resolve_agent_name(name)
    base = f"/agents/{quote(name, safe='')}/friends"
    view = None
    for friend in add:
        view = api.put(f"{base}/{quote(friend, safe='')}")
    for friend in remove:
        view = api.delete(f"{base}/{quote(friend, safe='')}")
    view = view or api.get(base)
    rows = view.get("friends", [])
    if view.get("container"):
        click.echo(f"{'inside ' + view['container']:<24} container (folder)")
    for kid in view.get("contained") or []:
        click.echo(f"{kid:<24} contained (folder)")
    if not rows and (view.get("container") or view.get("contained")):
        click.echo("no peers yet — add one with `las agent friends --add NAME`")
        return
    if not rows:
        click.echo(f"{name}: no friends yet — add one with `las agent friends --add NAME`")
        return
    for f in rows:
        if f.get("remote"):
            click.echo(f"{f['name']:<24} on {f['remote']} — via vortex-relay")
            continue
        flags = ("  mutual" if f.get("mutual") else "") + ("" if f.get("registered") else "  [not registered]") + ("  [widget closed]" if f.get("inactive") else "")
        click.echo(f"{f['name']:<24} peer, {f.get('sessions', 0)} session(s){flags}")


@agent.command("children")
@click.argument("name", required=False, shell_complete=complete_agent_names)
@click.option("--deep", is_flag=True, help="Whole subtree, not only direct subordinates")
def children(name, deep):
    """List the subordinates of an agent (default: the agent in the cwd).

    Hierarchy is read from the folders, never declared: any registered agent
    whose path sits under this agent's path is a subordinate. Create one with
    `las agent new NAME --dir <repo>` from inside the parent's folder.
    """
    name = resolve_agent_name(name)
    info = api.get(f"/agents/{quote(name, safe='')}/hierarchy?deep={'true' if deep else 'false'}")
    kids = info.get("children", [])
    if not kids:
        click.echo(f"{name}: no subordinates" + ("" if deep else " (try --deep)"))
        return
    for c in kids:
        click.echo(f"{c['name']:<20} {c.get('voice') or '?':<28} {c.get('path', '?')}")


@agent.command("parent")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def parent(name):
    """Print the agent this one reports to (nearest registered ancestor folder), if any."""
    name = resolve_agent_name(name)
    info = api.get(f"/agents/{quote(name, safe='')}/hierarchy")
    click.echo(info.get("parent") or f"{name}: top-level (no parent agent)")


@agent.command("register")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def register(name):
    """Announce presence on vortexia (las/agent/<name>/presence, retained online).

    Called by the /las-agent skill at the start of a session. One-shot —
    doesn't hold a live MQTT connection open, so it's safe to run from a
    short-lived CLI process.
    """
    name = resolve_agent_name(name)
    result = api.post(f"/agents/{name}/vortexia/register", {})
    status = "online" if result.get("registered") else "vortexia unreachable — presence not set"
    click.echo(f"{name}: {status}")


@agent.command("poll")
@click.argument("name", required=False, shell_complete=complete_agent_names)
@click.option("--timeout", default=2.0, type=float, help="Seconds to wait for pending inbox messages.")
def poll(name, timeout):
    """Drain this agent's mailbox and print everything that was queued.

    Called by the /las-agent skill at the start of a session. The broker
    keeps a persistent mailbox per agent (vortexia/PROTOCOL.md "Mailboxes"):
    every message sent while no session was open is waiting here, in order.
    Prints "no pending messages" without draining when a live `las agent
    listen` already holds the mailbox — that listener is the delivery path.
    """
    name = resolve_agent_name(name)
    # The backend drains the mailbox while it waits: a client that gives up first
    # would drop what it drained. Wait for the poll itself plus a margin.
    result = api.get(f"/agents/{name}/vortexia/poll?timeout={timeout}", timeout=timeout + 10)
    messages = result.get("messages", [])
    if not messages:
        click.echo(f"{name}: no pending messages.")
        return
    click.echo(f"{name}: {len(messages)} pending message(s):")
    for m in messages:
        sender = m.get("from", "?")
        text   = m.get("text", "")
        click.echo(f"  [{sender}]: {text}")


def _bridge_sessions(name: str) -> list:
    """Connected bridge sessions of `name` per the backend ([] when none, or backend down)."""
    try:
        view = api.get(f"/agents/{quote(name, safe='')}/sessions") or {}
    except SystemExit:
        return []
    return view.get("sessions") or []


def _stand_by_forever(name: str, sessions: list) -> None:
    """Hold nothing, say it once, wait to be killed (or for the old session's Monitor to expire)."""
    runtimes = ", ".join(sorted({s.get("runtime", "?") for s in sessions}))
    click.echo(f"{name}: a bridge session already delivers this mailbox ({runtimes}) — `las agent listen` is retired, standing by without consuming anything. Restart this session with `las claude` to get the channel.", err=True)
    sys.stdout.flush()
    while True:
        time.sleep(3600)


def _legacy_listen_stand_down(name: str) -> None:
    """`las agent listen` is the pre-bridge consumer (docs/adr/0004). A session
    opened before the migration still re-arms it under a Monitor, and if a
    bridge session (`las claude|codex|shell`) now holds the same agent's
    mailbox, the two kick each other off the persistent session until one
    gives up — seen live on 2026-09-28 (`las codex` in RelayRobotics lost to
    a stale listener three times and quit). So when the backend lists any
    connected session for this agent, this process holds NOTHING and just
    waits quietly until it is killed or its Monitor expires: no fight, no
    exit-code churn in the old session, and the bridge keeps delivering.
    Checked at start here, and again on every unexpected drop (see
    on_disconnect): a bridge that arrives LATER kicks us once, we look, and
    we yield instead of kicking back."""
    sessions = _bridge_sessions(name)
    if sessions:
        _stand_by_forever(name, sessions)


@agent.command("listen")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def listen(name):
    """Stay connected and print each inbox message the INSTANT it arrives.

    `las agent poll` only catches whatever happens to be waiting at the
    moment you run it — good for "what did I miss since last time" at
    session start, useless for hearing something the moment it's said.
    `listen` is the live counterpart: it holds an MQTT connection open and
    prints one JSON line per message as it arrives, forever, until killed.

    This is meant to run under something that reacts to each printed line —
    Claude Code's Monitor tool is the intended consumer (see
    .claude/skills/las-agent/SKILL.md, which wires this up automatically at
    session start so live delivery is standard behavior for every agent,
    not something improvised per-conversation).

    It connects as the agent's MAILBOX consumer (client id las-agent-<name>,
    persistent session — see vortexia/PROTOCOL.md "Mailboxes"): on connect
    the broker hands over everything queued while nobody was listening, in
    order, then live traffic; each message is consumed by being acknowledged
    (QoS 1), nothing to clear. While `listen` runs it IS the delivery path —
    `las agent poll` sees the session is held and stands down. A dropped
    connection (keep-alive timeout after a system stall, a broker restart)
    is reconnected automatically — the session survives on the broker, so
    nothing is lost, and the reconnect notice goes to stderr, which the
    Monitor tool keeps in its output file without raising an event. Only one
    consumer can hold the session, though: if every reconnected connection
    dies within seconds (3 in a row), another client with this client id is
    taking the session over each time, and this process exits (exit 2)
    instead of fighting it forever. The /las-agent skill's "purge before
    Monitor" step exists for exactly that. Connection *lifetime* is the
    discriminator, not wall-clock spacing between drops: a keep-alive
    timeout after the Mac slept, or after the broker's event loop stalled
    (vortexia's watchdog logs 60–400s "process not scheduled" gaps, several
    per hour some evenings), always follows a connection that lived a full
    keep-alive period — and sleep jumps the wall clock, so a burst of such
    drops must never read as a fight.

    Mechanically (and silently — no TTS) answers the mic self-test sentinel
    (see widget.js's MIC_SELFTEST_PING and runMicSelfTest) the instant it
    arrives, by publishing a "mic-selftest-pong" envelope straight back on
    this same inbox topic — no LLM session needs to notice or act for the
    double-click self-test to succeed. This is deliberately decoupled: the
    widget's self-test only needs to know the mic → vortexia → a live
    terminal-side listener pipe is intact, which this process alone already
    proves just by being connected and running; it says nothing about
    whether an actual Claude Code session is attached and paying attention,
    so it must not speak out loud as if a real reply happened. Whether an
    LLM is attached and chooses to also answer with an audible "OK" (see the
    `las-agent` skill's "Ping de self-test" section) is a separate, optional
    layer — the widget reacts to whichever confirmation (silent pong or
    spoken "OK") arrives first.
    """
    name = resolve_agent_name(name)
    _legacy_listen_stand_down(name)
    ports = api.get("/ports") or {}

    # Reuse the backend's vendored vortexia client (topic naming, envelope
    # shape, broker port resolution) instead of duplicating that logic here.
    backend_dir = Path(__file__).resolve().parents[2] / "backend"
    sys.path.insert(0, str(backend_dir))
    import vortexia_client as vx  # noqa: E402  (path must be set first)
    import paho.mqtt.client as mqtt  # noqa: E402

    # Same precedence as backend/main.py's _vortexia_mqtt_port: the live
    # broker's vortexia.port.json beats the registry, whose claim can be
    # stale after a reboot race (see resolve_mqtt_port's docstring).
    mqtt_port = vx.resolve_mqtt_port(ports, default=None)
    if mqtt_port is None:
        click.echo("vortexia unreachable — is `vortexia start` running?", err=True)
        sys.exit(1)

    topic = vx.inbox_topic(name)
    # The mailbox consumer: fixed client id + persistent session. The broker
    # restores the inbox subscription on reconnect (and creates it on the
    # first publish to the inbox), so subscribe only when it reports no
    # session present — re-subscribing would replay a retained message some
    # pre-mailbox sender left on the topic.
    client = mqtt.Client(client_id=vx.mailbox_client_id(name), clean_session=False, protocol=mqtt.MQTTv311)

    # Must match widget.js's MIC_SELFTEST_PING exactly — no shared module
    # between the JS renderer and this CLI, so this is a deliberate literal
    # duplication (same as the las-agent skill's own copy of this string).
    MIC_SELFTEST_PING = '[las-mic-selftest] reply with just "OK" to confirm this session is listening.'

    # Monotonic: a sleeping Mac jumps the wall clock, and this must measure
    # how long a connection actually lived, not what time it is.
    connected_at = [time.monotonic()]
    short_lived = [0]
    FIGHT_DROPS, FIGHT_LIFETIME_S = 3, 15.0

    def on_connect(c, userdata, flags, rc, *_args):
        connected_at[0] = time.monotonic()
        if not vx._session_present(flags):
            c.subscribe(topic, qos=1)

    def on_disconnect(c, userdata, rc, *_args):
        # rc != 0 is an unexpected drop. A drop after a connection that
        # lived at least a keep-alive period is the ordinary kind (keep-alive
        # timeout after the Mac slept or the broker stalled, broker restart):
        # paho's loop_forever reconnects, the broker restores the session,
        # on_connect sees "session present" and re-subscribes nothing. A
        # takeover (MQTT-3.1.4-2) looks different: the rival reconnects the
        # moment we kick it and kicks us back, so each of our connections
        # dies within seconds. Three of those in a row — with no long-lived
        # connection in between — and we exit rather than fight forever.
        if rc == 0:
            return
        # Kicked? If a bridge session now exists for this agent, that is who
        # kicked us and who should hold the mailbox: yield, don't fight.
        # Yielding means blocking right here, inside paho's own loop: a
        # `disconnect()` from this callback does NOT stop loop_forever's
        # reconnect (verified live 2026-09-28 — it reconnected silently and
        # kicked the bridge back, forever). Blocking the callback keeps the
        # connection dead, the process alive and quiet, and the old
        # session's Monitor untouched until it expires on its own.
        sessions = _bridge_sessions(name)
        if sessions:
            _stand_by_forever(name, sessions)
        lived = time.monotonic() - connected_at[0]
        short_lived[0] = short_lived[0] + 1 if lived < FIGHT_LIFETIME_S else 0
        if short_lived[0] >= FIGHT_DROPS:
            click.echo(f"{name}: mailbox session lost {FIGHT_DROPS} times in a row within seconds of connecting (rc={rc}) — another listener keeps taking it over, giving up", err=True)
            os._exit(2)
        click.echo(f"{name}: connection dropped after {lived:.0f}s (rc={rc}) — reconnecting, mailbox session kept by the broker", err=True)

    def on_message(c, userdata, msg):
        try:
            envelope = json.loads(msg.payload.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return
        click.echo(json.dumps(envelope))
        sys.stdout.flush()
        # Consumed by the QoS 1 ack paho sends when this handler returns —
        # no retained-flag clearing, the mailbox is a queue now.
        if envelope.get("text") == MIC_SELFTEST_PING:
            # Silent, direct MQTT pong — deliberately NOT /queue/speak. This
            # confirms only that the plumbing (mic -> vortexia -> a live
            # `listen` process) works; not retained, since a stale "yes I was
            # here" from minutes ago would be a false confirmation of "right
            # now". See widget.js's onVortexiaMessage for the matching kind
            # check (no TTS, no chat bubble).
            pong = {
                "from": name,
                "to": name,
                "source": "system",
                "kind": "mic-selftest-pong",
                "text": "OK",
                "ts": int(time.time() * 1000),
            }
            c.publish(topic, payload=json.dumps(pong), qos=1, retain=False)

    client.on_connect = on_connect
    client.on_disconnect = on_disconnect
    client.on_message = on_message
    try:
        client.connect("localhost", mqtt_port, keepalive=30)
    except OSError as exc:
        # A known port with nobody on it (broker died, stale port file) must
        # still exit cleanly — this runs under Claude Code's Monitor tool,
        # where a traceback or a hang would stall session start.
        click.echo(f"vortexia unreachable on :{mqtt_port} ({exc}) — is `vortexia start` running?", err=True)
        sys.exit(1)
    client.loop_forever()


@agent.command("sessions")
@click.argument("name", required=False, shell_complete=complete_agent_names)
@click.option("--use", "use_sid", default=None, help="Make this session (id or runtime) the default — the one a plain `send --to` reaches.")
@click.option("--all", "society", is_flag=True, help="Every agent's sessions with their titles — the society map, one call.")
@click.option("--refresh", is_flag=True, help="Ask the agent's intelligent sessions to title themselves, wait, then show.")
@click.option("--wait", "wait_s", default=20, show_default=True, help="With --refresh: seconds to wait for the titles.")
def sessions(name, use_sid, society, refresh, wait_s):
    """Connected runtime sessions of an agent (a Claude, a Codex, a shell...), most recently used first.

    The default (marked *) is the last one used: a plain `las agent send --to NAME`
    reaches it, and its bridge holds the agent's mailbox. `--session` / `--all-sessions`
    on `send` pick one or all. See docs/adr/0004 phase 2.

    \b
      las agent sessions --all              # every agent: which terminals, working on what
      las agent sessions Garantido --refresh   # ask its sessions for fresh titles first
    """
    if society:
        agents_map = api.get("/sessions").get("agents", {})
        if not agents_map:
            click.echo("No agent has a connected session.")
        for agent_name, info in agents_map.items():
            target = info.get("target", TARGET_DEFAULT)
            click.echo(f"{agent_name}" + ("" if target == TARGET_DEFAULT else f"  (plain sends go to {target})"))
            for s in info.get("sessions", []):
                click.echo("  " + _session_line(s))
        return
    name = resolve_agent_name(name)
    if refresh:
        before = {s["sid"]: s.get("title", "") for s in api.get(f"/agents/{quote(name, safe='')}/sessions").get("sessions", [])}
        asked = api.post(f"/agents/{quote(name, safe='')}/sessions/titles/request", {}).get("asked", [])
        click.echo(f"{name}: asked {len(asked)} session(s) for a title, waiting up to {wait_s}s…")
        deadline = time.time() + wait_s
        while asked and time.time() < deadline:
            time.sleep(2)
            now = {s["sid"]: s.get("title", "") for s in api.get(f"/agents/{quote(name, safe='')}/sessions").get("sessions", [])}
            if all(now.get(sid) and now.get(sid) != before.get(sid) or sid not in now for sid in asked):
                break
    view = api.get(f"/agents/{quote(name, safe='')}/sessions")
    if use_sid:
        target = next((s for s in view.get("sessions", []) if s["sid"] == use_sid), None) \
            or next((s for s in view.get("sessions", []) if s.get("runtime") == use_sid), None)
        if not target:
            click.echo(f"{name}: no connected session {use_sid!r}")
            raise SystemExit(1)
        view = api.post(f"/agents/{quote(name, safe='')}/sessions/{quote(target['sid'], safe='')}/touch", {})
    _print_sessions(name, view)


def _print_sessions(name: str, view: dict) -> None:
    rows = view.get("sessions", [])
    if not rows:
        click.echo(f"{name}: no connected sessions — open one with `las claude` (`--account NAME` for a second login), `las codex`, `las shell` or `las <command…>` in its folder.")
        return
    for s in rows:
        mark = "*" if s.get("default") else " "
        last = s.get("lastActiveAt", 0)
        used = f"used {int((time.time() * 1000 - last) / 1000)}s ago" if last else "never used"
        if s.get("detached"):
            used += " · detached"
        brain = "" if s.get("intelligent", True) else "  [not intelligent: commands only]"
        title = f"  \"{s['title']}\"" if s.get("title") else ""
        click.echo(f"{mark} {s['sid']:<28} {s.get('runtime', '?'):<11} pid {s.get('pid', '?'):<7} {used}  {s.get('cwd', '')}{title}{brain}")


def _parent_pid(pid: int) -> int | None:
    return terminal.parent_and_comm(pid)[0]


def own_session(sessions: list, ancestors: set, runtime: str | None = None, cwd: str | None = None) -> dict | None:
    """The session this command runs inside.

    By process ancestry first: a session's bridge is either an ancestor
    itself (`las shell` runs commands as its children) or the sibling of
    one — Claude Code starts the channel bridge as its own child, `las codex`
    starts the bridge next to Codex — so the bridge's parent is an ancestor
    of anything the model runs. The nearest match wins.

    Then by runtime + working directory: Codex runs commands through its
    app-server daemon (cli/terminal.py), where no `las` process is an
    ancestor at all. The daemon keeps the TUI's cwd, so the one session of
    this runtime registered for this directory is it; failing that, the one
    session of this runtime. Two candidates stay ambiguous: ask for --session.
    """
    for s in sessions:
        if s.get("pid") in ancestors:
            return s
    matches = [s for s in sessions if _parent_pid(s.get("pid") or 0) in ancestors]
    if len(matches) == 1:
        return matches[0]
    if not runtime:
        return None
    same_runtime = [s for s in sessions if s.get("runtime") == runtime]
    here = [s for s in same_runtime if cwd and os.path.realpath(s.get("cwd") or "") == os.path.realpath(cwd)]
    for candidates in (here, same_runtime):
        if len(candidates) == 1:
            return candidates[0]
    return None


def find_own_session(sessions: list) -> dict | None:
    """own_session() for the process running this command."""
    tree = terminal.ancestors()
    return own_session(sessions, {pid for pid, _ in tree}, terminal.runtime_hint([comm for _, comm in tree]), os.getcwd())


def _show_terminal_title(name: str, session: dict, title: str) -> str:
    """Put the title on the session's terminal window too (its bridge holds the
    same controlling tty as the TUI: Claude's child, or `las codex`'s). Returns
    the line to print about it."""
    text = terminal.session_title_text(name, title, session.get("runtime"))
    tty = terminal.tty_of_pid(session.get("pid"))
    if terminal.set_terminal_title(text, tty=tty):
        return f"terminal {tty}: \"{text}\""
    return "terminal: no tty for this session — title shown in the widget only"


@agent.command("title")
@click.argument("title", required=False)
@click.option("--name", "name", default=None, shell_complete=complete_agent_names, help="Which agent (default: the one in the current directory).")
@click.option("--session", "sid", default=None, help="Which session (default: the one this command runs inside).")
def title(title, name, sid):
    """Name what this session is working on — shown next to its runtime in the widget's children list.

    \b
      las agent title "Widget session titles"     # this session (found by process ancestry)
      las agent title --session codex-123-ab "…"   # a given session id
      las agent title                              # show the sessions and their titles

    Keep it around 34 characters (rung 0 of the scope ladder, one level down:
    a soft target, never truncated). The widget's refresh button asks every
    intelligent session to run this; a session may also set it on its own at
    start or whenever its work changes. A shell cannot describe itself.

    The same title goes on the session's terminal window ("Agent · runtime — title"),
    so the terminal is a signpost like the widget. Claude Code would overwrite
    it with its own summaries; `las claude` turns that off (LAS_TERMINAL_TITLE=0
    keeps Claude's).
    """
    name = resolve_agent_name(name)
    view = api.get(f"/agents/{quote(name, safe='')}/sessions")
    if title is None:
        _print_sessions(name, view)
        return
    sessions = view.get("sessions", [])
    mine = next((s for s in sessions if s["sid"] == sid), None) if sid else find_own_session(sessions)
    if not mine:
        if sid:
            click.echo(f"{name}: no connected session {sid!r} (see `las agent sessions`).", err=True)
        else:
            click.echo(f"{name}: can't tell which session this is — pass --session (see `las agent sessions`).", err=True)
        raise SystemExit(1)
    view = api.put(f"/agents/{quote(name, safe='')}/sessions/{quote(mine['sid'], safe='')}/title", {"title": title})
    if len(title) > TITLE_SOFT_CAP:
        click.echo(f"note: {len(title)} chars — aim for about {TITLE_SOFT_CAP}.", err=True)
    _print_sessions(name, view)
    click.echo(_show_terminal_title(name, mine, title))


@agent.command("security")
@click.argument("mode", required=False, type=click.Choice(["dangerous", "safe"]))
@click.option("--agent", "name", default=None, shell_complete=complete_agent_names, help="Whose (default: the agent in the cwd).")
def security(mode, name):
    """Show or set the agent's security mode — does a destructive action ask first?

    \b
      las agent security             # show it
      las agent security dangerous   # default, made for voice: only a deletion asks
      las agent security safe        # every destructive action asks in a popup

    Destructive: closing a terminal, stopping a command, unlinking a friend,
    taking something off the map, and any write a specialist (pulpo gh) does.
    Stored as `security_mode` in the agent's .las-agent.json; the widget's
    settings change the same key.
    """
    name = resolve_agent_name(name)
    path = f"/agents/{quote(name, safe='')}/config"
    view = api.patch(path, {"security_mode": mode}) if mode else api.get(path)
    current = view.get("security_mode", "dangerous")
    hint = "made for voice — only a deletion asks" if current == "dangerous" else "every destructive action asks in a popup"
    click.echo(f"{name}: {current} ({hint})")


@agent.command("main-screen")
@click.argument("state", required=False, type=click.Choice(["show", "hide"]))
@click.option("--agent", "name", default=None, shell_complete=complete_agent_names, help="Whose (default: the agent in the cwd).")
def main_screen(state, name):
    """Show or set whether the agent is on the main screen of the phone app.

    \b
      las agent main-screen --agent Wavi        # show it
      las agent main-screen hide --agent Wavi   # only inside its context: as a friend of the agents that link it
      las agent main-screen show --agent Wavi   # back on the main screen (the default)

    Stored as `main_screen` in the agent's .las-agent.json (absent = shown).
    """
    name = resolve_agent_name(name)
    path = f"/agents/{quote(name, safe='')}/config"
    view = api.patch(path, {"main_screen": state == "show"}) if state else api.get(path)
    shown = view.get("main_screen") is not False
    click.echo(f"{name}: {'on the main screen' if shown else 'not on the main screen — only as a friend, inside its context'}")


@agent.command("target")
@click.argument("target", required=False)
@click.option("--name", "name", default=None, shell_complete=complete_agent_names, help="Which agent (default: the one in the current directory).")
@click.option("--cc/--no-cc", "cc_default", default=None, help="Also hand the last-used session a for-the-record copy whenever a message goes to another session.")
def target(target, name, cc_default):
    """Where messages to this agent land among its connected sessions (its children) — show, or set.

    \b
      las agent target              # current choice + connected sessions
      las agent target shell        # a runtime: the shell gets what the mic says
      las agent target all          # every connected session
      las agent target default      # back to the last-used session
      las agent target shell --cc   # ...and the last-used session keeps a record

    The choice is the agent's own, written to its .las-agent.json (`sessions.target`),
    and applies to the widget mic and to any `las agent send --to NAME` that does not
    pick a session itself. The widget's children button offers the same list.
    """
    name = resolve_agent_name(name)
    if target or cc_default is not None:
        patch = {"sessions": {**({"target": target} if target else {}), **({"cc_default": cc_default} if cc_default is not None else {})}}
        api.patch(f"/agents/{quote(name, safe='')}/config", patch)
    view = api.get(f"/agents/{quote(name, safe='')}/sessions")
    chosen = view.get("target", TARGET_DEFAULT)
    label = {TARGET_DEFAULT: "the last-used session", TARGET_ALL: "every connected session"}.get(chosen, f"session {chosen!r}")
    connected = chosen in (TARGET_DEFAULT, TARGET_ALL) or any(chosen in (s.get("sid"), s.get("runtime")) for s in view.get("sessions", []))
    note = "" if connected else " (not connected — falls back to the last-used session)"
    click.echo(f"{name}: messages go to {label}{note}" + (", cc to the last-used session" if view.get("cc_default") else ""))
    _print_sessions(name, view)


@agent.command("rename")
@click.argument("old_name", required=False, shell_complete=complete_agent_names)
@click.argument("new_name")
@click.option("--pronunciation", default=None, help="Override pronunciation (defaults to new name).")
def rename(old_name, new_name, pronunciation):
    """Rename an agent in the backend registry and update its agent config."""
    cwd_agent_file = agent_config_path(Path.cwd())

    old_name = resolve_agent_name(old_name)

    result = api.patch(f"/agents/{old_name}", {
        "new_name": new_name,
        **({"pronunciation": pronunciation} if pronunciation else {}),
    })
    click.echo(f"Renamed '{old_name}' → '{new_name}' in backend registry.")

    # Tell a running widget-electron app so an already-open window for
    # old_name follows the rename instead of going stale — see
    # widget-electron/main.js's handleProtocolUrl for the 'rename' action.
    # No-op (fire-and-forget, same as the other `open localagentsociety://`
    # calls in this file) if no window is open for old_name or the app isn't
    # running at all.
    open_url(f"localagentsociety://{quote(old_name, safe='')}?action=rename&to={quote(new_name, safe='')}")

    if cwd_agent_file:
        try:
            d = json.loads(cwd_agent_file.read_text())
            if d.get("name") == old_name:
                d["name"] = new_name
                d.pop("frontend_url", None)
                d.pop("backend_url", None)
                if pronunciation:
                    d["pronunciation"] = pronunciation
                elif d.get("pronunciation") == old_name:
                    d["pronunciation"] = new_name
                # Opportunistically migrate the filename to the current
                # convention while we're already rewriting the file.
                new_path = cwd_agent_file.with_name(AGENT_CONFIG_FILENAME)
                new_path.write_text(json.dumps(d, indent=2, ensure_ascii=False))
                if new_path != cwd_agent_file:
                    cwd_agent_file.unlink()
                click.echo(f"Updated {AGENT_CONFIG_FILENAME} (name, pronunciation).")
        except Exception as exc:
            click.echo(f"Warning: could not update agent config — {exc}")


@agent.command("clean")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def clean(name):
    """Send a '/clear' message to the agent's vortexia inbox.

    NOTE: this no longer types /clear into a live terminal (that required
    AppleScript/TTY injection, now removed). It only actually clears
    anything if something is polling the agent's inbox and interprets a
    literal '/clear' message as a command — today that's just the
    /las-agent skill surfacing it as a regular message.
    """
    name = resolve_agent_name(name)
    result = api.post(f"/agents/{name}/inject", {"message": "/clear", "source": "raw"})
    injected = result.get("injected", False)
    status = "sent via vortexia" if injected else "vortexia unreachable — not delivered"
    click.echo(f"{name}: {status}")


@agent.command("mute")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def mute(name):
    """Mute an agent's TTS voice."""
    name = resolve_agent_name(name)
    api.post(f"/agents/{name}/mute", {})
    click.echo(f"{name}: muted.")


@agent.command("unmute")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def unmute(name):
    """Unmute an agent's TTS voice."""
    name = resolve_agent_name(name)
    api.delete(f"/agents/{name}/mute")
    click.echo(f"{name}: unmuted.")


@agent.command("deactivate")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def deactivate(name):
    """Mark an agent inactive and close its widget (does not touch its Claude Code session)."""
    name = resolve_agent_name(name)
    api.post(f"/agents/{name}/inactive", {})
    open_url(f"localagentsociety://{quote(name, safe='')}?action=close")
    click.echo(f"{name}: inactive.")


@agent.command("activate")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def activate(name):
    """Mark an agent active again (see `las agents --inactive` to find one)."""
    name = resolve_agent_name(name)
    api.delete(f"/agents/{name}/inactive")
    click.echo(f"{name}: active.")


@agent.command("archive")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def archive_agent_cmd(name):
    """Archive a whole agent: off the society tree and the phone's panel, its widget closed. Nothing is deleted."""
    name = resolve_agent_name(name)
    api.post(f"/agents/{name}/archived", {})
    open_url(f"localagentsociety://{quote(name, safe='')}?action=close")
    click.echo(f"{name}: archived (`las agent unarchive {name}` brings it back).")


@agent.command("unarchive")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def unarchive_agent_cmd(name):
    """Bring an archived agent back to the society tree (`las widget NAME` opens its widget)."""
    name = resolve_agent_name(name)
    api.delete(f"/agents/{name}/archived")
    click.echo(f"{name}: back in the society.")


@agent.command("wake-enable")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def wake_enable(name):
    """Allow `las agent focus`/vortexia to wake this agent when inactive (opens a new
    iTerm2 window running `las claude` in its directory)."""
    name = resolve_agent_name(name)
    api.post(f"/agents/{name}/wake-enabled", {})
    click.echo(f"{name}: wake-up via vortexia enabled.")


@agent.command("wake-disable")
@click.argument("name", required=False, shell_complete=complete_agent_names)
def wake_disable(name):
    """Disallow waking this agent up automatically while inactive."""
    name = resolve_agent_name(name)
    api.delete(f"/agents/{name}/wake-enabled")
    click.echo(f"{name}: wake-up via vortexia disabled.")


def _widget_log_path() -> Path:
    return Path(__file__).resolve().parents[2] / "session" / "widget.log"


def _mic_is_recording() -> bool:
    """Same heuristic as restart-widget.sh: the last [mic] line of
    session/widget.log is a "recording started" with no stop after it."""
    try:
        lines = [l for l in _widget_log_path().read_text(errors="replace").splitlines() if "[mic]" in l]
    except OSError:
        return False
    return bool(lines) and "recording started" in lines[-1]


def _reload_widgets(name: str | None, force: bool) -> None:
    """Ask the running app to re-run the face of one widget (or all) from the
    checkout's widget-electron/renderer + preload.js — a CSS/HTML/renderer fix
    is live without `npm run build` or restart-widget.sh. (main.js changes
    still need both: that is the running process.) Never cuts a dictation:
    waits for the mic to go idle first, unless --force."""
    if _mic_is_recording() and not force:
        click.echo("mic is mid-recording — waiting for the dictation to end (--force reloads anyway)")
        while _mic_is_recording():
            time.sleep(2)
    target = quote(name, safe="") if name else ""
    open_url(f"localagentsociety://{target}?action=reload")
    click.echo(f"Widget reload requested for {name}." if name else "Reload requested for every open widget.")


@click.command("widget")
@click.argument("name", required=False, shell_complete=complete_agent_names)
@click.option("--reload", "reload_", is_flag=True,
              help="Re-run this widget's face from the checkout (renderer/CSS/preload edits) without restarting the app.")
@click.option("--force", is_flag=True, help="With --reload: don't wait for an in-flight dictation.")
def widget(name, reload_, force):
    """Reopen the agent widget on the current Space (or, with --reload, reload its face in place)."""
    name = resolve_agent_name(name)
    if reload_:
        _reload_widgets(name, force)
        return
    open_url(f"localagentsociety://{quote(name, safe='')}?action=reopen")
    # `open` on the URL scheme only asks macOS to route the request to the
    # handler app — it returns success even if that app then fails to launch
    # (e.g. a corrupted dist/ build). Poll for the actual process instead of
    # reporting success unconditionally, so a dead app is visible here rather
    # than only discovered later as "the widget isn't showing up".
    deadline = time.time() + 5
    while time.time() < deadline:
        result = subprocess.run(
            ["pgrep", "-f", "Local Agent Society.app/Contents/MacOS/Local Agent Society"],
            capture_output=True,
        )
        if result.returncode == 0:
            click.echo(f"Widget reopened for {name}.")
            return
        time.sleep(0.25)
    click.echo(
        f"Widget reopen requested for {name}, but no running process was found after 5s — "
        "the app may have failed to launch (check dist/ build)."
    )


@click.command("widgets")
@click.option("--reload", "reload_", is_flag=True,
              help="Re-run every open widget's face from the checkout (renderer/CSS/preload edits) without restarting the app.")
@click.option("--force", is_flag=True, help="With --reload: don't wait for an in-flight dictation.")
def widgets_all(reload_, force):
    """Reopen all ACTIVE agent widgets on the current Space (inactive ones stay put away —
    use `las widget NAME` or `las agent activate NAME` for a specific one). With --reload,
    reload every open widget's face in place instead."""
    if reload_:
        _reload_widgets(None, force)
        return
    data = api.get("/agents")
    if not data:
        click.echo("No agents registered.")
        return
    for name, info in data.items():
        if info.get("inactive"):
            continue
        open_url(f"localagentsociety://{quote(name, safe='')}?action=reopen")
        click.echo(f"  ↺ {name}")


@click.command("link")
@click.option("--agent", "agent_name", default=None,
              help="Agent name to link. Defaults to agent in current directory.")
@click.option("--tty", "tty_override", default=None,
              help="TTY device to link (e.g. /dev/ttys004). Auto-detected if omitted.")
def link(agent_name, tty_override):
    """Link a terminal session to a widget (drag the scope button or run manually)."""
    agent_name = resolve_agent_name(agent_name, err=True)

    tty = tty_override
    if not tty:
        # Try stdin/stdout/stderr first (works in regular shells)
        for fd in (0, 1, 2):
            try:
                tty = os.ttyname(fd)
                break
            except OSError:
                pass
    if not tty:
        # Walk up the process tree until we find a process with a real TTY.
        # This works for Claude Code terminals where stdin is redirected but
        # an ancestor process (Claude Code itself) owns the controlling terminal.
        pid = os.getpid()
        for _ in range(10):
            try:
                out = subprocess.run(
                    ["ps", "-p", str(pid), "-o", "tty=,ppid="],
                    capture_output=True, text=True, timeout=2,
                ).stdout.split()
                t = out[0] if out else "??"
                if t and t != "??":
                    tty = f"/dev/{t}" if not t.startswith("/") else t
                    break
                pid = int(out[1]) if len(out) > 1 else 0
                if pid <= 1:
                    break
            except Exception:
                break
    if not tty:
        click.echo("Error: could not determine TTY.", err=True)
        raise SystemExit(1)

    try:
        result = api.post(f"/agents/{agent_name}/pin-tty", {"tty": tty})
        if result.get("ok"):
            click.echo(f"✓ Terminal {tty} linked to {agent_name}")
        else:
            click.echo(f"Backend error: {result}", err=True)
    except Exception as e:
        click.echo(f"Error contacting backend: {e}", err=True)
        raise SystemExit(1)
