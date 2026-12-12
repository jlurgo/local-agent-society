"""backend/front_door.py: https on las.<machine> forwarded to the backend, http redirected."""
import shutil
import socket
import ssl
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import front_door as fd  # noqa: E402

pytestmark = pytest.mark.skipif(not shutil.which("openssl"), reason="needs openssl")


def _certs(d: Path):
    run = lambda *a: subprocess.run(a, cwd=d, check=True, capture_output=True)
    run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=t", "-keyout", "ca.key", "-out", "ca.crt",
        "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign")
    (d / "e").write_text("basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\nsubjectAltName=DNS:las.test-mac\n")
    run("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=las.test-mac", "-keyout", "las.key", "-out", "c.csr")
    run("openssl", "x509", "-req", "-in", "c.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", "e", "-out", "las.crt")


def _listener():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    s.listen()
    return s


def test_https_reaches_the_backend_and_http_is_sent_to_https(tmp_path):
    _certs(tmp_path)

    class H(BaseHTTPRequestHandler):
        def do_GET(self):
            body = f"host={self.headers['Host']} path={self.path}".encode()
            self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
        def log_message(self, *a): pass
    backend = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=backend.serve_forever, daemon=True).start()
    https, http = _listener(), _listener()
    fd.serve(https, http, backend_port=backend.server_address[1], default_host="las.test-mac", tls_dir=tmp_path)

    ctx = ssl.create_default_context(cafile=str(tmp_path / "ca.crt"))
    with socket.create_connection(https.getsockname()) as raw, ctx.wrap_socket(raw, server_hostname="las.test-mac") as s:
        s.sendall(b"GET /dev-las/ HTTP/1.1\r\nHost: las.test-mac\r\nConnection: close\r\n\r\n")
        reply = b"".join(iter(lambda: s.recv(4096), b""))
    assert b"200" in reply.split(b"\r\n")[0] and b"host=las.test-mac path=/dev-las/" in reply

    with socket.create_connection(http.getsockname()) as s:
        s.sendall(b"GET /vortexia HTTP/1.1\r\nHost: las.test-mac\r\n\r\n")
        reply = s.recv(4096).decode()
    assert reply.startswith("HTTP/1.1 301") and "Location: https://las.test-mac/vortexia" in reply
    backend.shutdown()


def test_the_address_follows_the_machine_name():
    assert fd.machine_host("BA-Mac") == "las.ba-mac" and fd.machine_host(None) is None
