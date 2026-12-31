"""Loopback origin and CONNECT proxy shared by fetch and acquisition probes."""
from __future__ import annotations

import gzip
import http.client
import socket
import socketserver
import ssl
import threading
from collections.abc import Callable
from typing import Final

SECRET: Final = "test-private-data"
OK: Final = b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabc"


class Peer(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, context: ssl.SSLContext | None, proxy: bool) -> None:
        super().__init__(("127.0.0.1", 0), Handler)
        self.context = context
        self.proxy = proxy
        self.requests: list[tuple[str, http.client.HTTPMessage, bytes]] = []
        self.payload: bytes | None = None
        self.routes: dict[str, bytes] = {}
        self.statuses: dict[str, int] = {}
        self.upload: Callable[[bytes], bytes] | None = None
        self.sni: list[str | None] = []
        self.alpn: list[str | None] = []
        self.stall = threading.Event()
        self.release = threading.Event()
        scheme = "https" if context else "http"
        self.url = f"{scheme}://localhost:{self.server_address[1]}"


class Handler(socketserver.BaseRequestHandler):
    def read(self, conn: socket.socket, peer: Peer) -> str:
        with conn.makefile("rb") as stream:
            line = stream.readline().decode().strip()
            headers = http.client.parse_headers(stream)
            body = stream.read(int(headers.get("content-length", "0")))
        peer.requests.append((line, headers, body))
        return line

    def handle(self) -> None:
        conn = self.request
        peer = self.server
        assert isinstance(peer, Peer) and isinstance(conn, socket.socket)
        conn.settimeout(5)
        try:
            if peer.proxy:
                self.read(conn, peer)
                conn.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
            if peer.context:
                conn = peer.context.wrap_socket(conn, server_side=True)
                peer.alpn.append(conn.selected_alpn_protocol())
            with conn:
                line = self.read(conn, peer)
                if not line:
                    return
                path = line.split()[1]
                redirects = {
                    "/loop": "/loop", "/same": "/ok", "/replay": "/ok",
                    "/other": peer.url.replace("localhost", "127.0.0.1") + "/ok",
                    "/down": "http://localhost/", "/local": peer.url,
                    "/creds": f"https://user:{SECRET}@localhost/",
                }
                payload = peer.routes.get(path, peer.payload)
                if peer.upload and path.endswith("/git-upload-pack"):
                    payload = peer.upload(peer.requests[-1][2])
                if path.startswith("/private.git/"):
                    conn.sendall(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")
                elif path in peer.statuses:
                    conn.sendall(f"HTTP/1.1 {peer.statuses[path]} Status\r\nContent-Length: 0\r\n\r\n".encode())
                elif payload is not None:
                    conn.sendall(f"HTTP/1.1 200 OK\r\nContent-Length: {len(payload)}\r\n\r\n".encode())
                    conn.sendall(payload)
                elif path in redirects:
                    code = 307 if path == "/replay" else 302
                    conn.sendall(f"HTTP/1.1 {code} Redirect\r\nLocation: {redirects[path]}\r\nContent-Length: 0\r\n\r\n".encode())
                elif path == "/retry" and len(peer.requests) < 2:
                    conn.sendall(b"HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n")
                elif path in ("/idle", "/stall"):
                    if path == "/idle":
                        conn.sendall(OK[:-1])
                    peer.stall.set()
                    peer.release.wait(5)
                elif path == "/truncate":
                    conn.sendall(OK[:-1])
                elif path == "/chunked":
                    conn.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n2\r\nbc\r\n0\r\n\r\n")
                elif path in ("/gzip", "/zstd", "/short-gzip"):
                    # One 100,000-byte Zstandard RLE block, larger than a sink chunk.
                    if path == "/zstd":
                        payload = bytes.fromhex("28 b5 2f fd a0 a0 86 01 00 03 35 0c 61")
                        coding = "zstd"
                    else:
                        payload = gzip.compress(b"abc" * 100000)
                        if path == "/short-gzip":
                            payload = payload[:-1]
                        coding = "gzip"
                    head = f"HTTP/1.1 200 OK\r\nContent-Encoding: {coding}\r\nContent-Length: {len(payload)}\r\n\r\n"
                    conn.sendall(head.encode() + payload)
                else:
                    conn.sendall(OK)
        except (ssl.SSLError, ConnectionError):
            pass  # Deliberately rejected certificates and cancelled requests.
