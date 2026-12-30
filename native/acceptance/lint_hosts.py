"""Supplemental lint regression suite. No release or main matrix credit."""

import argparse
import json
import os
import shutil
import signal
import subprocess
import tempfile
from collections import Counter
from contextlib import suppress
from hashlib import sha256
from pathlib import Path

from cases import GUIDES, cases
from controls import missing_notices
from gate import (
    REVISION,
    digest,
    environment,
    harness_hashes,
    inventory,
    snapshot,
    staged_assets,
)

COMMAND = ["app:config:lint", "--format=json"]
ROOTS = {
    "config": "LANDO_USER_CONF_ROOT",
    "cache": "LANDO_USER_CACHE_ROOT",
    "data": "LANDO_USER_DATA_ROOT",
    "plugins": "LANDO_SYSTEM_PLUGIN_ROOT",
}
ORDINARY = ("TERM", "PWD", "USER")
POLICIES = {
    "bad-port": ("LANDO_ROUTER_HTTP_PORT", "invalid"),
    "bad-plugins": ("LANDO_CONFIG__DISABLE_PLUGINS", "false"),
    "disabled-node": ("LANDO_CONFIG__DISABLE_PLUGINS", '["@lando/service-lando"]'),
}
REFUSAL = (
    b'{"apiVersion":"v4","command":"cli:native","ok":false,"error":{"_tag":"NativeUnsupportedError",'
    b'"message":"This operation is unavailable in the native preview.","remediation":"This build cannot do this. Change or remove the options you passed, or use another command."},'
    b'"warnings":[],"deprecations":[]}\n'
)


def probes(guides):
    for case in guides:
        for variant, names in [("baseline", ()), ("terminal", ("TERM",))]:
            yield f"{case.name}/{variant}", case.files, case.steps[0][1], names, (), None
    demo = {".lando.yml": b"name: demo\n"}
    for name in ORDINARY:
        yield "demo/" + name, demo, 0, (name,), (), None
    for key in ROOTS:
        yield "demo/empty-" + key, demo, 0, (), (key,), None
    for name, names, dirs in [
        ("baseline", (), ()),
        ("ordinary", ORDINARY, ()),
        ("empty", (), tuple(ROOTS)),
        ("combined", ORDINARY, tuple(ROOTS)),
    ]:
        yield "demo/" + name, demo, 0, names, dirs, None

    web = {".lando.yml": b"name: demo\nprimary: web\nservices:\n  web:\n    type: node:22\n"}
    for host, names, dirs in [
        ("baseline", (), ()),
        ("terminal", ("TERM",), ()),
        ("empty-cache", (), ("cache",)),
        ("combined", ORDINARY, tuple(ROOTS)),
    ]:
        yield f"web/{host}", web, 0, names, dirs, None
        for policy in POLICIES:
            yield f"policy/{host}/{policy}", web, 1, names, dirs, policy


def observe(exe, root, files, names, dirs, policy, streams):
    if root.exists():
        shutil.rmtree(root)
    root.mkdir()
    (root / ".lando.stop").touch()
    app = root / "synthetic app"
    app.mkdir()
    for name, body in files.items():
        (app / name).write_bytes(body)
    env = environment(root)
    values = {"TERM": "xterm", "PWD": str(app), "USER": "example"}
    env.update({name: values[name] for name in names})
    if policy:
        key, value = POLICIES[policy]
        env[key] = value
    for name in dirs:
        path = Path(env[ROOTS[name]])
        path.mkdir(mode=0o700)
        if path.resolve() != path or any(path.iterdir()):
            raise ValueError(f"Expected a canonical empty {name} directory")
    before = snapshot(root)
    try:
        run = subprocess.Popen(
            [exe, *COMMAND],
            cwd=app,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
    except OSError as error:
        return {"code": "launch-error", "errno": error.errno, "read_only": snapshot(root) == before}
    with run:
        try:
            stdout, stderr = run.communicate(timeout=20)
            code = run.returncode
        except subprocess.TimeoutExpired:
            with suppress(ProcessLookupError):
                os.killpg(run.pid, signal.SIGKILL)
            stdout, stderr = run.communicate()
            code = "timeout"
    row = {"code": code, "read_only": snapshot(root) == before}
    for stream, body in (("stdout", stdout), ("stderr", stderr)):
        key = sha256(body).hexdigest()
        (streams / key).write_bytes(body)
        row[stream] = key
    return row


def verdict(reference, candidate, code, policy, streams):
    try:
        out = json.loads((streams / reference["stdout"]).read_bytes())
        if (
            reference["code"] != code
            or not reference["read_only"]
            or (streams / reference["stderr"]).stat().st_size
        ):
            return "reference-error"
        if out["apiVersion"] != "v4" or out["command"] != COMMAND[0]:
            return "reference-error"
        if policy and policy != "disabled-node":
            if (
                out["ok"] is not False
                or out["error"]["_tag"] != "ConfigError"
                or POLICIES[policy][0] not in out["error"]["message"]
            ):
                return "reference-error"
        else:
            result = out["result"]
            if (
                out["ok"] is not True
                or result["valid"] is not (code == 0)
                or not isinstance(result["violations"], list)
                or bool(result["violations"]) != bool(code)
                or (policy == "disabled-node" and result["violations"][0]["rule"] != "landofile.service")
            ):
                return "reference-error"
    except (KeyError, ValueError, TypeError, IndexError):
        return "reference-error"
    if candidate["code"] in ("timeout", "launch-error"):
        return candidate["code"]
    if candidate == reference:
        return "match"
    if not candidate["read_only"]:
        return "mutation"
    if (
        candidate["code"] == 2
        and not (streams / candidate["stderr"]).stat().st_size
        and (streams / candidate["stdout"]).read_bytes() == REFUSAL
    ):
        return "safe-refusal"
    return "mismatch"


def suite_hashes():
    return harness_hashes() | {"lint_hosts.py": digest(Path(__file__))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "reference", "candidate", "output"):
        parser.add_argument(name, type=lambda s: Path(s).absolute())
    parser.add_argument("--candidate-entry", default="lando")
    args = parser.parse_args()
    roots = {"reference": args.reference, "candidate": args.candidate}
    entries = {"reference": args.reference / "lando", "candidate": args.candidate / args.candidate_entry}
    if any(args.output.resolve().is_relative_to(p.resolve()) for p in (*roots.values(), args.source)):
        parser.error("Output must be outside source and staging directories")
    hashes = suite_hashes()
    data = inventory(args.source)
    assets = staged_assets(roots, entries)
    receipt = (args.source / "core/dist/lando.source-digest").read_text().splitlines()
    if receipt != [data["sourceDigest"], digest(entries["reference"])] or receipt[1] != digest(
        args.source / "core/dist/lando"
    ):
        parser.error("Compiled reference receipt mismatch")
    guides = [c for c in cases(data, args.source) if c.name.startswith("lint/")]
    if {c.name.removeprefix("lint/") for c in guides} != GUIDES or len(guides) != 6:
        parser.error("Expected six pinned lint fixtures")
    args.output.mkdir(mode=0o700)
    streams = args.output / "streams"
    streams.mkdir()
    results = {}
    counts = {"parity": Counter(), "policy": Counter()}
    with tempfile.TemporaryDirectory() as tmp:
        for name, files, code, names, dirs, policy in probes(guides):
            rows = {
                side: observe(exe, Path(tmp).resolve() / "fixture", files, names, dirs, policy, streams)
                for side, exe in entries.items()
            }
            status = verdict(rows["reference"], rows["candidate"], code, policy, streams)
            counts["policy" if policy else "parity"][status] += 1
            results[name] = {
                "status": status,
                "added_names": names,
                "empty_roots": dirs,
                "policy": policy,
                **rows,
            }
    checks = {
        "fixture_parity": counts["parity"] == {"match": 27},
        "policy_guard": sum(counts["policy"].values()) == 12
        and set(counts["policy"]) <= {"match", "safe-refusal"},
        "assets_unchanged": assets == staged_assets(roots, entries),
        "blood_notices": not missing_notices(assets["candidate"]),
        "harness_unchanged": hashes == suite_hashes(),
    }
    report = {
        "reference_revision": REVISION,
        "receipt": receipt,
        "installs": assets,
        "harness_sha256": hashes,
        "command": COMMAND,
        "counts": counts,
        "checks": checks,
        "cases": results,
    }
    (args.output / "report.json").write_text(json.dumps(report, indent=2))
    print(json.dumps({"counts": counts, "checks": checks}))
    return int(not all(checks.values()))


if __name__ == "__main__":
    raise SystemExit(main())
