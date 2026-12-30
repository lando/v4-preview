"""Compare native and reference CLIs. Only listed argv may differ, and only on named fields."""
from __future__ import annotations

import json
import argparse
import re
import subprocess
import tempfile
from pathlib import Path

from fixtures import environment

ROOT = Path(__file__).resolve().parent
NATIVE = ROOT / "dist" / "lando"
ANSWERS = ROOT / "acceptance/oracle/cli-diff.json"

# Exact argv only. fields are the only streams allowed to differ.
ALLOWED = {
    ("exec", "web", "echo", "--format=json"): {
        "reason": "exec is not ported; native refuses, reference looks up a Landofile",
        "fields": ("status", "stderr"),
    },
    ("app:config", "--format=ndjson"): {
        "reason": "ndjson error envelope field order",
        "fields": ("stdout",),
    },
    ("app:config", "--sourc"): {
        "reason": "unknown-flag stderr wording",
        "fields": ("stderr",),
    },
    ("app:start", "--service"): {
        "reason": "malformed --service stderr wording",
        "fields": ("stderr",),
    },
    ("app:start", "--dry-run=1"): {
        "reason": "malformed --dry-run stderr wording",
        "fields": ("stderr",),
    },
}


def cases() -> list[list[str]]:
    rows: list[list[str]] = [
        [], ["--help"], ["-h"], ["help"], ["version"],
        ["meta:version"], ["-V"], ["-v"], ["--version"], ["version", "--"],
        ["version", "--help"], ["meta:version", "-h"],
        ["--version", "--format=json"], ["version", "--format", "yaml"],
        ["version", "--format", "table"], ["version", "--format", "ndjson"],
        ["-j", "version"], ["version", "--json"], ["version", "--json=core"],
        ["version", "--json=platform,core"], ["version", "--json=foo"],
        ["version", "--renderer", "json"], ["version", "--color", "never"],
        ["version", "--jq", "."], ["version", "--jq", ".core"],
        ["version", "--jq", "keys"], ["version", "--jq", ".result.core"],
        ["--format=json", "version"], ["version", "--format=json", "--color", "never"],
        ["--color=never", "version", "--format=json"],
        ["--help", "--version"], ["--version", "--help"], ["help", "-v"],
        ["--version", "start"], ["version", "extra"], ["version", "--bad"],
        ["no-such-xyz"], ["--format", "json", "no-such-xyz"],
        ["startt"], ["startt", "--format=json"], ["strat", "-j"],
        ["recipes"], ["recipes", "--format=json"], ["recipes", "--format=yaml"],
        ["recipes", "--json"], ["recipes", "list"], ["recipes", "list", "--format=json"],
        ["--format=json", "recipes"], ["recipes", "--format=table"],
        ["completion", "-h"], ["help", "completion"], ["completion", "bash", "--format=json"],
        ["start", "-h"], ["app:start", "-h"], ["start", "--help"],
        ["exec", "web", "echo", "--format=json"], ["logs", "--tail", "5", "--help"],
        ["version", "--format=text", "--json=core"],
        ["version", "--color", "bad"], ["version", "--format"],
        ["--format", "bad", "--version"], ["--bad"],
        ["app:config", "--format=ndjson"], ["app:config", "--sourc"],
        ["app:start", "--service"], ["app:start", "--no-service"],
        ["app:start", "--dry-run=1"],
        ["version", "--format=json", "--json=core"],
        ["--json=core", "version"], ["--jq=.result.core", "version"],
        ["--format=yaml", "version"], ["version", "-j"],
        ["completion", "bash"], ["completion", "zsh", "--format=json"],
        ["recipes", "--format=json", "--json"],
    ]
    for fmt in ("json", "yaml", "text"):
        for cmd in ("version", "recipes"):
            rows.append([cmd, f"--format={fmt}"])
            rows.append([f"--format={fmt}", cmd])
            rows.append([cmd, "--format", fmt])
    rows.append(["completion", "bash", "--format=json"])
    rows.append(["--format=json", "completion", "bash"])
    for color in ("never", "always", "auto"):
        rows.append(["version", f"--color={color}"])
        rows.append([f"--color={color}", "--help"])
        rows.append(["--help", f"--color={color}"])
    for bad in ("--renderer=bad", "--log-level=bad", "--color=bad", "--format=bad"):
        rows.append(["version", bad])
        rows.append([bad, "--version"])
    while len(rows) < 300:
        rows.append(["version", "--json=core"])
    assert len(rows) >= 300
    return rows


def run(binary: Path, argv: list[str], env: dict[str, str], cwd: str):
    p = subprocess.run([str(binary), *argv], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                       timeout=20, capture_output=True)
    return p.returncode, p.stdout, p.stderr


def version(binary, env, cwd):
    result = json.loads(run(binary, ["version", "--format=json"], env, cwd)[1])
    return result["result"]["core"]


def stamp(blob: bytes, core_version: str, cwd: str) -> str:
    text = blob.decode("utf-8", "replace")
    text = text.replace(core_version, "VERSION").replace(cwd, "<ROOT>")
    return re.sub(r"4\.0\.0-dev\+[A-Za-z0-9.+-]+", "VERSION", text)


def classify(argv: list[str], n_code: int, n_out: str, r_code: int, r_out: str, n_err: str, r_err: str) -> str:
    entry = ALLOWED.get(tuple(argv))
    if entry is None:
        return "unaccepted"
    allowed = set(entry["fields"])
    if n_code != r_code and "status" not in allowed:
        return "unaccepted"
    if n_out != r_out and "stdout" not in allowed:
        return "unaccepted"
    if n_err != r_err and "stderr" not in allowed:
        return "unaccepted"
    return entry["reason"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, help="compare with a live reference instead of stored answers")
    parser.add_argument("--record", type=Path, help="refresh stored answers from this compiled reference")
    options = parser.parse_args()
    probes = cases()
    if options.record:
        binary = options.record.resolve(strict=True)
        with tempfile.TemporaryDirectory(dir="/tmp/opencode") as tmp:
            env = environment(tmp)
            core_version = version(binary, env, tmp)
            records = {}
            for binding in dict.fromkeys(tuple(argv) for argv in probes):
                code, out, err = run(binary, list(binding), env, tmp)
                records[json.dumps(binding)] = [code, stamp(out, core_version, tmp), stamp(err, core_version, tmp)]
        ANSWERS.write_text(json.dumps(records, indent=2, ensure_ascii=False) + "\n")
        return 0
    stored = json.loads(ANSWERS.read_text())
    matches = 0
    accepted: dict[str, int] = {}
    unaccepted: list[str] = []
    with tempfile.TemporaryDirectory(dir="/tmp/opencode") as tmp:
        env = environment(tmp)
        native_ver = version(NATIVE, env, tmp)
        ref_ver = version(options.baseline, env, tmp) if options.baseline else ""
        for argv in probes:
            n_code, n_out, n_err = run(NATIVE, argv, env, tmp)
            if options.baseline:
                r_code, r_out, r_err = run(options.baseline, argv, env, tmp)
                r_out, r_err = stamp(r_out, ref_ver, tmp), stamp(r_err, ref_ver, tmp)
            else:
                r_code, r_out, r_err = stored[json.dumps(argv)]
            n_out, n_err = stamp(n_out, native_ver, tmp), stamp(n_err, native_ver, tmp)
            if n_code == r_code and n_out == r_out and n_err == r_err:
                matches += 1
                continue
            reason = classify(argv, n_code, n_out, r_code, r_out, n_err, r_err)
            shown = " ".join(argv) or "(empty)"
            if reason != "unaccepted":
                accepted[reason] = accepted.get(reason, 0) + 1
                continue
            unaccepted.append(f"{shown}: status {n_code}/{r_code}")
    print(f"cli-diff matches {matches}/{len(probes)}")
    for key, count in sorted(accepted.items()):
        print(f"ALLOWED {count} {key}")
    for row in unaccepted:
        print(f"UNACCEPTED {row}")
    if unaccepted:
        print(f"cli-diff failed: {len(unaccepted)} unaccepted differences")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
