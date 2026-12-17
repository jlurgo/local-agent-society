"""`las machines` — trusted computers, and which agent of this one talks with which agent of theirs (docs/adr/0011).

    las machines                                  # every trusted computer and its rules
    las machines invite [--all | --rule A:B …]    # a single-use code to send by chat (copied)
    las machines join <code>                      # join the computer that sent it
    las machines allow <machine> <local> <remote> # a rule (* = anyone)
    las machines deny <machine> <local> <remote>
    las machines open <machine> | close <machine> # everyone with everyone / no one
    las machines defaults [--rule A:B …]          # the rules a new computer starts with
    las machines remove <machine>                 # unpair (either side can)
"""
from __future__ import annotations

import time

import click

from cli import api
from cli.commands.pair import copy_to_clipboard

ANY = "*"


def _who(name: str) -> str:
    return "anyone" if name == ANY else name


def _summary(rules: list[dict]) -> str:
    if rules == [{"local": ANY, "remote": ANY}]:
        return "everyone with everyone"
    if not rules:
        return "no one (linked, silent)"
    return "; ".join(f"{_who(r['local'])} ↔ {_who(r['remote'])}" for r in rules)


def _rules_from(pairs: tuple[str, ...]) -> list[dict]:
    out = []
    for p in pairs:
        local, sep, remote = p.partition(":")
        if not sep or not local.strip() or not remote.strip():
            raise click.BadParameter(f"{p!r}: write LOCAL:REMOTE, e.g. Monkey:* or dev-LAS:System")
        out.append({"local": local.strip(), "remote": remote.strip()})
    return out


def _machine(name: str) -> dict:
    for m in api.get("/machines")["machines"]:
        if m["name"].casefold() == name.casefold():
            return m
    raise click.ClickException(f"{name} is not a trusted computer here (las machines)")


def _save(name: str, rules: list[dict]) -> None:
    res = api.put(f"/machines/{name}/rules", {"rules": rules})
    click.echo(f"{res['name']}: {_summary(res['rules'])}")


@click.group("machines", invoke_without_command=True)
@click.pass_context
def machines(ctx):
    """Trusted computers: connect one with a code, and choose which agent talks with which."""
    if ctx.invoked_subcommand:
        return
    data = api.get("/machines")
    me = data["me"]
    click.echo(f"This computer: {me['name']}" + (f"  (fingerprint {me['fingerprint']})" if me.get("fingerprint") else ""))
    if not data["machines"]:
        click.echo("No trusted computers yet. Invite one: las machines invite")
    for m in data["machines"]:
        click.echo(f"\n  {m['name']}" + (f"  — {m['label']}" if m.get("label") and m["label"] != m["name"] else ""))
        click.echo(f"    talks: {_summary(m['rules'])}")
        if m.get("agents"):
            click.echo(f"    its agents: {', '.join(m['agents'])}")
    for inv in data.get("invites", []):
        click.echo(f"\n  (invitation waiting, starts with: {_summary(inv['rules'])})")
    click.echo(f"\nNew computers start with: {_summary(data['defaults'])}")


@machines.command("invite")
@click.option("--all", "everyone", is_flag=True, help="Everyone with everyone.")
@click.option("--rule", "pairs", multiple=True, metavar="LOCAL:REMOTE", help="A rule it starts with (repeatable; * = anyone).")
def invite(everyone, pairs):
    """A single-use code (24 h) to send by WhatsApp, mail or Slack; the other computer joins with it."""
    rules = [{"local": ANY, "remote": ANY}] if everyone else _rules_from(pairs) if pairs else None
    res = api.post("/machines/invite", {"rules": rules}, timeout=15)
    copied = copy_to_clipboard(res["code"])
    click.echo("Invitation" + (" (copied — paste it in the chat):" if copied else ":"))
    click.echo(f"\n  {res['code']}\n")
    click.echo("On the other computer: LAS page → settings → Trusted computers → Join, or:")
    click.echo("  las machines join '<the code>'")
    left = max(0, int((res.get("expiresAt") or 0) / 1000 - time.time()))
    valid = f"{left // 3600} h" if left >= 3600 else f"{left // 60} min"
    click.echo(f"Single use, valid {valid}. It starts with: {_summary(res['rules'])}")


@machines.command("join")
@click.argument("code")
@click.option("--all", "everyone", is_flag=True, help="This side: everyone with everyone.")
@click.option("--rule", "pairs", multiple=True, metavar="LOCAL:REMOTE")
def join(code, everyone, pairs):
    """Join the computer that sent you this code."""
    peek = api.post("/machines/peek", {"code": code})
    click.echo(f"Joining {peek['name']} (fingerprint {peek['fingerprint']}) …")
    rules = [{"local": ANY, "remote": ANY}] if everyone else _rules_from(pairs) if pairs else None
    res = api.post("/machines/join", {"code": code, "rules": rules}, timeout=60)
    if res.get("state") == "waiting":
        click.echo(f"{res['name']} is off right now: this computer keeps trying and joins when it is back (las machines shows it).")
    else:
        click.echo(f"Joined {res['name']}. Its agents answer as Name@{res['name']}.")
    click.echo(f"Here, they talk: {_summary(res['rules'])}  (change it: las machines allow|deny|open|close)")


@machines.command("allow")
@click.argument("machine")
@click.argument("local")
@click.argument("remote")
def allow(machine, local, remote):
    """Let LOCAL (an agent here, or *) talk with REMOTE (an agent there, or *)."""
    m = _machine(machine)
    if m["rules"] == [{"local": ANY, "remote": ANY}]:
        click.echo(f"{m['name']} is already everyone with everyone. To keep only some pairs: las machines close {m['name']}, then allow each.")
        return
    _save(m["name"], m["rules"] + [{"local": local, "remote": remote}])


@machines.command("deny")
@click.argument("machine")
@click.argument("local")
@click.argument("remote")
def deny(machine, local, remote):
    """Remove a rule."""
    m = _machine(machine)
    rule = {"local": local, "remote": remote}
    if rule not in m["rules"]:
        raise click.ClickException(f"{machine} has no rule {_who(local)} ↔ {_who(remote)} ({_summary(m['rules'])})")
    _save(m["name"], [r for r in m["rules"] if r != rule])


@machines.command("open")
@click.argument("machine")
def open_(machine):
    """Everyone with everyone."""
    _save(_machine(machine)["name"], [{"local": ANY, "remote": ANY}])


@machines.command("close")
@click.argument("machine")
def close(machine):
    """No one: still linked, but no agent talks with that computer."""
    _save(_machine(machine)["name"], [])


@machines.command("defaults")
@click.option("--rule", "pairs", multiple=True, metavar="LOCAL:REMOTE")
@click.option("--all", "everyone", is_flag=True)
def defaults(pairs, everyone):
    """Show, or set, the rules a newly connected computer starts with."""
    if pairs or everyone:
        rules = [{"local": ANY, "remote": ANY}] if everyone else _rules_from(pairs)
        click.echo(_summary(api.put("/machines/defaults", {"rules": rules})["defaults"]))
    else:
        click.echo(_summary(api.get("/machines")["defaults"]))


@machines.command("remove")
@click.argument("machine")
@click.confirmation_option(prompt="Unpair that computer? Its agents stop reaching this one.")
def remove(machine):
    """Unpair a computer (either side can)."""
    res = api.delete(f"/machines/{_machine(machine)['name']}")
    click.echo(f"{res['name']}: no longer a trusted computer.")
