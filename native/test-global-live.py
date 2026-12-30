#!/usr/bin/env python3
"""Stopping and destroying a global app whose record is gone says the same as the reference.

  test-global-live.py NATIVE REFERENCE ENGINE_HOME

ENGINE_HOME is a disposable engine this command powers on and off. The reference makes every starting state.
Give it free ports with `router.httpPort` and `router.httpsPort` when other engines on the host hold the usual ones.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

native, reference, home = (Path(value).resolve() for value in sys.argv[1:4])
DATA = home / ".local/share/lando"
STATE = DATA / "plugin-state/@lando/provider-lando"
ENV = ["env", "-i", f"HOME={home}", "PATH=/usr/bin:/bin:/usr/sbin:/sbin", f"XDG_RUNTIME_DIR=/run/user/{os.getuid()}",
       "LANDO_TELEMETRY=0", "TERM=dumb", "LANG=C.UTF-8"]
STOP, POWEROFF, DESTROY = ["global:stop"], ["poweroff"], ["global:destroy", "--yes"]
# name -> (commands before the record goes, whether the resource notes go too, the commands compared)
CASES = {
    "running": ([], False, [STOP, STOP, POWEROFF, STOP, POWEROFF, DESTROY]),
    "running, no notes": ([], True, [STOP, STOP, POWEROFF, STOP, POWEROFF, DESTROY]),
    "poweroff while running": ([], False, [POWEROFF]),
    "stopped": ([STOP], False, [DESTROY]),
    "powered off": ([POWEROFF], False, [DESTROY]),
    "powered off, no notes": ([POWEROFF], True, [DESTROY]),
}


def run(program, words):
    done = subprocess.run([*ENV, str(program), *words, "--format", "json"], cwd=home, stdin=subprocess.DEVNULL, capture_output=True, text=True)
    lines = done.stdout.strip().splitlines()
    if not lines:
        raise RuntimeError(f"{program} {' '.join(words)}: exit {done.returncode}, no result\n{done.stderr[-1500:]}")
    return done.returncode, json.loads(lines[-1])


def comparable(outcome):
    """Without what differs between two runs of one program: ids, times, pids, and how a process took its signal."""
    text = json.dumps(outcome, sort_keys=True)
    text = re.sub(r"\b[0-9a-f]{64}\b", "ID", text)
    return re.sub(r'"(elapsedMs|pid|exitCode)": \d+', r'"\1": N', text)


def results(program, before, forget_notes, commands):
    for words in (DESTROY, ["global:start"], *before):
        code, found = run(reference, words)
        if code:
            raise RuntimeError(f"setup {' '.join(words)}: {found}")
    (STATE / "applied-plans/global.json").unlink()
    if forget_notes:
        for notes in (STATE / "resource-ownership").glob("*.json"):
            if str(DATA / "global") in notes.read_text():
                notes.unlink()
    return [comparable(run(program, words)) for words in commands]


failures = 0
for name, case in CASES.items():
    expected, actual = results(reference, *case), results(native, *case)
    for words, want, got in zip(case[2], expected, actual):
        same = want == got
        failures += not same
        print("equal " if same else "WRONG ", f"{name}: {' '.join(words)}", "" if same else f"\n  want {want}\n  got  {got}", flush=True)
run(reference, DESTROY)
run(reference, POWEROFF)
sys.exit(failures > 0)
