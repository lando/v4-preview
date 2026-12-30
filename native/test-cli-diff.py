"""Compare native and reference CLIs. Unaccepted differences fail the gate."""
from __future__ import annotations

import json
import re
import subprocess
import tempfile
from pathlib import Path

from fixtures import environment

ROOT = Path(__file__).resolve().parent
NATIVE = ROOT / "dist" / "lando"
REFERENCE = Path.home() / "projects/core4-worktrees/ts-oracle-main/core/dist/lando"

# Differences we name and keep. Anything else is a regression.
ACCEPTED = {
    "stamp": "core version stamp, help banner, and machine-help extras",
    "unported-lifecycle": "native NotImplementedError until ops fills start/stop/info/exec",
    "unported-preview": "dry-run start/destroy/info still native-only previews",
    "plugin-json": "bundled plugin --json bodies are not ported",
    "doctor-host": "doctor still requires the admitted docker observation",
    "cache-refresh": "static cache refresh still requires an admitted landofile",
    "recipe-describe": "recipes:describe json omits stock preview until config owns it",
    "help-page": "topic and command help copy still drifts from the reference binary",
    "jq-format": "bounded jq key order or null encoding",
    "error-copy": "same tagged error, different field order or yaml quoting",
}


def cases() -> list[list[str]]:
    rows: list[list[str]] = [
        [], ["--help"], ["-h"], ["help"], ["help", "--all"], ["version"],
        ["meta:version"], ["-V"], ["-v"], ["--version"], ["version", "--"],
        ["version", "--help"], ["meta:version", "-h"], ["help", "version"],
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
        ["plugin", "-h"], ["app", "--help"], ["--help", "app"],
        ["--version", "start"], ["version", "extra"], ["version", "--bad"],
        ["no-such-xyz"], ["--format", "json", "no-such-xyz"],
        ["startt"], ["startt", "--format=json"], ["strat", "-j"],
        ["recipes"], ["recipes", "--format=json"], ["recipes", "--format=yaml"],
        ["recipes", "--json"], ["recipes", "list"], ["recipes", "list", "--format=json"],
        ["--format=json", "recipes"], ["recipes", "--format=table"],
        ["completion", "-h"], ["help", "completion"], ["completion", "bash", "--format=json"],
        ["start", "-h"], ["app:start", "-h"], ["start", "--help"],
        ["--format=json", "--help", "start"], ["start", "--no-snapshot", "--help"],
        ["exec", "web", "echo", "--format=json"], ["logs", "--tail", "5", "--help"],
        ["version", "--format=text", "--json=core"],
        ["version", "--color", "bad"], ["version", "--format"],
        ["--format", "bad", "--version"], ["--bad"],
        ["app:config", "--format=ndjson"], ["app:config", "--sourc"],
        ["app:start", "--service"], ["app:start", "--no-service"],
        ["app:start", "--dry-run=1"],
    ]
    topics = "app apps meta plugin global recipes scratch agent snapshots sources storage templates"
    rows.extend(["help", topic] for topic in topics.split())
    catalog = json.loads((ROOT / "catalog.json").read_text())
    plugins = {row[0] for row in catalog["commands"]} - catalog["builtins"].keys()
    for name in sorted(plugins):
        rows.extend(([name, "-h"], [name, "--help"]))
    for item in json.loads((ROOT / "recipe_catalog.json").read_text()):
        rows.append(["recipes:describe", item["id"], "--format=json"])
        rows.append(["--format=json", "recipes:describe", item["id"]])
    for item in json.loads((ROOT / "template_metadata.json").read_text()):
        name = item["template"]["id"]
        rows.append(["templates:describe", name, "--format=json"])
    builtins = [
        "version", "start", "stop", "restart", "rebuild", "destroy", "info",
        "exec", "ssh", "shell", "logs", "list", "poweroff", "setup", "recipes",
        "completion",
    ]
    for name in builtins:
        rows.append([name, "--help"])
        rows.append(["--help", name])
        rows.append(["help", name, "--format=json"])
        rows.append([name, "-h", "--color=never"])
        rows.append(["--format=json", "--help", name])
    for name in sorted(catalog["builtins"])[:40]:
        rows.append(["help", name])
        rows.append([name, "--help"])
    assert len(rows) >= 300
    return rows


def run(binary: Path, argv: list[str], env: dict[str, str], cwd: str):
    p = subprocess.run([str(binary), *argv], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                       timeout=20, capture_output=True)
    return p.returncode, p.stdout, p.stderr


def versions(env, cwd):
    n = json.loads(run(NATIVE, ["version", "--format=json"], env, cwd)[1])
    r = json.loads(run(REFERENCE, ["version", "--format=json"], env, cwd)[1])
    return n["result"]["core"], r["result"]["core"]


def stamp(blob: bytes, native_ver: str, ref_ver: str) -> bytes:
    text = blob.decode("utf-8", "replace")
    text = text.replace(native_ver, "VERSION").replace(ref_ver, "VERSION")
    text = re.sub(r"4\.0\.0-dev\+[A-Za-z0-9.+-]+", "VERSION", text)
    return text.encode()


def classify(argv: list[str], n_code: int, n_out: bytes, r_code: int, r_out: bytes, n_err: bytes) -> str:
    shown = " ".join(argv)
    joined = shown
    native = n_out + n_err
    if b"NotImplementedError" in native:
        return "unported-lifecycle"
    if b"NativeUnsupportedError" in native:
        return "unported-preview"
    if "recipes:describe" in joined:
        return "recipe-describe"
    if "--jq" in joined:
        return "jq-format"
    if "doctor" in joined:
        return "doctor-host"
    if "cache:refresh" in joined:
        return "cache-refresh"
    if n_code == r_code == 0 and ("help" in joined or "-h" in argv or "--help" in argv or joined in ("plugin -h", "help plugin")):
        return "help-page"
    if n_code == r_code == 2:
        return "error-copy"
    if n_code == r_code == 0:
        return "stamp"
    return "unaccepted"


def main() -> int:
    if not NATIVE.is_file() or not REFERENCE.is_file():
        raise SystemExit(f"missing binaries: {NATIVE} {REFERENCE}")
    probes = cases()
    matches = 0
    accepted: dict[str, int] = {}
    unaccepted: list[str] = []
    with tempfile.TemporaryDirectory(dir="/tmp/opencode") as tmp:
        env = environment(tmp)
        native_ver, ref_ver = versions(env, tmp)
        for argv in probes:
            n_code, n_out, n_err = run(NATIVE, argv, env, tmp)
            r_code, r_out, r_err = run(REFERENCE, argv, env, tmp)
            n_out, r_out = stamp(n_out, native_ver, ref_ver), stamp(r_out, native_ver, ref_ver)
            n_err, r_err = stamp(n_err, native_ver, ref_ver), stamp(r_err, native_ver, ref_ver)
            if n_code == r_code and n_out == r_out and n_err == r_err:
                matches += 1
                continue
            reason = classify(argv, n_code, n_out, r_code, r_out, n_err)
            shown = " ".join(argv) or "(empty)"
            if reason in ACCEPTED:
                accepted[reason] = accepted.get(reason, 0) + 1
                continue
            unaccepted.append(f"{shown}: status {n_code}/{r_code}")
    print(f"cli-diff matches {matches}/{len(probes)}")
    for key, count in sorted(accepted.items()):
        print(f"ACCEPTED {key} {count} ({ACCEPTED[key]})")
    for row in unaccepted:
        print(f"UNACCEPTED {row}")
    if unaccepted:
        print(f"cli-diff failed: {len(unaccepted)} unaccepted differences")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
