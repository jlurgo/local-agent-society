"""`las audio` — the dictation recordings kept on disk (cli/audio_store.py)."""
from __future__ import annotations

import click

from cli import audio_store as store


def _gb(n: int) -> str:
    return f"{n / 1024 ** 3:.2f} GB" if n >= 1024 ** 3 else f"{n / 1024 ** 2:.1f} MB"


@click.group("audio", invoke_without_command=True)
@click.pass_context
def audio(ctx):
    """Dictation audio: every mic recording is kept, at the quality chosen here.

    \b
      las audio                          where, how many, how much, the policy
      las audio set --keep-raw 10 --older lossless --budget-gb 20 --quality max
      las audio compress                 apply the policy now (older → compressed)
      las audio prune --older-than 90    delete recordings older than N days (asks first)
    """
    if ctx.invoked_subcommand:
        return
    use, s = store.usage(), store.load_settings()
    click.echo(f"Folder:   {store.AUDIO_DIR}")
    click.echo(f"Kept:     {use['count']} recording(s), {_gb(use['bytes'])} of {s['budget_gb']:g} GB "
               f"({use['raw_count']} untouched WAV, {_gb(use['raw_bytes'])})")
    click.echo(f"Policy:   quality={s['quality']}  keep_raw={s['keep_raw']}  older={s['older']}  budget_gb={s['budget_gb']:g}")
    if use["newest"]:
        click.echo(f"Newest:   {use['newest']}")


@audio.command("set")
@click.option("--quality", type=click.Choice(store.CHOICES["quality"]), help="max = raw WAV of every dictation; voice = keep no audio.")
@click.option("--keep-raw", type=int, help="How many of the newest recordings stay exactly as recorded.")
@click.option("--older", type=click.Choice(store.CHOICES["older"]), help="What older ones become: lossless (Apple Lossless), compact (AAC 256k), keep (WAV).")
@click.option("--budget-gb", type=float, help="Warn above this many GB (nothing is deleted on its own).")
def set_cmd(quality, keep_raw, older, budget_gb):
    """Change the policy."""
    patch = {k: v for k, v in {"quality": quality, "keep_raw": keep_raw, "older": older, "budget_gb": budget_gb}.items() if v is not None}
    s = store.save_settings(patch)
    click.echo(f"Policy:   quality={s['quality']}  keep_raw={s['keep_raw']}  older={s['older']}  budget_gb={s['budget_gb']:g}")


@audio.command("compress")
def compress_cmd():
    """Apply the policy now: recordings past the newest keep_raw are compressed."""
    r = store.maintain()
    click.echo(f"Compressed {len(r['compressed'])}; now {r['count']} recording(s), {_gb(r['bytes'])}.")
    if r["settings"]["older"] == "keep":
        click.echo("(older=keep: nothing is compressed — `las audio set --older lossless` to change it)")


@audio.command("prune")
@click.option("--older-than", "days", type=int, required=True, help="Delete recordings older than this many days.")
@click.option("--yes", is_flag=True, help="Don't ask.")
def prune_cmd(days, yes):
    """Delete recordings older than N days — the only command that deletes audio."""
    import time
    limit = time.time() - days * 86400
    old = [p for p in store.recordings() if p.stat().st_mtime < limit]
    if not old:
        click.echo(f"Nothing older than {days} days.")
        return
    size = sum(p.stat().st_size for p in old)
    if not yes:
        click.confirm(f"Delete {len(old)} recording(s), {_gb(size)}, older than {days} days?", abort=True)
    for p in old:
        p.unlink()
    click.echo(f"Deleted {len(old)} recording(s), {_gb(size)}.")
