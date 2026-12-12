#!/bin/bash
# Make sure vortexia runs under launchd, and alone (macOS). LAS-owned guard
# around vortexia's own install-service.sh, which on uy-mac kept leaving an
# unmanaged vortexia holding the ports and launchd's job unregistered
# (2026-12-11/12: bootout is async, the bootstrap right after it fails with
# "5", and it once took launchd's own pid for an unmanaged one). Reported to
# the Vortexia agent; this stays as the safety net. Exit 0 = launchd's
# vortexia is the only one running; 1 = it could not get there (say so loudly).
set -u
[ "$(uname)" = "Darwin" ] || exit 0
VORTEXIA_DIR="${1:-$(cd "$(dirname "$0")/../.." && pwd)/vortexia}"
LABEL="com.localagentsociety.vortexia"
DOMAIN="gui/$(id -u)"
SVC="$DOMAIN/$LABEL"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
[ -f "$PLIST" ] || { echo "⚠️  $PLIST is missing — run $VORTEXIA_DIR/scripts/install-service.sh"; exit 1; }

owned() { launchctl print "$SVC" 2>/dev/null | awk '/^[[:space:]]*pid = /{print $3; exit}'; }
others() { local o; o="$(owned)"; pgrep -f "$VORTEXIA_DIR/src/index.js" | grep -vx "${o:-none}" || true; }
stop_others() {
    local p; p="$(others)"
    [ -n "$p" ] || return 0
    echo "stopping a vortexia launchd does not own (pid $(echo $p))"
    kill $p 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do [ -z "$(others)" ] && return 0; sleep 0.5; done
    kill -9 $(others) 2>/dev/null || true
}

for attempt in 1 2 3 4 5 6; do
    if ! launchctl print "$SVC" >/dev/null 2>&1; then
        stop_others
        launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null || { sleep 2; continue; }   # "5" right after a bootout: wait and retry
        launchctl enable "$SVC" 2>/dev/null || true
    fi
    stop_others
    [ -n "$(owned)" ] || launchctl kickstart -k "$SVC" >/dev/null 2>&1 || true
    sleep 2
    if [ -n "$(owned)" ] && [ -z "$(others)" ]; then
        echo "vortexia running under launchd (pid $(owned))"
        exit 0
    fi
done
echo "⚠️  vortexia is NOT running under launchd after 6 tries — check $VORTEXIA_DIR/logs/launchd.err.log"
exit 1
