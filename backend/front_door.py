"""The front door: http://las.localhost — the backend without a port number.

Browsers send every `*.localhost` name to this machine (Chrome, Edge, Firefox,
Safari; on Windows too), so `las.localhost` needs no hosts file and no DNS.
What it lacks is the `:8700`: this forwards loopback port 80 to the backend,
byte for byte (the Host header and the origin stay `las.localhost`). If port
80 can't be had — taken, or not allowed — nothing breaks:
`http://las.localhost:8700` is the same backend.
"""
from __future__ import annotations

import socket
import threading

HOST = "las.localhost"
FRONT_PORT = 80
APP = "las-front-door"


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


def _serve(listener: socket.socket, backend_port: int) -> None:
    while True:
        try:
            client, _ = listener.accept()
        except OSError:
            return
        try:
            upstream = socket.create_connection(("127.0.0.1", backend_port), timeout=5)
            upstream.settimeout(None)
        except OSError:
            client.close()
            continue
        threading.Thread(target=_pump, args=(client, upstream), daemon=True).start()
        threading.Thread(target=_pump, args=(upstream, client), daemon=True).start()


def open_door(backend_port: int, port: int = FRONT_PORT) -> list[str]:
    """Listen on loopback `port` (IPv4 and IPv6 where possible); the addresses bound."""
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
        threading.Thread(target=_serve, args=(s, backend_port), daemon=True).start()
        bound.append(addr)
    return bound


def base_url(port_open: bool) -> str:
    return f"http://{HOST}" if port_open else f"http://{HOST}:8700"
