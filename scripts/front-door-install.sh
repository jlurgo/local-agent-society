#!/bin/bash
# The front door, once per Mac, with the admin password:  sudo bash scripts/front-door-install.sh [machine]
#   → https://las.<machine>/ (the society) and https://las.<machine>/<agent> (its page), no port.
# Undo: sudo bash scripts/front-door-install.sh --uninstall
# What it does, and nothing else (see backend/front_door.py):
#   /etc/hosts       127.0.0.1 las.<machine>   (loopback: invisible to the network)
#   ~/.las/tls       a local certificate authority + a certificate for las.<machine>; the CA is trusted in the System keychain
#   LaunchDaemon     launchd holds 127.0.0.1:80/:443 and runs front_door.py AS YOU (no LAS code runs as root)
set -euo pipefail
LABEL=com.localagentsociety.frontdoor
PLIST=/Library/LaunchDaemons/$LABEL.plist
CA_NAME="Local Agent Society CA"
[ "$(id -u)" = 0 ] || { echo "Run it with sudo:  sudo bash $0 $*"; exit 1; }
U="${SUDO_USER:?run with sudo from your own account}"
UHOME=$(dscl . -read "/Users/$U" NFSHomeDirectory | awk '{print $2}')
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TLS="$UHOME/.las/tls"

if [ "${1:-}" = "--uninstall" ]; then
  launchctl bootout system "$PLIST" 2>/dev/null || true
  rm -f "$PLIST"
  sed -i '' '/# LAS front door$/d' /etc/hosts
  security delete-certificate -c "$CA_NAME" /Library/Keychains/System.keychain 2>/dev/null || true
  sudo -u "$U" security delete-certificate -c "$CA_NAME" "$UHOME/Library/Keychains/login.keychain-db" 2>/dev/null || true
  echo "Front door removed (certificates left in $TLS)."; exit 0
fi

ENV="${1:-$(curl -s --max-time 3 http://127.0.0.1:8700/society/state | /usr/bin/python3 -c 'import sys,json; print(json.load(sys.stdin).get("env") or "")' 2>/dev/null || true)}"
ENV=$(echo "$ENV" | tr '[:upper:]' '[:lower:]')
[[ "$ENV" =~ ^[a-z0-9-]+$ ]] || { echo "Which machine name? sudo bash $0 ba-mac"; exit 1; }
HOST="las.$ENV"
PY="$REPO/backend/.venv/bin/python"; [ -x "$PY" ] || PY=/usr/bin/python3

echo "• certificate for $HOST"
sudo -u "$U" mkdir -p "$TLS"; chmod 700 "$TLS"
if [ ! -f "$TLS/ca.crt" ]; then
  sudo -u "$U" openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -subj "/CN=$CA_NAME/O=Local Agent Society ($ENV)" \
    -keyout "$TLS/ca.key" -out "$TLS/ca.crt" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
fi
cat > "$TLS/las.ext" <<EXT
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
subjectAltName=DNS:$HOST,DNS:las.localhost,IP:127.0.0.1
EXT
chown "$U" "$TLS/las.ext"
sudo -u "$U" openssl req -newkey rsa:2048 -nodes -subj "/CN=$HOST" -keyout "$TLS/las.key" -out "$TLS/las.csr" 2>/dev/null
sudo -u "$U" openssl x509 -req -in "$TLS/las.csr" -CA "$TLS/ca.crt" -CAkey "$TLS/ca.key" -CAcreateserial -days 825 -extfile "$TLS/las.ext" -out "$TLS/las.crt" 2>/dev/null
chmod 600 "$TLS"/*.key

echo "• trusting the local certificate authority"
if sudo -u "$U" security verify-cert -c "$TLS/las.crt" -p basic >/dev/null 2>&1; then
  echo "  already trusted"
else
  # macOS only writes trust settings with a person at the screen: from a plain root shell (osascript, ssh)
  # it answers "no user interaction was possible". Then trust it in the user's login keychain instead,
  # run as that user — Safari and Chrome honour both.
  security delete-certificate -c "$CA_NAME" /Library/Keychains/System.keychain >/dev/null 2>&1 || true
  security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$TLS/ca.crt" 2>/dev/null \
    || echo "  ! not trusted yet — as yourself (not sudo) run, and accept the dialog:
      security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db $TLS/ca.crt"
fi

echo "• /etc/hosts: $HOST → 127.0.0.1"
sed -i '' '/# LAS front door$/d' /etc/hosts
printf '127.0.0.1\t%s\t# LAS front door\n' "$HOST" >> /etc/hosts
dscacheutil -flushcache; killall -HUP mDNSResponder 2>/dev/null || true

echo "• LaunchDaemon on 127.0.0.1:80 and :443, running as $U"
mkdir -p "$UHOME/Library/Logs"; chown "$U" "$UHOME/Library/Logs"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>UserName</key><string>$U</string>
  <key>ProgramArguments</key><array>
    <string>$PY</string><string>$REPO/backend/front_door.py</string><string>--launchd</string><string>--host</string><string>$HOST</string>
  </array>
  <key>EnvironmentVariables</key><dict><key>LAS_TLS_DIR</key><string>$TLS</string><key>HOME</key><string>$UHOME</string></dict>
  <key>Sockets</key><dict>
    <key>https</key><dict><key>SockNodeName</key><string>127.0.0.1</string><key>SockServiceName</key><string>443</string></dict>
    <key>http</key><dict><key>SockNodeName</key><string>127.0.0.1</string><key>SockServiceName</key><string>80</string></dict>
  </dict>
  <key>StandardOutPath</key><string>$UHOME/Library/Logs/las-front-door.log</string>
  <key>StandardErrorPath</key><string>$UHOME/Library/Logs/las-front-door.log</string>
</dict></plist>
PL
launchctl bootout system "$PLIST" 2>/dev/null || true
launchctl bootstrap system "$PLIST"

sleep 1
if curl -s --cacert "$TLS/ca.crt" --max-time 5 -o /dev/null -w '%{http_code}' "https://$HOST/front" | grep -q 200; then
  echo "✓ https://$HOST  (agents: https://$HOST/<agent>)"
else
  echo "✗ https://$HOST did not answer — see ~/Library/Logs/las-front-door.log"; exit 1
fi
