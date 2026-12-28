"""Exercise the release host through argv in an empty disposable directory."""
import gzip
import json
from pathlib import Path
import statistics
import subprocess
import sys
import time

import pack
import project

EXE = Path(sys.argv[1])
COUNT = 0


def run(*argv, code=0, out="", err="", binary=EXE):
    global COUNT
    p = subprocess.run([binary, *argv], cwd=EXE.parent, env={}, capture_output=True, timeout=5)
    actual = (p.returncode, p.stdout, p.stderr)
    expected = (code, out.encode(), err.encode())
    if actual != expected:
        raise AssertionError((argv[0], actual, expected))
    COUNT += 1


def wire(data):
    return json.dumps(data, separators=(",", ":"))


def reject(data, tag="InvalidPackage"):
    run("inspect", data if isinstance(data, str) else wire(data), code=2, err=f"Refusal.{tag}\n")


if Path("approved.blood").read_text() != pack.package_source(pack.APPROVED):
    raise SystemExit("Package drift. Review inputs and run python3 pack.py.")
run("demo:greet", "Ada", code=2, err="CommandRefused: use demo:greet\n", binary=EXE.with_name("shipping"))
if Path("inventory.blood").read_text() != project.source():
    raise SystemExit("Inventory drift. Review inputs and run python3 project.py.")
catalog = project.project()
run("catalog", out=wire(catalog) + "\n")
run("catalog", out=wire(catalog) + "\n", binary=EXE.with_name("shipping"))
for plugin in catalog:
    for command in plugin["commands"]:
        run(command["id"], code=2, err="CommandRefused: use demo:greet\n")
for name in ("Ada", "b" * 32):
    run("demo:greet", name, out='{"api":1,"message":"Hello, ' + name + '!"}\n')
for name in ("", "Ada!", "é", "Ada\n", "z" * 33):
    run("demo:greet", name, code=2, err="InvalidName: use 1-32 ASCII letters\n")
for argv in ([], ["demo:greet"], ["demo:greet", "Ada", "Bob"]):
    run(*argv, code=2, err="Usage: demo:greet NAME\n")
run("demo:unknown", "Ada", code=2, err="CommandRefused: use demo:greet\n")
run("demo:about", out='{"api":1,"message":"Lando SDK"}\n')
row = dict(id="sample:show", summary="Show.", prefix="Sample", argument="none", suffix="")
pkg = dict(api=1, name="sample", capabilities=[], commands=[row])
run("inspect", wire(pkg), out=wire(pkg) + "\n")
run(row["id"], code=2, err="CommandRefused: use demo:greet\n")
for value in ("", "null", "[", "{" * 16385, wire(pkg) + " ", '{"api":1,' + wire(pkg)[1:]):
    reject(value)
reject(dict(pkg, api=4), "UnsupportedApi")
reject(dict(pkg, capabilities=["process"]), "CapabilityDenied")
reject(dict(pkg, entry="./index.js"))
reject(dict(pkg, name="@lando/sql"))
reject(dict(pkg, commands=[]))
reject(dict(pkg, commands=[row, row]), "DuplicateCommand")
reject(dict(pkg, commands=[row] * 17))
for key in ("plugin", "global", "scratch", "meta:plugin", "meta:global", "apps:scratch"):
    reject(dict(pkg, commands=[dict(row, id=key + ":list")]), "ReservedCommand")
for key in ("notcanonical", "Upper:case", "a:", "a::b", "a:0", "a:" + "b" * 95):
    reject(dict(pkg, commands=[dict(row, id=key)]))
for patch in (dict(summary=" "), dict(summary="x" * 513), dict(prefix="x" * 257),
              dict(prefix="\x1b"), dict(suffix="\n"), dict(mcpAllowed=True), dict(module="x")):
    reject(dict(pkg, commands=[dict(row, **patch)]))
reject(dict(pkg, commands=[dict(row, argument="exec")]), "UnsupportedOperation")
print(f"{COUNT} exact release checks passed")
for binary in (EXE, EXE.with_name("shipping")):
    data = binary.read_bytes()
    print(f"{binary.name}: {len(data)} bytes, gzip-9 {len(gzip.compress(data, mtime=0))} bytes")
samples = []
for _ in range(50):
    start = time.perf_counter_ns()
    run("demo:greet", "Ada", out='{"api":1,"message":"Hello, Ada!"}\n')
    samples.append((time.perf_counter_ns() - start) / 1e6)
print(f"Fresh process, warm cache, n=50, Python wall ms p50={statistics.median(samples):.3f} p95={sorted(samples)[47]:.3f}")
