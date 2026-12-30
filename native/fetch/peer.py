"""Loopback origin and CONNECT proxy shared by fetch and acquisition probes."""
from __future__ import annotations

import gzip
import http.client
import socket
import socketserver
import ssl
import threading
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
                    "/loop": "/loop", "/same": "/ok",
                    "/other": peer.url.replace("localhost", "127.0.0.1") + "/ok",
                    "/down": "http://localhost/", "/local": peer.url,
                    "/creds": f"https://user:{SECRET}@localhost/",
                }
                payload = peer.routes.get(path, peer.payload)
                if payload is not None:
                    conn.sendall(f"HTTP/1.1 200 OK\r\nContent-Length: {len(payload)}\r\n\r\n".encode())
                    conn.sendall(payload)
                elif path in redirects:
                    conn.sendall(f"HTTP/1.1 302 Found\r\nLocation: {redirects[path]}\r\nContent-Length: 0\r\n\r\n".encode())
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
                elif path == "/gzip":
                    payload = gzip.compress(b"abc" * 100000)
                    conn.sendall(f"HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {len(payload)}\r\n\r\n".encode() + payload)
                else:
                    conn.sendall(OK)
        except (ssl.SSLError, ConnectionError):
            pass  # Deliberately rejected certificates and cancelled requests.
