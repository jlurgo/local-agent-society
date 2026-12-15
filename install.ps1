# Local Agent Society — Windows installer (docs/WINDOWS.md).
#
#   One line, in PowerShell (no Administrator needed):
#     irm https://raw.githubusercontent.com/josetabuyo/local-agent-society/main/install.ps1 | iex
#
#   That clones the repo into $HOME\Development (Git is installed first if
#   missing) and runs this file from the clone. It asks for this machine's name
#   in the society and, optionally, a friend machine's key to pair with.
#   `las update` runs it again with -Update after every pull, asking nothing.
#
#   By hand: powershell -ExecutionPolicy Bypass -File install.ps1 [-EnvName joel-win] [-Lang es|en] [-Update]
#
#   -Lang es|en: the language LAS speaks (this installer, the pages, the cards),
#   the same setting as `las lang`. Through `irm | iex`, set $env:LAS_LANG = "es"
#   first. Default: Windows' own (Get-Culture), Spanish if it starts with "es",
#   else English, for this installer's messages only; the setting is saved
#   only when -Lang is given (otherwise LAS stays on `auto`).
#
# Idempotent: every step checks before it acts. No param() block: `irm | iex`
# evaluates the text, and the flags are read from $args either way.
$Update = $args -contains "-Update"
$EnvName = ""
$i = [array]::IndexOf($args, "-EnvName"); if ($i -ge 0 -and $i + 1 -lt $args.Count) { $EnvName = $args[$i + 1] }
$Interactive = -not $Update -and [Environment]::UserInteractive

# ── Language ──────────────────────────────────────────────────────────────────
$Lang = ""
$i = [array]::IndexOf($args, "-Lang"); if ($i -ge 0 -and $i + 1 -lt $args.Count) { $Lang = "$($args[$i + 1])".ToLower() }
if (-not $Lang -and $env:LAS_LANG) { $Lang = $env:LAS_LANG.ToLower() }
$LangExplicit = [bool]$Lang
if ($Lang -and $Lang -ne "es" -and $Lang -ne "en") { Write-Host "ERROR: -Lang must be es or en (got '$Lang')" -ForegroundColor Red; return }
if (-not $Lang) { $Lang = if ((Get-Culture).Name -like "es*") { "es" } else { "en" } }
# T "English" "Spanish": the message in the chosen language. This file has no BOM (`irm | iex` must
# not see one) and Windows PowerShell 5.1 reads it as ANSI, so the Spanish strings stay ASCII:
# accents are written {a} {e} {i} {o} {u} {n} {!} {?} and put back here.
$Accents = @{ "{a}" = [char]0xE1; "{e}" = [char]0xE9; "{i}" = [char]0xED; "{o}" = [char]0xF3; "{u}" = [char]0xFA; "{n}" = [char]0xF1; "{!}" = [char]0xA1; "{?}" = [char]0xBF }
function T($en, $es) {
    if ($Lang -ne "es") { return $en }
    foreach ($k in $Accents.Keys) { $es = $es.Replace($k, [string]$Accents[$k]) }
    return $es
}

# Not "Stop": Windows PowerShell 5.1 turns any stderr line of a native program
# (pip's warnings, npm's notices) into a terminating error. Exit codes decide.
$ErrorActionPreference = "Continue"
$ProgressPreference = "SilentlyContinue"

# ── bootstrap: run from `irm | iex`, there is no checkout yet ────────────────
if (-not $PSScriptRoot) {
    function Refresh-Path0 { $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User") }
    # Git may be installed but not on this window's PATH yet: look where its installers put it.
    function Find-Git {
        Refresh-Path0
        if (Get-Command git -ErrorAction SilentlyContinue) { return $true }
        foreach ($d in @("$env:LOCALAPPDATA\Programs\Git\cmd", "$env:ProgramFiles\Git\cmd", "${env:ProgramFiles(x86)}\Git\cmd")) {
            if (Test-Path (Join-Path $d "git.exe")) { $env:Path = "$d;$env:Path"; return $true }
        }
        return $false
    }
    if (-not (Find-Git)) {
        Write-Host (T "Installing Git..." "Instalando Git...")
        if (Get-Command winget -ErrorAction SilentlyContinue) {
            winget install --id Git.Git -e --silent --scope user --accept-package-agreements --accept-source-agreements | Out-Host
        }
        if (-not (Find-Git)) {
            $rel = Invoke-RestMethod https://api.github.com/repos/git-for-windows/git/releases/latest
            $asset = $rel.assets | Where-Object name -like "Git-*-64-bit.exe" | Select-Object -First 1
            $dest = Join-Path $env:TEMP "git-setup.exe"
            Invoke-WebRequest $asset.browser_download_url -OutFile $dest
            Start-Process $dest -ArgumentList "/VERYSILENT /NORESTART /NOCANCEL /SP- /CURRENTUSER" -Wait
            # The installer may still be finishing in a child process: give it up to a minute.
            for ($n = 0; $n -lt 30 -and -not (Find-Git); $n++) { Start-Sleep 2 }
        }
        if (-not (Find-Git)) {
            Write-Host (T "ERROR: Git could not be installed. Install it from https://git-scm.com/download/win," "ERROR: no se pudo instalar Git. Instalalo desde https://git-scm.com/download/win,") -ForegroundColor Red
            Write-Host (T "then close this window, open a new PowerShell and run the same line again." "despu{e}s cerr{a} esta ventana, abr{i} un PowerShell nuevo y corr{e} la misma l{i}nea otra vez.") -ForegroundColor Red
            return
        }
    }
    $dev = Join-Path $env:USERPROFILE "Development"
    $clone = Join-Path $dev "local-agent-society"
    New-Item -ItemType Directory -Force $dev | Out-Null
    if (Test-Path (Join-Path $clone ".git")) {
        # npm rewrites package-lock.json on install, and a changed one refuses the pull. Nobody edits them here.
        git -C $clone checkout -q -- bridge/package-lock.json widget-electron/package-lock.json
        git -C $clone pull -q --no-rebase --no-edit
        if ($LASTEXITCODE -ne 0) {
            Write-Host (T "ERROR: could not update $clone (see the git error above). Nothing was changed." "ERROR: no se pudo actualizar $clone (ver el error de git arriba). No se cambi{o} nada.") -ForegroundColor Red
            return
        }
    }
    else { git clone -q https://github.com/josetabuyo/local-agent-society.git $clone }
    if (-not (Test-Path (Join-Path $clone "install.ps1"))) {
        Write-Host (T "ERROR: could not download Local Agent Society into $clone (see the git error above)." "ERROR: no se pudo descargar Local Agent Society en $clone (ver el error de git arriba).") -ForegroundColor Red
        return
    }
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $clone "install.ps1") @args
    return
}

$Repo = $PSScriptRoot
$Root = Split-Path $Repo -Parent
$Vortexia = Join-Path $Root "vortexia"
$Venv = Join-Path $Repo "backend\.venv"
$LasBin = Join-Path $env:USERPROFILE ".las\bin"
$env:PYTHONUTF8 = "1"

function Step($n, $text) { Write-Host "[ $n ] $text" }
function Check($what) { if ($LASTEXITCODE -ne 0) { Write-Host (T "ERROR: $what failed (exit $LASTEXITCODE)" "ERROR: fall{o} $what (salida $LASTEXITCODE)"); exit 1 } }
function Have($cmd) { [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }
# Rebuilt from the registry after every installer; Git's own folders are added by hand, because a
# per-user Git install does not always reach the registry's Path (Joel, 2026-12-11).
function Refresh-Path {
    $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
    foreach ($d in @("$env:LOCALAPPDATA\Programs\Git\cmd", "$env:ProgramFiles\Git\cmd", "${env:ProgramFiles(x86)}\Git\cmd")) {
        if ((Test-Path (Join-Path $d "git.exe")) -and ($env:Path -notlike "*$d*")) { $env:Path = "$env:Path;$d" }
    }
}
# Git kept for good: found only by its folder, it works in this run and nowhere else (`git` in a new terminal,
# `las update`, the backend's update check all fail). Put that folder on the user's Path (Joel, 2026-12-15).
function Save-GitPath {
    $machine = [Environment]::GetEnvironmentVariable("Path", "Machine"); $user = [Environment]::GetEnvironmentVariable("Path", "User")
    foreach ($d in "$machine;$user".Split(";")) {
        if ($d.Trim() -and [IO.File]::Exists($d.Trim().TrimEnd("\") + "\git.exe")) { return }
    }
    $g = Get-Command git -ErrorAction SilentlyContinue
    if ($g) { [Environment]::SetEnvironmentVariable("Path", ((@($user, (Split-Path $g.Source -Parent)) | Where-Object { $_ }) -join ";"), "User") }
}
function Install-From($url, $file, $arguments) {
    $dest = Join-Path $env:TEMP $file
    Invoke-WebRequest $url -OutFile $dest
    Start-Process $dest -ArgumentList $arguments -Wait
    Refresh-Path
}
function Node-Ok {
    if (-not (Have node)) { return $false }
    $v = (node -p "process.versions.node").Split(".") | ForEach-Object { [int]$_ }
    return ($v[0] -gt 22) -or ($v[0] -eq 22 -and $v[1] -ge 12)
}

Write-Host (T "Local Agent Society - installing (Windows)" "Local Agent Society - instalando (Windows)")
Write-Host (T "  Directory : $Repo" "  Carpeta   : $Repo")
Write-Host (T "  Language  : English (change it with -Lang es|en or las lang es|en)" "  Idioma    : espa{n}ol (cambialo con -Lang es|en o las lang es|en)")

# ── 0. Prerequisites: Git, Python 3.12, Node >= 22.12 ─────────────────────────
Step "0/8" (T "Prerequisites" "Requisitos previos")
Refresh-Path
if (-not (Have git)) {
    $rel = Invoke-RestMethod https://api.github.com/repos/git-for-windows/git/releases/latest
    $asset = $rel.assets | Where-Object name -like "Git-*-64-bit.exe" | Select-Object -First 1
    Install-From $asset.browser_download_url "git-setup.exe" "/VERYSILENT /NORESTART /NOCANCEL /SP-"
}
$py = Get-Command py -ErrorAction SilentlyContinue
if (-not ($py -and (& py -3.12 --version 2>$null))) {
    Install-From "https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe" "python-setup.exe" "/quiet InstallAllUsers=0 PrependPath=1 Include_launcher=1 Include_test=0"
}
if (-not (Node-Ok)) {
    $idx = Invoke-RestMethod https://nodejs.org/dist/index.json
    $v = ($idx | Where-Object { $_.lts -and $_.version -like "v22.*" } | Select-Object -First 1).version
    Install-From "https://nodejs.org/dist/$v/node-$v-x64.msi" "node-setup.msi" "/qn /norestart"
    if (-not (Node-Ok)) {
        # msiexec needs the .msi as an argument, not as the program.
        Start-Process msiexec -ArgumentList "/i `"$env:TEMP\node-setup.msi`" /qn /norestart" -Wait
        Refresh-Path
    }
}
if (-not (Have git)) { Write-Host (T "ERROR: Git is not installed. Install it from https://git-scm.com/download/win, open a new PowerShell and run the same line again." "ERROR: Git no est{a} instalado. Instalalo desde https://git-scm.com/download/win, abr{i} un PowerShell nuevo y corr{e} la misma l{i}nea otra vez."); exit 1 }
Save-GitPath
if (-not (Node-Ok)) { Write-Host (T "ERROR: Node.js 22 could not be installed. Install it from https://nodejs.org (LTS), open a new PowerShell and run the same line again." "ERROR: no se pudo instalar Node.js 22. Instalalo desde https://nodejs.org (LTS), abr{i} un PowerShell nuevo y corr{e} la misma l{i}nea otra vez."); exit 1 }
# Installing over a running LAS: Windows locks the files of what runs (the widget's build, the venv). `las update` stops it itself.
$lasExe = Join-Path $LasBin "las.exe"
if (-not $Update -and (Test-Path $lasExe)) { & $lasExe stop 2>&1 | Out-Null }
Write-Host "         git $(git --version) | python $(py -3.12 --version) | node $(node --version)"

# ── 1. vortexia (sibling repo, the message broker) ────────────────────────────
Step "1/8" "vortexia"
if (-not (Test-Path (Join-Path $Vortexia ".git"))) {
    git clone -q https://github.com/haciendo/vortexia.git $Vortexia
    Check "git clone (vortexia)"
} elseif ($Update) {
    # npm rewrites package-lock.json on install; a checkout with that change
    # (or line-ending noise) refuses to pull. Nothing here is edited by hand.
    git -C $Vortexia checkout -q -- package-lock.json 2>$null
    git -C $Vortexia pull -q --no-rebase --no-edit
}
Push-Location $Vortexia; npm install --no-audit --no-fund -q 2>&1 | Out-Null; Check "npm install (vortexia)"; Pop-Location

# ── 2. Python: one venv for the backend and the CLI ───────────────────────────
Step "2/8" (T "Python (backend + las CLI)" "Python (backend + CLI las)")
if (-not (Test-Path (Join-Path $Venv "Scripts\python.exe"))) { py -3.12 -m venv $Venv }
$vpy = Join-Path $Venv "Scripts\python.exe"
& $vpy -m pip install -q --upgrade pip 2>&1 | Out-Null
& $vpy -m pip install -q -r (Join-Path $Repo "backend\requirements.txt") 2>&1 | Out-Null; Check "pip install (backend)"
& $vpy -m pip install -q -e $Repo 2>&1 | Out-Null; Check "pip install (las)"

# `las` on PATH: a copy of the console script, so `las update` never runs the
# file pip is about to rewrite (Windows locks a running .exe).
New-Item -ItemType Directory -Force $LasBin | Out-Null
$src = Join-Path $Venv "Scripts\las.exe"; $dst = Join-Path $LasBin "las.exe"
if (-not (Test-Path $dst) -or (Get-FileHash $src).Hash -ne (Get-FileHash $dst).Hash) {
    try { Copy-Item $src $dst -Force } catch { Write-Host (T "         las.exe in use - kept the current copy" "         las.exe en uso - se mantuvo la copia actual") }
}
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -notlike "*\.las\bin*") { [Environment]::SetEnvironmentVariable("Path", "$LasBin;$userPath", "User") }
[Environment]::SetEnvironmentVariable("PYTHONUTF8", "1", "User")
$env:Path = "$LasBin;$env:Path"

# ── 3. Node packages: bridge + widget ─────────────────────────────────────────
Step "3/8" (T "Bridge and widget" "Bridge y widget")
Push-Location (Join-Path $Repo "bridge"); npm install --no-audit --no-fund -q 2>&1 | Out-Null; Check "npm install (bridge)"; Pop-Location
$widget = Join-Path $Repo "widget-electron"
# Rebuilt only when widget-electron\ changed since the last build (its git tree hash, clean checkout) or the .exe
# is missing: an update that touched nothing there rebuilds nothing.
$widgetExe = Join-Path $widget "dist\win-unpacked\Local Agent Society.exe"
$widgetStamp = Join-Path $widget ".las-build-stamp"
$widgetTree = (git -C $Repo rev-parse HEAD:widget-electron 2>$null)
if (git -C $Repo status --porcelain -- widget-electron 2>$null) { $widgetTree = "" }
$built = if (Test-Path $widgetStamp) { (Get-Content $widgetStamp -Raw).Trim() } else { "" }
if ($widgetTree -and $built -eq $widgetTree -and (Test-Path $widgetExe)) {
    Write-Host (T "         widget unchanged since the last build - kept" "         widget sin cambios desde la {u}ltima compilaci{o}n - se mantiene")
} else {
    Remove-Item $widgetStamp -ErrorAction SilentlyContinue
    Push-Location $widget
    npm install --no-audit --no-fund -q 2>&1 | Out-Null; Check "npm install (widget)"
    # A running widget locks dist\win-unpacked: the caller stops it first.
    $buildStart = Get-Date
    npm run build:win 2>&1 | Out-Null
    Pop-Location
    # Stamped only when the build really wrote a new app: a failed one leaves the old files in place.
    $asar = Join-Path $widget "dist\win-unpacked\resources\app.asar"
    $fresh = (Test-Path $asar) -and (Get-Item $asar).LastWriteTime -ge $buildStart.AddSeconds(-2)
    if (-not $fresh) { Write-Host (T "         WARNING: the widget was not rebuilt (is it still open?) - close it and run this again" "         AVISO: el widget no se recompil{o} ({?}sigue abierto?) - cerralo y corr{e} esto otra vez") }
    if ($widgetTree -and $fresh -and (Test-Path $widgetExe)) { Set-Content -Path $widgetStamp -Value $widgetTree -Encoding ascii }
}
if (Test-Path (Join-Path $widget "dist\win-unpacked\Local Agent Society.exe")) { Write-Host (T "         widget built" "         widget compilado") }
else { Write-Host (T "         WARNING: the widget build produced no .exe - see widget-electron\dist" "         AVISO: la compilaci{o}n del widget no produjo un .exe - ver widget-electron\dist") }

# ── 4. Kokoro voice model (~350 MB, once) ─────────────────────────────────────
Step "4/8" (T "Kokoro voice model" "Modelo de voz Kokoro")
$kokoro = Join-Path $Repo "backend\data\kokoro"
New-Item -ItemType Directory -Force $kokoro | Out-Null
$base = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"
$sizes = @{ "kokoro-v1.0.onnx" = 325532387; "voices-v1.0.bin" = 28214398 }
foreach ($f in $sizes.Keys) {
    $p = Join-Path $kokoro $f
    if (-not (Test-Path $p) -or (Get-Item $p).Length -ne $sizes[$f]) {
        Invoke-WebRequest "$base/$f" -OutFile "$p.part"
        Move-Item -Force "$p.part" $p
    }
}

# ── 5. Skills for Claude Code ─────────────────────────────────────────────────
Step "5/8" (T "Claude Code skills" "Skills de Claude Code")
$skills = Join-Path $env:USERPROFILE ".claude\skills"
foreach ($s in "local-agent-voice", "local-agent-pronunciation", "local-agent-widget") {
    New-Item -ItemType Directory -Force (Join-Path $skills $s) | Out-Null
    (Get-Content -Raw -Encoding utf8 (Join-Path $Repo "skills\$s\SKILL.md")).Replace("INSTALL_DIR", $Repo.Replace("\", "/")) |
        Set-Content -Encoding utf8 (Join-Path $skills "$s\SKILL.md")
}
# Codex reads user skills from ~\.agents\skills.
foreach ($root in $skills, (Join-Path $env:USERPROFILE ".agents\skills")) {
    foreach ($skill in "las-agent", "las-design") {   # las-design: the design language every page and card follows
        New-Item -ItemType Directory -Force (Join-Path $root $skill) | Out-Null
        Copy-Item -Force (Join-Path $Repo ".claude\skills\$skill\*.md") (Join-Path $root $skill)
    }
}

# ── 6. This machine's identity in the society (first time only) ──────────────
Step "6/8" (T "Society identity" "Identidad en la sociedad")
$envFile = Join-Path $Vortexia "vortexia.env"
if (-not (Test-Path $envFile) -and -not $EnvName -and $Interactive) {
    $suggest = ($env:USERNAME + "-win").ToLower() -replace "[^a-z0-9-]", ""
    $EnvName = Read-Host (T "         Name of this machine in the society (Enter = $suggest)" "         Nombre de esta m{a}quina en la sociedad (Enter = $suggest)")
    if (-not $EnvName) { $EnvName = $suggest }
}
if (-not (Test-Path $envFile)) {
    if ($EnvName) {
        Push-Location $Vortexia
        $sk = node --input-type=module -e "import {generateSecretKey} from 'nostr-tools/pure'; console.log(Buffer.from(generateSecretKey()).toString('hex'))"
        $pk = node --input-type=module -e "import {getPublicKey} from 'nostr-tools/pure'; console.log(getPublicKey(Uint8Array.from(Buffer.from('$sk','hex'))))"
        Pop-Location
        @("# Local secrets - gitignored, never commit. See vortexia.env.example.",
          "VORTEXIA_ENV_NAME=$EnvName",
          "VORTEXIA_NOSTR_SECRET_KEY=$sk",
          "VORTEXIA_RELAY_ENV_NAMES=$EnvName") |
            Set-Content -Encoding ascii $envFile
        Write-Host (T "         this machine is '$EnvName' in the society" "         esta m{a}quina es '$EnvName' en la sociedad")
    } else {
        Write-Host (T "         single-machine mode (run again with -EnvName NAME to join other machines)" "         modo de una sola m{a}quina (corr{e} de nuevo con -EnvName NOMBRE para unirte a otras m{a}quinas)")
    }
}

# Pair with a friend machine: each side pastes the other's code once (`las pair`).
if ($Interactive -and (Test-Path $envFile)) {
    Write-Host ""
    las pair
    $code = Read-Host (T "         Paste your friend's code (vxfriend:...), or Enter to do it later with 'las pair <code>'" "         Peg{a} el c{o}digo de tu amigo (vxfriend:...), o Enter para hacerlo despu{e}s con 'las pair <c{o}digo>'")
    if ($code) { las pair $code | Select-Object -First 1 }
    Write-Host ""
}

# Windows Firewall asks about node.exe the first time vortexia listens (LAN
# peers and the phone reach it on 9000/9001). Answer it once, here: allowed on
# private networks, blocked on public ones. Needs one UAC confirmation.
if ($Interactive -and -not (Get-NetFirewallRule -DisplayName "Local Agent Society (Node*" -ErrorAction SilentlyContinue)) {
    $node = (Get-Command node).Source
    $rules = "New-NetFirewallRule -DisplayName 'Local Agent Society (Node, private)' -Program '$node' -Direction Inbound -Action Allow -Profile Private | Out-Null; " +
             "New-NetFirewallRule -DisplayName 'Local Agent Society (Node, public)' -Program '$node' -Direction Inbound -Action Block -Profile Public | Out-Null"
    try { Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList "-NoProfile -Command $rules" }
    catch { Write-Host (T "         firewall rule skipped (Windows may ask about Node.js once: 'Cancel' is fine)" "         regla de firewall omitida (Windows puede preguntar por Node.js una vez: 'Cancelar' est{a} bien)") }
}

# ── 7. Claude Code channel + end-of-turn hooks ────────────────────────────────
Step "7/8" (T "Claude Code integration" "Integraci{o}n con Claude Code")
if (-not (Have claude) -and -not $Update) {
    Write-Host (T "         installing Claude Code..." "         instalando Claude Code...")
    Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression *> $null
    $env:Path = (Join-Path $env:USERPROFILE ".local\bin") + ";" + $env:Path
}
if (Have claude) { las claude register | Out-Null } else { Write-Host (T "         Claude Code not found - install it: irm https://claude.ai/install.ps1 | iex ; then run 'las claude register'" "         no se encontr{o} Claude Code - instalalo: irm https://claude.ai/install.ps1 | iex ; despu{e}s corr{e} 'las claude register'") }
las hook install | Out-Null

# ── 8. Services at logon + start ──────────────────────────────────────────────
Step "8/8" (T "Services" "Servicios")
& $vpy -c "from cli import winservice as w; w.install_task(); w.install_widget_task()" | Out-Null
# LAS's language (`las lang`): the installer's choice, same file and helper (cli/society.py).
# Saved only when -Lang is given; without it LAS stays on `auto` (follow the agents' voices).
$env:LAS_LANG_CHOICE = $Lang; $env:LAS_LANG_EXPLICIT = if ($LangExplicit) { "1" } else { "0" }
& $vpy -c "import os; from cli import society; e = os.environ; e['LAS_LANG_EXPLICIT'] == '1' and society.set_lang(e['LAS_LANG_CHOICE']); print('         las lang: ' + society.lang_setting())"
if (-not $Update) { las start }

Write-Host ""
Write-Host (T "Ready. Open a NEW terminal (for the PATH), cd into a project folder, then:" "Listo. Abr{i} una terminal NUEVA (por el PATH), entr{a} con cd a la carpeta de un proyecto y despu{e}s:")
Write-Host (T "  las agent new MyAgent --locale es-MX    (once per agent folder)" "  las agent new MiAgente --locale es-MX   (una vez por carpeta de agente)")
Write-Host (T "  las claude                              (Claude Code connected to the society)" "  las claude                              (Claude Code conectado a la sociedad)")
