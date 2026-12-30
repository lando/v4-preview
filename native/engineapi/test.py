"""Process-level tests for engineapi against a scripted Unix-socket engine."""
import os
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import resource
from pathlib import Path

from test_connect import connect_budget_checks

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent


class Server:
    def __init__(self):
        self.dir = tempfile.TemporaryDirectory(dir="/tmp")
        self.path = os.path.join(self.dir.name, "s.sock")
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.bind(self.path)
        self.sock.listen(16)
        self.inject_received = []
        self.stop = False
        self.thread = threading.Thread(target=self.loop, daemon=True)
        self.thread.start()

    def loop(self):
        while not self.stop:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self.handle, args=(c,), daemon=True).start()

    def read_head(self, c, prefix=b""):
        data = prefix
        while b"\r\n\r\n" not in data:
            chunk = c.recv(4096)
            if not chunk:
                return None, b""
            data += chunk
        head, rest = data.split(b"\r\n\r\n", 1)
        return head, rest

    def read_body(self, c, head, rest):
        lines = head.split(b"\r\n")
        headers = {}
        for line in lines[1:]:
            if b":" in line:
                k, v = line.split(b":", 1)
                headers[k.strip().lower()] = v.strip()
        total = 0
        if b"transfer-encoding" in headers and b"chunked" in headers[b"transfer-encoding"].lower():
            buf = rest
            while True:
                while b"\r\n" not in buf:
                    more = c.recv(65536)
                    if not more:
                        return total
                    buf += more
                line, buf = buf.split(b"\r\n", 1)
                size = int(line.split(b";")[0].strip(), 16)
                if size == 0:
                    return total
                need = size + 2
                while len(buf) < need:
                    more = c.recv(65536)
                    if not more:
                        return total
                    buf += more
                buf = buf[need:]
                total += size
        length = int(headers.get(b"content-length", b"0"))
        got = len(rest)
        while got < length:
            more = c.recv(65536)
            if not more:
                break
            got += len(more)
        return got

    def handle(self, c):
        data = b""
        while not data.endswith(b"\r\n"):
            more = c.recv(1)
            if not more:
                c.close()
                return
            data += more
        first_line = data.split(b"\r\n", 1)[0].decode()
        if first_line.endswith(" /reset HTTP/1.1"):
            # Leave the remaining request header bytes unread so close() resets
            # the client's next read.
            c.sendall(b"HTTP/1.1 200 OK\r\n\r\npartial")
            c.close()
            return
        rest_head, rest = self.read_head(c, prefix=data)
        if rest_head is None:
            c.close()
            return
        head = rest_head
        if head is None:
            c.close()
            return
        line = head.split(b"\r\n", 1)[0].decode()
        path = line.split(" ")[1]
        try:
            if path == "/idle":
                c.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n")
                time.sleep(1.0)
                c.sendall(b"5\r\nworld\r\n0\r\n\r\n")
            elif path == "/hang":
                c.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n")
                time.sleep(8.0)
            elif path == "/badlen":
                c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: banana\r\n\r\nabc")
            elif path == "/conflict":
                c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nContent-Length: 5\r\n\r\nabcde")
            elif path == "/te-cl":
                c.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 3\r\n\r\n0\r\n\r\n")
            elif path == "/short":
                c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc")
            elif path in ("/upload", "/upload-chunked"):
                total = self.read_body(c, head, rest)
                body = f"got={total}".encode()
                c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body)
            elif path == "/early":
                body = b"too big guy"
                c.sendall(b"HTTP/1.1 413 Payload Too Large\r\nContent-Length: "
                          + str(len(body)).encode() + b"\r\n\r\ntoo big guy")
                c.shutdown(socket.SHUT_RD)
                try:
                    while c.recv(65536):
                        pass
                except OSError:
                    pass
            else:
                self.inject_received.append(head + b"\r\n\r\n" + rest)
                c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
        except OSError:
            pass
        finally:
            try:
                c.close()
            except OSError:
                pass


def run(probe, args, pass_fds=(), timeout=20):
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    start = time.monotonic()
    proc = subprocess.run([str(probe)] + args, capture_output=True, text=True,
                          timeout=timeout, pass_fds=pass_fds)
    elapsed = time.monotonic() - start
    after = resource.getrusage(resource.RUSAGE_CHILDREN)
    cpu = (after.ru_utime - before.ru_utime) + (after.ru_stime - before.ru_stime)
    return proc.returncode, proc.stdout.strip(), proc.stderr.strip(), elapsed, cpu


def main():
    blood = ROOT / ".local/blood/blood"
    if not blood.exists():
        print("missing .local/blood/blood; run setup.sh first", file=sys.stderr)
        return 2
    build = tempfile.TemporaryDirectory(dir="/tmp")
    probe = Path(build.name) / "engineapi_probe"
    subprocess.run([str(blood), "--frozen", "build", "engineapi_probe.main", "--release", "-o", str(probe)],
                   cwd=ROOT, check=True)
    server = Server()
    passed = 0
    failed = 0

    def check(name, ok, detail=""):
        nonlocal passed, failed
        if ok:
            passed += 1
            print(f"PASS {name} {detail}".rstrip())
        else:
            failed += 1
            print(f"FAIL {name} {detail}".rstrip())

    sock = server.path
    for name, ok, detail in connect_budget_checks(probe):
        check(name, ok, detail)

    rc, out, err, elapsed, cpu = run(probe, ["request", sock, "/ok"])
    check("request", rc == 0 and out == "status=200 body=ok", f"{rc} {out} {err}")

    rc, out, err, elapsed, cpu = run(probe, ["stream", sock, "/idle", "3000"])
    check("idle stream completes with low CPU",
          rc == 0 and "end total=10" in err and elapsed >= 0.9 and elapsed < 2.5 and cpu < 0.25,
          f"rc={rc} out={out} err={err} elapsed={elapsed:.2f} cpu={cpu:.3f}")

    rc, out, err, elapsed, cpu = run(probe, ["stream", sock, "/hang", "400"])
    check("deadline interrupts idle stream",
          rc == 1 and "Timeout" in err and elapsed < 1.5,
          f"rc={rc} err={err} elapsed={elapsed:.2f}")

    left, right = socket.socketpair()
    cancel_fd = left.fileno()

    def trigger():
        time.sleep(0.3)
        right.send(b"x")

    trigger_thread = threading.Thread(target=trigger, daemon=True)
    trigger_thread.start()
    rc, out, err, elapsed, cpu = run(probe, ["stream", sock, "/hang", "0", str(cancel_fd)],
                                     pass_fds=(cancel_fd,))
    left.close()
    right.close()
    check("cancel_fd interrupts idle stream",
          rc == 1 and "Cancelled" in err and elapsed < 2.0,
          f"rc={rc} err={err} elapsed={elapsed:.2f}")

    for name in ["badlen", "conflict", "te-cl", "short"]:
        rc, out, err, elapsed, cpu = run(probe, ["stream", sock, "/" + name, "3000"])
        check(f"reject {name}", rc == 1 and "Protocol" in err, f"rc={rc} err={err}")

    rc, out, err, elapsed, cpu = run(probe, ["stream", sock, "/reset", "3000"])
    check("reset fails as Closed", rc == 1 and "Closed" in err and "end" not in out,
          f"rc={rc} out={out} err={err}")

    for mode in ["1024", "chunked"]:
        rc, out, err, elapsed, cpu = run(probe, ["upload", sock, "/upload" if mode == "1024" else "/upload-chunked",
                                                 mode if mode == "chunked" else "length", "4", "1024"])
        check(f"upload {mode}", rc == 0 and out == "status=200 body=got=4096", f"rc={rc} out={out} err={err}")

    rc, out, err, elapsed, cpu = run(probe, ["upload", sock, "/early", "length", "16", "65536"])
    check("early response returned during upload",
          rc == 0 and out == "status=413 body=too big guy", f"rc={rc} out={out} err={err}")

    server.inject_received.clear()
    for which in ["path", "header-name", "header-value", "content-type"]:
        rc, out, err, elapsed, cpu = run(probe, ["inject", sock, which])
        check(f"reject injection {which}", rc == 0 and "InvalidRequest" in err, f"rc={rc} err={err}")
    check("invalid requests never reached the socket", not server.inject_received,
          repr(server.inject_received))

    server.stop = True
    try:
        server.sock.close()
    except OSError:
        pass
    server.dir.cleanup()
    build.cleanup()
    print(f"engineapi process tests: {passed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
