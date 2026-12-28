"""HTTP/1.1 over one anonymous, in-process Unix socket pair for synthetic tests."""
import http.client
import json
import os
import re
import secrets
import socket
import threading

_LIMIT = 48 * 1024
_SECONDS = 5
_METHODS = {"GET", "POST", "DELETE"}
_HOST = "fixture.invalid"


class _BoundHTTP(http.client.HTTPConnection):
    auto_open = 0

    def connect(self):
        raise RuntimeError("synthetic HTTP cannot reconnect")


def _validate(method, path):
    if method not in _METHODS or not re.fullmatch(r"/(?!/)[!-~]{0,8190}", path) or "#" in path:
        raise ValueError("invalid synthetic request target")


def _encode(value):
    if value is None:
        return b""
    data = json.dumps(value, allow_nan=False, separators=(",", ":")).encode()
    if len(data) > _LIMIT:
        raise ValueError("synthetic body too large")
    return data


def _decode(headers, stream):
    lengths = headers.get_all("Content-Length", [])
    if (headers.defects or "Transfer-Encoding" in headers or "Connection" in headers
            or len(lengths) != 1 or not re.fullmatch(r"0|[1-9][0-9]{0,6}", lengths[0])):
        raise ValueError("invalid synthetic HTTP framing")
    size = int(lengths[0])
    if size > _LIMIT:
        raise ValueError("synthetic body too large")
    data = stream.read(size)
    if len(data) != size:
        raise EOFError("short synthetic body")
    return json.loads(data.decode("utf-8")) if size else None


def _identity(sock):
    stat = os.fstat(sock.fileno())
    return sock.fileno(), stat.st_dev, stat.st_ino


class PeerWire:
    """A single-use context with one persistent HTTP connection and no endpoint input."""

    def __init__(self, handler):
        self._handler = handler
        self._token = secrets.token_hex(16)
        self._http = _BoundHTTP(_HOST)
        self._client, self._server = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        self._http.sock = self._client
        self._pair = (_identity(self._client), _identity(self._server))
        self._lock = threading.Lock()
        self._error = None
        self._closed = False
        self._thread = threading.Thread(target=self._serve, daemon=True)

    def _check(self):
        if self._closed or self._http.sock is not self._client or self._pair != (
                _identity(self._client), _identity(self._server)):
            raise RuntimeError("synthetic socket pair changed or closed")

    @property
    def endpoint(self):
        self._check()
        return self._token

    def __enter__(self):
        self._check()
        self._thread.start()
        return self

    def _interrupt(self):
        self._closed = True
        for sock in (self._client, self._server):
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def __exit__(self, kind, value, traceback):
        self._interrupt()
        self._thread.join(timeout=1)
        self._http.close()
        self._client.close()
        self._server.close()
        if kind is None:
            if self._error is not None:
                raise self._error
            if self._thread.is_alive():
                raise TimeoutError("synthetic HTTP handler did not stop")

    def _serve(self):
        try:
            with self._server.makefile("rb") as stream:
                while line := stream.readline(8256):
                    self._check()
                    method, path, version = line.decode("ascii").split(" ")
                    _validate(method, path)
                    if version != "HTTP/1.1\r\n":
                        raise ValueError("invalid synthetic request line")
                    headers = http.client.parse_headers(stream)
                    if headers.get_all("Host") != [_HOST] or any(
                        key.lower() not in {"host", "content-type", "content-length"} for key in headers
                    ):
                        raise ValueError("invalid synthetic request headers")
                    status, value = self._handler(method, path, _decode(headers, stream))
                    if type(status) is not int or not 200 <= status <= 599:
                        raise ValueError("invalid synthetic status")
                    data = _encode(value)
                    if status in (204, 304) and data:
                        raise ValueError("unexpected synthetic response body")
                    head = f"HTTP/1.1 {status} Fixture\r\n"
                    if status not in (204, 304):
                        head += f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\n"
                    head += "\r\n"
                    self._server.sendall(head.encode("ascii") + data)
        except BaseException as exc:
            if not self._closed:
                self._error = exc
                self._interrupt()

    def request(self, method, path, body=None):
        _validate(method, path)
        data = _encode(body)
        with self._lock:
            self._check()
            if not self._thread.is_alive():
                raise RuntimeError("synthetic HTTP context is not active")
            watchdog = threading.Timer(_SECONDS, self._interrupt)
            watchdog.start()
            try:
                self._http.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
                self._http.putheader("Host", _HOST)
                self._http.putheader("Content-Type", "application/json")
                self._http.putheader("Content-Length", str(len(data)))
                self._http.endheaders(data)
                with self._http.getresponse() as result:
                    if result.version != 11 or result.will_close:
                        raise ValueError("unexpected synthetic response framing")
                    if result.status in (204, 304):
                        if result.headers.defects or result.headers.keys():
                            raise ValueError("unexpected bodyless response headers")
                        payload = None
                    else:
                        payload = _decode(result.headers, result)
                    status = result.status
            except Exception:
                if self._error is not None:
                    error, self._error = self._error, None
                    raise error from None
                if self._closed:
                    raise TimeoutError("synthetic HTTP request timed out") from None
                self._interrupt()
                raise
            finally:
                watchdog.cancel()
                watchdog.join()
            if self._closed:
                raise TimeoutError("synthetic HTTP request timed out")
            return status, payload
