# Local Agent Society - shell integration (PowerShell 5.1 and 7). Dot-sourced from $PROFILE by
# `las shell-init --install`; safe to load more than once.
#
# Terminal tint, the same as shell/las-shell-init.zsh: at every prompt, when the folder changed, find the nearest
# .las-agent.json upward, take that agent's color (its "color", which the app mirrors there), and set the terminal
# background to it, mixed LAS_BG_MIX% over LAS_BG_BASE so text stays readable. Outside any agent folder the
# terminal's own background comes back. The terminal then works as the same signpost as the agent's page.
#
#   $env:LAS_TINT = '0'          turn it off
#   $env:LAS_TINT_FORCE = '1'    try it in a terminal not detected below
#   $env:LAS_BG_MIX = '15'       percent of the agent color (0-100)
#   $env:LAS_BG_BASE = '101010'  dark base it is mixed over
#
# Mechanism: OSC 11 sets the background, OSC 111 resets it. Windows Terminal ($env:WT_SESSION) and WezTerm
# implement both; the old console host (conhost) ignores them, so nothing is sent there.

$script:LasBgRoot = '-'

function global:Update-LasTint {
    if ($env:LAS_TINT -eq '0') { return }
    if (-not ($env:LAS_TINT_FORCE -or $env:WT_SESSION -or $env:TERM_PROGRAM -eq 'WezTerm')) { return }
    $here = (Get-Location).ProviderPath
    if (-not $here) { return }
    $d = $here
    while ($d -and -not (Test-Path -LiteralPath (Join-Path $d '.las-agent.json'))) {
        $parent = Split-Path -Parent $d
        if ($parent -eq $d) { $d = $null } else { $d = $parent }
    }
    if (-not $d) { $d = '' }
    if ($d -eq $script:LasBgRoot) { return }
    $script:LasBgRoot = $d
    $esc = [char]27; $bel = [char]7
    $c = ''
    if ($d) {
        try { $c = [string](Get-Content -LiteralPath (Join-Path $d '.las-agent.json') -Raw -Encoding UTF8 | ConvertFrom-Json).color } catch { $c = '' }
    }
    $c = $c.TrimStart('#')
    if ($c -notmatch '^[0-9a-fA-F]{6}$') { [Console]::Write("$esc]111$bel"); return }
    $mix = 15; if ($env:LAS_BG_MIX -match '^\d+$') { $mix = [int]$env:LAS_BG_MIX }
    $base = '101010'; if ($env:LAS_BG_BASE -match '^[0-9a-fA-F]{6}$') { $base = $env:LAS_BG_BASE }
    $out = ''
    foreach ($i in 0, 2, 4) {
        $a = [Convert]::ToInt32($c.Substring($i, 2), 16); $b = [Convert]::ToInt32($base.Substring($i, 2), 16)
        $out += '{0:x2}' -f [int]($b + [math]::Truncate(($a - $b) * $mix / 100))
    }
    [Console]::Write("$esc]11;#$out$bel")
}

# Wrap the prompt once: whatever prompt the profile (or oh-my-posh, starship) set stays as it was.
if (-not (Get-Variable -Name LasOriginalPrompt -Scope Global -ErrorAction SilentlyContinue)) {
    $global:LasOriginalPrompt = $function:prompt
    function global:prompt {
        try { Update-LasTint } catch { }
        & $global:LasOriginalPrompt
    }
}
