"""Black-box Linux probes with disposable pipes, empty environment and PTYs."""

import errno
import json
import os
from pathlib import Path
import pty
import statistics
import subprocess
import sys
import time
import tty

binary = sys.argv[1]
source = Path(__file__).with_name("reference.ts")
reference = json.loads(subprocess.check_output(["bun", source]))
checks = 0


def run(*args, env=None, status=0, terminal=None):
    global checks
    streams = dict(stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if terminal:
        master, slave = pty.openpty()
        tty.setraw(slave)
        streams[terminal] = slave
    result = subprocess.run([binary, *args], env=env or {}, timeout=3, **streams)
    if terminal:
        os.close(slave)
        data = bytearray()
        try:
            while chunk := os.read(master, 4096):
                data.extend(chunk)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
        finally:
            os.close(master)
        setattr(result, terminal, bytes(data))
    assert result.returncode == status, (args, result)
    checks += 1
    return result.stdout.decode(), result.stderr.decode()


def policy(*args, **kwargs):
    out, err = run("policy", *args, **kwargs)
    assert not err
    return json.loads(out)


for case in reference["help"]:
    width = case.get("width")
    mode = "always" if case["styled"] else "never"
    actual = run("help", "--color=" + mode, env={"COLUMNS": str(width or 12)},
                 terminal="stdout" if width else None)
    assert actual == (case["text"] + "\n", ""), (case, actual)

for renderer, expected in reference["routes"].items():
    out, err = run("routes", "--renderer=" + renderer)
    assert not err
    routes = [json.loads(line) for line in out.splitlines()]
    for route in routes:
        if not route["serialization"]:
            del route["serialization"]
    assert routes == expected, renderer

plain = reference["help"][0]["text"] + "\n"
assert run("document") == (reference["document"] + "\n", "")
assert run("help", "--color=always", "--renderer=plain") == (plain, "")
assert run("help", env={"TERM": "dumb", "FORCE_COLOR": "1"}) == (plain, "")
assert run("help", env={"NO_COLOR": "0", "CLICOLOR_FORCE": "1"}) == (plain, "")
assert policy("--color=auto", env={"LANDO_COLOR": "never", "FORCE_COLOR": "1"})["color"] == "always"
assert policy("--color=never", terminal="stderr")["stderr"] == {"styled": True, "color": False}
assert policy("--debug", env={"LANDO_LOG_LEVEL": "warn"})["level"] == "debug"
assert policy("--debug", "--log-level=none")["level"] == "none"
assert policy("--verbose")["renderer"] == "verbose"
assert policy("--verbose", "--renderer=plain")["renderer"] == "plain"
assert not policy("--yes")["interactive"]
assert policy("--interactive", "--no-interactive")["interactive"]
assert policy(terminal="stdin")["interactive"]
assert not policy("--no-interactive", terminal="stdin")["interactive"]
assert run("interrupt", status=130) == ("", "")
assert run("interrupt", terminal="stderr", status=130) == ("", "\n")
assert run("log", "--log-level=none") == ("", "")
assert run("log", "--log-level=warn") == ("", "")
assert run("log", "--log-level=info") == ("",
    '{"message":"record-marker","level":"INFO","timestamp":"2025-01-03T14:28:57.508Z",'
    '"annotations":{},"spans":{},"fiberId":"#1"}\n')
assert run("chunk", "--color=always") == (
    '{"_tag":"stderr","chunk":"line\\n\\"quoted\\" ✓","service":"web","source":"app"}\n', "")
assert run("failure", status=1) == ("",
    "No such command.\n  ↳ Run lando --help.\ncode: UsageError\ncommandId: cli:unknown\nflag: --x\n")
assert run("failure-json", status=1) == ("",
    '{"_tag":"message.error","code":"UsageError","commandId":"cli:unknown","body":"No such command.",'
    '"remediation":"Run lando --help.","logsDir":"Unavailable","cacheDir":"Unavailable","flag":"--x",'
    '"timestamp":"2025-01-03T14:28:57.508Z"}\n')
out, err = run("policy", env={"LANDO_COLOR": "invalid"}, status=2)
assert not out and json.loads(err) == {
    "_tag": "ColorSelectionError", "source": "env", "value": "invalid",
    "message": 'Unsupported color value "invalid" from env. Allowed: auto, always, never.',
    "remediation": "Use --color=<value> or LANDO_COLOR=<value> where <value> is one of: auto, always, never.",
}, err
out, err = run("policy", "--color=", "--renderer=", "--log-level=", status=2)
assert not out and json.loads(err)["_tag"] == "LogLevelSelectionError"
for flag in ["color", "renderer", "log-level"]:
    out, err = run("policy", f"--{flag}=bad", f"--{flag}=", status=2)
    assert not out and json.loads(err)["value"] == "bad"
assert policy("--color=always", "--color=never")["color"] == "never"
assert subprocess.check_output([binary, "binary"], env={}) == bytes([0, 255, 10])
read_fd, write_fd = os.pipe()
os.close(read_fd)
with os.fdopen(write_fd, "wb") as closed_pipe:
    broken = subprocess.run([binary, "help"], env={}, stdout=closed_pipe, stderr=subprocess.PIPE)
assert broken.returncode == 141 and broken.stderr == b"", broken
print(f"{checks} process cases plus raw bytes and broken pipe passed, including 320 route and 16 help comparisons")

samples = []
for _ in range(50):
    start = time.perf_counter_ns()
    result = subprocess.run([binary, "help"], env={}, capture_output=True, check=True)
    samples.append((time.perf_counter_ns() - start) / 1e6)
    assert result.stdout.decode() == plain and not result.stderr
print(f"50 help launches including Python spawn, warm filesystem, median {statistics.median(samples):.3f} ms")
