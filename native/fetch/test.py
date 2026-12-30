#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Run from native after configure.py. Only the test CA uses the OpenSSL CLI."""
from __future__ import annotations

import gzip
import hashlib
import http.client
import json
import os
import socket
import socketserver
import ssl
import subprocess
import tempfile
import threading
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
ABC = hashlib.sha256(b"abc").hexdigest()
SECRET = "test-private-data"
OK = b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabc"


def certificates(root: Path) -> None:
    def openssl(*args: str) -> None:
        subprocess.run(["openssl", *args], cwd=root, check=True, capture_output=True)

    def key(name: str, *, ca: bool = False) -> None:
        openssl("req", "-new", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
                "-subj", f"/CN={name}", "-keyout", f"{name}.key", "-out", f"{name}.csr")
        if ca:
            openssl("x509", "-req", "-in", f"{name}.csr", "-signkey", f"{name}.key",
                    "-days", "2", "-extfile", "ca.ext", "-out", f"{name}.pem")

    (root / "ca.ext").write_text("basicConstraints=critical,CA:TRUE\nkeyUsage=keyCertSign,cRLSign\n")
    key("root", ca=True)
    key("middle")
    key("server")
    (root / "index").touch()
    (root / "serial").write_text("1000\n")
    (root / "ca.cnf").write_text("""[ca]
default_ca=local
[local]
database=index
serial=serial
certificate=root.pem
private_key=root.key
new_certs_dir=.
default_md=sha256
default_days=2
default_crl_days=2
policy=policy
[policy]
commonName=supplied
""")
    ca = ("ca", "-config", "ca.cnf", "-batch", "-notext")
    openssl(*ca, "-in", "middle.csr", "-extfile", "ca.ext", "-out", "middle.pem")
    openssl(*ca, "-revoke", "middle.pem")
    openssl(*ca, "-gencrl", "-out", "root.crl")
    for name, issuer in [("server", "root"), ("wrong", "root"), ("expired", "root"),
                         ("chain", "middle"), ("self", "server")]:
        names = "DNS:wrong.test" if name == "wrong" else "DNS:localhost,IP:127.0.0.1,DNS:mirror.test"
        (root / "server.ext").write_text(f"subjectAltName={names}\nextendedKeyUsage=serverAuth\n")
        signer = ["-signkey", "server.key"] if name == "self" else [
            "-CA", f"{issuer}.pem", "-CAkey", f"{issuer}.key", "-CAcreateserial"]
        openssl("x509", "-req", "-in", "server.csr", *signer, "-days", "-1" if name == "expired" else "1",
                "-extfile", "server.ext", "-out", f"{name}.pem")
    leaf = (root / "chain.pem").read_bytes()
    middle = (root / "middle.pem").read_bytes()
    (root / "chain.pem").write_bytes(leaf + middle)
    (root / "unordered.pem").write_bytes(leaf + (root / "root.pem").read_bytes() + middle)


class Peer(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, context: ssl.SSLContext | None, proxy: bool) -> None:
        super().__init__(("127.0.0.1", 0), Handler)
        self.context = context
        self.proxy = proxy
        self.requests: list[tuple[str, http.client.HTTPMessage, bytes]] = []
        self.sni: list[str] = []
        self.alpn: list[str | None] = []
        self.stall = threading.Event()
        self.release = threading.Event()
        scheme = "https" if context else "http"
        self.url = f"{scheme}://localhost:{self.server_address[1]}"


class Handler(socketserver.BaseRequestHandler):
    server: Peer

    def read(self, conn: socket.socket) -> str:
        with conn.makefile("rb") as stream:
            line = stream.readline().decode().strip()
            headers = http.client.parse_headers(stream)
            body = stream.read(int(headers.get("content-length", "0")))
        self.server.requests.append((line, headers, body))
        return line

    def handle(self) -> None:
        conn = self.request
        conn.settimeout(5)
        try:
            if self.server.proxy:
                self.read(conn)
                conn.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
            if self.server.context:
                conn = self.server.context.wrap_socket(conn, server_side=True)
                self.server.alpn.append(conn.selected_alpn_protocol())
            with conn:
                line = self.read(conn)
                if not line:
                    return
                path = line.split()[1]
                redirects = {
                    "/loop": "/loop", "/same": "/ok",
                    "/other": self.server.url.replace("localhost", "127.0.0.1") + "/ok",
                    "/down": "http://localhost/", "/local": self.server.url,
                    "/creds": f"https://user:{SECRET}@localhost/",
                }
                if path in redirects:
                    conn.sendall(f"HTTP/1.1 302 Found\r\nLocation: {redirects[path]}\r\nContent-Length: 0\r\n\r\n".encode())
                elif path == "/retry" and len(self.server.requests) < 2:
                    conn.sendall(b"HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n")
                elif path in ("/idle", "/stall"):
                    if path == "/idle":
                        conn.sendall(OK[:-1])
                    self.server.stall.set()
                    self.server.release.wait(5)
                elif path == "/truncate":
                    conn.sendall(OK[:-1])
                elif path == "/chunked":
                    conn.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n2\r\nbc\r\n0\r\n\r\n")
                elif path == "/gzip":
                    payload = gzip.compress(b"abc" * 100000)
                    conn.sendall(f"HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {len(payload)}\r\n\r\n".encode() + payload)
                else:
                    conn.sendall(OK)
        except (ssl.SSLError, ConnectionError):
            pass  # Deliberately rejected certificates and cancelled requests.


class Fetch(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name)
        certificates(cls.root)
        cls.client = cls.root / "probe"
        subprocess.run([HERE / ".local/blood/blood", "--frozen", "build", "fetch_probe.main",
                        "--release", "-o", cls.client], cwd=HERE, check=True)

    @contextmanager
    def peer(self, name: str = "server", *, version: ssl.TLSVersion = ssl.TLSVersion.TLSv1_3,
             alpn: bool = True, proxy: bool = False) -> Iterator[Peer]:
        context = None
        if name:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.minimum_version = context.maximum_version = version
            context.load_cert_chain(self.root / f"{name}.pem", self.root / "server.key")
            if alpn:
                context.set_alpn_protocols(["h2", "http/1.1"])
        with Peer(context, proxy) as peer:
            if context:
                context.set_servername_callback(lambda _, host, __: peer.sni.append(host))
            thread = threading.Thread(target=peer.serve_forever, args=(0.01,), daemon=True)
            thread.start()
            try:
                yield peer
            finally:
                peer.release.set()
                peer.shutdown()
                thread.join()

    def probe(self, url: str, digest: str = ABC, expected: str = "3 false", *,
              directory: Path | None = None, **env: str) -> Path:
        dest = directory or Path(tempfile.mkdtemp(dir=self.root))
        variables = {"ROOT": str(self.root / "root.pem"), "CUSTOM_ONLY": "1", **env}
        result = subprocess.run([self.client, url, dest, digest], env={k: v for k, v in variables.items() if v},
                                capture_output=True, text=True, timeout=10)
        self.assertNotIn(SECRET, result.stdout + result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertEqual(result.stdout.strip(), expected)
        self.assertEqual(result.returncode, int("Error" in expected))
        self.assertFalse(list(dest.glob(".lando-fetch-*")))
        return dest

    def test_tls_versions_sni_and_optional_alpn(self) -> None:
        for version in (ssl.TLSVersion.TLSv1_2, ssl.TLSVersion.TLSv1_3):
            for alpn in (True, False):
                with self.subTest(version=version, alpn=alpn), self.peer(version=version, alpn=alpn) as peer:
                    self.assertEqual((self.probe(peer.url) / "artifact").read_bytes(), b"abc")
                    self.assertEqual(peer.sni, ["localhost"])
                    self.assertEqual(peer.alpn, ["http/1.1" if alpn else None])

    def test_invalid_and_untrusted(self) -> None:
        for name, failure in [("wrong", "CertificateInvalid"), ("expired", "CertificateInvalid"),
                              ("self", "MissingCustomCa"), ("server", "MissingCustomCa")]:
            with self.subTest(name=name), self.peer(name) as peer:
                self.probe(peer.url, expected=f"DownloadFetchError Failure.{failure}",
                           ROOT="" if name == "server" else str(self.root / "root.pem"), CUSTOM_ONLY="")
                self.assertFalse(peer.requests)

    def test_revoked_intermediate(self) -> None:
        for name in ("chain", "unordered"):
            with self.subTest(name=name), self.peer(name) as peer:
                self.probe(peer.url)
                self.probe(peer.url, CRL=str(self.root / "root.crl"),
                           expected="DownloadFetchError Failure.CertificateInvalid")
                self.assertEqual(len(peer.requests), 1)

    def test_additional_ca(self) -> None:
        with self.peer() as peer:
            self.probe(peer.url, ROOT="", CUSTOM_ONLY="", LANDO_TLS_CA_CERTS=json.dumps([str(self.root / "root.pem")]))
            self.probe(peer.url, LANDO_TLS_CA_CERTS="not-json", expected="DownloadFetchError Failure.MissingCustomCa")

    def test_mkcert_rsa_key_encodings(self) -> None:
        def run(*args: str | Path, pem: bytes | None = None) -> bytes:
            return subprocess.run(args, cwd=self.root, input=pem, capture_output=True, check=True).stdout

        run("openssl", "req", "-new", "-x509", "-nodes", "-newkey", "rsa:2048",
            "-subj", "/O=mkcert development CA/OU=test@host/CN=mkcert test@host",
            "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0", "-addext", "keyUsage=critical,keyCertSign",
            "-keyout", "pkcs8.pem", "-out", "rsa.pem")
        run("openssl", "rsa", "-in", "pkcs8.pem", "-traditional", "-out", "pkcs1.pem")
        for key in ("pkcs1.pem", "pkcs8.pem"):
            with self.subTest(key=key):
                leaf = run(self.client, "sign", "rsa.pem", key)
                self.assertNotIn(b"PRIVATE KEY", leaf)
                for flag, name in [("-verify_hostname", "app.test"), ("-verify_hostname", "web.app.test"),
                                   ("-verify_ip", "127.0.0.1"), ("-verify_ip", "::1")]:
                    run("openssl", "verify", "-purpose", "sslserver", flag, name, "-CAfile", "rsa.pem", pem=leaf)

    def test_atomicity_and_cache(self) -> None:
        with self.peer() as peer:
            dest = self.probe(peer.url)
            self.probe(peer.url, directory=dest, OFFLINE="1", expected="3 true")
            self.assertEqual(len(peer.requests), 1)
            path = dest / "artifact"
            path.write_bytes(b"old")
            self.probe(peer.url, directory=dest, OFFLINE="1", expected="DownloadOfflineError Failure.Offline")
            self.probe(peer.url, "0" * 64, "DownloadChecksumError Failure.Checksum", directory=dest)
            self.probe(peer.url, directory=dest, SIZE="2", expected="DownloadSizeMismatchError Failure.SizeMismatch")
            self.probe(peer.url + "/truncate", directory=dest, expected="DownloadFetchError Failure.ConnectionReset")
            self.assertEqual(path.read_bytes(), b"old")
            path.unlink()
            path.symlink_to(self.root / "root.pem")
            self.probe(peer.url + "/chunked", directory=dest)
            self.assertFalse(path.is_symlink())
            self.assertEqual(path.read_bytes(), b"abc")

    def test_redirect_and_post(self) -> None:
        with self.peer() as peer:
            self.probe(peer.url + "/same", "stream", "200 3", AUTH=SECRET, POST="1")
            self.assertEqual(peer.requests[0][2], b"abc")
            self.assertEqual(peer.requests[1][0], "GET /ok HTTP/1.1")
            self.assertEqual(peer.requests[1][1]["Authorization"], SECRET)
            self.probe(peer.url + "/other", AUTH=SECRET)
            for key in ("Authorization", "Cookie", "Proxy-Authorization"):
                self.assertNotIn(key, peer.requests[-1][1])
            self.assertNotIn("Proxy-Authorization", peer.requests[0][1])
            for path, failure in [("/down", "Downgrade"), ("/loop", "RedirectLoop"), ("/creds", "RedirectForbidden")]:
                self.probe(peer.url + path, expected=f"DownloadFetchError Failure.{failure}")

    def test_proxy(self) -> None:
        with self.peer(proxy=True) as proxy, self.peer() as direct:
            addr = f"127.0.0.1:{proxy.server_address[1]}"
            self.probe("https://mirror.test/ok", HTTPS_PROXY=f"http://test:{SECRET}@{addr}")
            self.assertEqual(proxy.requests[0][0], "CONNECT mirror.test:443 HTTP/1.1")
            self.assertIn("Proxy-Authorization", proxy.requests[0][1])
            self.assertNotIn("Proxy-Authorization", proxy.requests[1][1])
            self.probe("https://mirror.test/local", HTTPS_PROXY=addr, expected="DownloadFetchError Failure.Loopback")
            self.probe(direct.url, HTTPS_PROXY=addr)
            self.probe("https://mirror.test/ok", HTTPS_PROXY=addr, NO_PROXY="mirror.test",
                       expected="DownloadFetchError Failure.HostNotFound")
            self.assertEqual(len(proxy.requests), 4)
            self.assertEqual(len(direct.requests), 1)

    def test_timeout_and_cancel(self) -> None:
        with self.peer() as peer:
            self.probe(peer.url + "/idle", IDLE="100", expected="DownloadFetchError Failure.Timeout")
            self.probe(peer.url + "/stall", DEADLINE="200", expected="DownloadFetchError Failure.Timeout")
            self.probe(peer.url + "/stall", HEADERS="200", expected="DownloadFetchError Failure.Timeout")
        reader, writer = socket.socketpair()
        with self.peer() as peer, reader, writer:
            with subprocess.Popen([self.client, peer.url + "/stall", self.root, ABC],
                                  env={"ROOT": str(self.root / "root.pem"), "CANCEL": str(reader.fileno() + 1)},
                                  pass_fds=(reader.fileno(),), stdout=subprocess.PIPE) as proc:
                self.assertTrue(peer.stall.wait(3))
                writer.sendall(b"x")
                self.assertEqual(proc.communicate(timeout=3)[0], b"DownloadFetchError Failure.Cancelled\n")

    def test_request_guards(self) -> None:
        with self.peer() as peer:
            self.probe(peer.url, AUTH=f"{SECRET}\r\nInjected: yes", expected="DownloadFetchError Failure.InvalidRequest")
            self.probe(peer.url, NAME="../escape", expected="DownloadSourceForbiddenError Failure.DestinationEscape")
            self.probe(peer.url.replace("//", f"//user:{SECRET}@"), expected="DownloadSourceForbiddenError Failure.SourceForbidden")
            self.probe(peer.url.replace("https:", "http:"), expected="DownloadSourceForbiddenError Failure.SourceForbidden")
            self.assertFalse(peer.requests)

    def test_retry(self) -> None:
        with self.peer() as peer:
            self.probe(peer.url + "/retry", RETRY="1")
            self.assertEqual(len(peer.requests), 2)

    def test_compression_and_plain_http(self) -> None:
        with self.peer() as peer:
            payload = b"abc" * 100000
            dest = self.probe(peer.url + "/gzip", hashlib.sha256(payload).hexdigest(), "300000 false")
            self.assertEqual((dest / "artifact").read_bytes(), payload)
        with self.peer("") as peer:
            self.probe(peer.url + "/chunked", "stream", "200 3")


if __name__ == "__main__":
    unittest.main()
