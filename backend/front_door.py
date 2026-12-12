"""The front door: https://las.<machine>/ — LAS without a port number.

The address standard: the host is the app on one machine (`las.ba-mac`,
`las.uy-mac`), the path is the agent (`las.ba-mac/dev-las`). It is HTTPS
because browsers only give a page the microphone on localhost or https.

Pieces (installed once, with the admin password, by scripts/front-door-install.sh):
- /etc/hosts: `127.0.0.1 las.<machine>` (loopback only: nothing on the network sees it)
- a local certificate authority trusted by this Mac, and a certificate for
  las.<machine> (+ las.localhost, 127.0.0.1), in ~/.las/tls
- a LaunchDaemon that holds loopback ports 80 and 443 (launchd binds them as
  root and hands the sockets over) and runs THIS file as the user: no LAS
  code runs as root. :443 is TLS, forwarded byte for byte to the backend on
  :8700; :80 redirects to https.

Without it everything still works at http://las.localhost:8700.
"""
from __future__ import annotations

import ctypes
import os
import socket
import ssl
import sys
import threading
from pathlib import Path

HOST = "las.localhost"
FRONT_PORT = 80
APP = "las-front-door"
TLS_DIR = Path(os.getenv("LAS_TLS_DIR") or Path.home() / ".las" / "tls")
DAEMON_PLIST = Path("/Library/LaunchDaemons/com.localagentsociety.frontdoor.plist")


def machine_host(env: str | None) -> str | None:
    return f"las.{env.lower()}" if env else None


def installed(env: str | None) -> bool:
    """The https front door is set up for this machine's name."""
    host = machine_host(env)
    if not host or not DAEMON_PLIST.exists() or not (TLS_DIR / "las.crt").exists():
        return False
    try:
        return any(host in line.split()[1:] for line in Path("/etc/hosts").read_text().splitlines() if not line.lstrip().startswith("#"))
    except OSError:
        return False


def _pump(src: socket.socket, dst: socket.socket) -> None:
    try:
        while data := src.recv(65536):
            dst.sendall(data)
    except OSError:
        pass
    finally:
        for s in (src, dst):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def _forward(client: socket.socket, backend_port: int, tls: ssl.SSLContext | None) -> None:
    try:
        if tls:
            client.settimeout(10)
            client = tls.wrap_socket(client, server_side=True)
            client.settimeout(None)
        upstream = socket.create_connection(("127.0.0.1", backend_port), timeout=5)
        upstream.settimeout(None)
    except (OSError, ssl.SSLError):
        client.close()
        return
    threading.Thread(target=_pump, args=(upstream, client), daemon=True).start()
    _pump(client, upstream)


def _redirect(client: socket.socket, default_host: str) -> None:
    """Plain http on :80 → the same address on https."""
    try:
        client.settimeout(5)
        head = client.recv(8192).decode("latin-1", "replace")
        line = head.split("\r\n", 1)[0].split(" ")
        path = line[1] if len(line) > 1 and line[1].startswith("/") else "/"
        host = next((h.split(":", 1)[1].strip() for h in head.split("\r\n") if h.lower().startswith("host:")), default_host)
        host = host.split(":")[0] or default_host
        client.sendall(f"HTTP/1.1 301 Moved Permanently\r\nLocation: https://{host}{path}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
    except OSError:
        pass
    finally:
        client.close()


def _accept(listener: socket.socket, handle) -> None:
    while True:
        try:
            client, _ = listener.accept()
        except OSError:
            return
        threading.Thread(target=handle, args=(client,), daemon=True).start()


def tls_context(tls_dir: Path = TLS_DIR) -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(tls_dir / "las.crt", tls_dir / "las.key")
    ctx.set_alpn_protocols(["http/1.1"])
    return ctx


def serve(https: socket.socket | None, http: socket.socket | None, backend_port: int = 8700,
          default_host: str = HOST, tls_dir: Path = TLS_DIR) -> list[threading.Thread]:
    threads = []
    if https is not None:
        ctx = tls_context(tls_dir)
        threads.append(threading.Thread(target=_accept, args=(https, lambda c: _forward(c, backend_port, ctx)), daemon=True))
    if http is not None:
        threads.append(threading.Thread(target=_accept, args=(http, lambda c: _redirect(c, default_host)), daemon=True))
    for t in threads:
        t.start()
    return threads


def _launchd_sockets(name: str) -> list[socket.socket]:
    libc = ctypes.CDLL("/usr/lib/libSystem.dylib")
    fds, count = ctypes.POINTER(ctypes.c_int)(), ctypes.c_size_t()
    if libc.launch_activate_socket(name.encode(), ctypes.byref(fds), ctypes.byref(count)) != 0:
        return []
    return [socket.socket(fileno=fds[i]) for i in range(count.value)]


def open_door(backend_port: int, port: int = FRONT_PORT) -> list[str]:
    """Without the daemon: loopback port 80 where the OS allows it unprivileged (Windows)."""
    bound = []
    for family, addr in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
        try:
            s = socket.socket(family, socket.SOCK_STREAM)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if family == socket.AF_INET6:
                s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            s.bind((addr, port))
            s.listen(64)
        except OSError:
            continue
        threading.Thread(target=_accept, args=(s, lambda c: _forward(c, backend_port, None)), daemon=True).start()
        bound.append(addr)
    return bound


def base_url(port_open: bool, env: str | None = None) -> str:
    if installed(env):
        return f"https://{machine_host(env)}"
    return f"http://{HOST}" if port_open else f"http://{HOST}:8700"


if __name__ == "__main__" and "--launchd" in sys.argv:
    host = sys.argv[sys.argv.index("--host") + 1] if "--host" in sys.argv else HOST
    https_socks, http_socks = _launchd_sockets("https"), _launchd_sockets("http")
    for i in range(max(len(https_socks), len(http_socks))):
        serve(https_socks[i] if i < len(https_socks) else None, http_socks[i] if i < len(http_socks) else None, default_host=host)
    print(f"[front-door] https://{host} → :8700", flush=True)
    threading.Event().wait()
