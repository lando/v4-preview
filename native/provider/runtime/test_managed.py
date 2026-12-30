"""Wire-level checks for a managed Unix endpoint and its launch record."""

import json
import os
import select
import socket
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path


def recv_request(conn: socket.socket) -> str:
    """Collect only the request line; closing an identity-only probe is normal."""
    data = b""
    while b"\r\n\r\n" not in data:
        part = conn.recv(4096)
        if not part:
            return ""
        data += part
    return data.split(b"\r\n", 1)[0].decode()


def serve(plan_path: Path, scenario: str) -> None:
    plan = json.loads(plan_path.read_text())
    identity = plan["identity"]
    socket_path = Path(identity["dataRoot"]) / "runtime/run/podman.sock"
    trace = plan_path.with_name("requests")
    labels = {
        "dev.lando.app": plan["id"],
        "dev.lando.app-root": plan["root"],
        "dev.lando.data-root": identity["dataRoot"],
        "dev.lando.service": "web",
    }
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(str(socket_path))
        server.listen()
        print("ready", flush=True)
        while True:
            with server.accept()[0] as conn:
                request = recv_request(conn)
                if not request:
                    continue
                with trace.open("a") as log:
                    print(request, file=log)
                method, path, _ = request.split()
                if method == "GET" and path.startswith("/v6.0.0/containers/") and path.endswith("/json"):
                    if scenario == "replace-socket":
                        socket_path.rename(socket_path.with_suffix(".old"))
                        server.close()
                        with socket.socket(socket.AF_UNIX) as replacement:
                            replacement.bind(str(socket_path))
                            replacement.listen()
                            send_inspect(conn, labels)
                            with replacement.accept()[0] as replacement_conn:
                                unexpected = recv_request(replacement_conn)
                                if unexpected:
                                    with trace.open("a") as log:
                                        print(unexpected, file=log)
                        return
                    if scenario == "restart":
                        print("inspected", flush=True)
                        if sys.stdin.readline() != "release\n":
                            return
                    send_inspect(conn, labels)
                    if scenario == "restart":
                        return
                elif method == "POST" and path == "/v6.0.0/containers/cid/stop":
                    conn.sendall(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                else:
                    conn.sendall(b"HTTP/1.1 418 Unexpected\r\nContent-Length: 0\r\n\r\n")


def send_inspect(conn, labels) -> None:
    payload = json.dumps({"Id": "cid", "Config": {"Labels": labels},
                          "State": {"Status": "running", "Running": True}}).encode()
    conn.sendall(f"HTTP/1.1 200 OK\r\nContent-Length: {len(payload)}\r\n\r\n".encode() + payload)


def await_line(proc: subprocess.Popen[str], value: str) -> None:
    assert proc.stdout is not None
    ready, _, _ = select.select([proc.stdout], [], [], 10)
    assert ready and proc.stdout.readline().strip() == value, f"engine did not send {value}"


@contextmanager
def spawned(argv):
    with subprocess.Popen(argv, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as peer:
        try:
            await_line(peer, "ready")
            yield peer
        finally:
            peer.terminate()
            peer.wait(timeout=5)


def run_managed_checks(probe, load_plan, check) -> None:
    for scenario in ("unchanged", "replace-socket", "restart", "foreign"):
        with tempfile.TemporaryDirectory(prefix="lps-", dir="/tmp") as root:
            plan = load_plan(root)
            plan_path = Path(root) / "plan.json"
            plan_path.write_text(json.dumps(plan))
            runtime = Path(plan["identity"]["dataRoot"]) / "runtime"
            run = runtime / "run"
            run.mkdir(parents=True)
            bin_dir = runtime / "bin"
            bin_dir.mkdir()
            podman = bin_dir / "podman"
            podman.symlink_to(sys.executable)
            endpoint = run / "podman.sock"
            command = [str(Path(__file__).resolve()), str(plan_path), scenario, "--root", str(runtime / "storage"),
                       "--runroot", str(run), "--config", str(runtime / "config"),
                       "system", "service", "--time=0", f"unix://{endpoint}"]
            interpreter = sys.executable if scenario == "foreign" else str(podman)

            def record(pid: int) -> None:
                (run / "podman.pid").write_text(str(pid))
                (run / "podman.pid.launch.json").write_text(json.dumps({"pid": pid}))

            argv = [str(probe), str(plan_path), str(endpoint), "stop"]
            with spawned([interpreter, *command]) as peer:
                record(peer.pid)
                if scenario == "restart":
                    with subprocess.Popen(argv, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as cli:
                        await_line(peer, "inspected")
                        endpoint.rename(endpoint.with_suffix(".old"))
                        with spawned([str(podman), *command]) as replacement:
                            record(replacement.pid)
                            assert peer.stdin is not None
                            peer.stdin.write("release\n")
                            peer.stdin.flush()
                            _, err = cli.communicate(timeout=10)
                            code = cli.returncode
                else:
                    result = subprocess.run(argv, capture_output=True, text=True, timeout=10)
                    code, err = result.returncode, result.stderr
                trace = plan_path.with_name("requests")
                requests = trace.read_text().splitlines() if trace.exists() else []
                mutations = [request for request in requests if request.startswith("POST ")]
                stable = scenario == "unchanged"
                check(f"managed mutation with {scenario} engine",
                      code == (0 if stable else 1)
                      and mutations == (["POST /v6.0.0/containers/cid/stop HTTP/1.1"] if stable else [])
                      and not any("/info " in request or "/version " in request for request in requests),
                      f"rc={code} mutations={mutations} error={err.strip()[:140]}")


if __name__ == "__main__":
    serve(Path(sys.argv[1]), sys.argv[2])
