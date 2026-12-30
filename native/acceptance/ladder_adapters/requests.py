#!/usr/bin/env python3
"""Ladder requests stage adapter: capture provider_dev HTTP requests through tap.py.

Reference captures are expected as ``<reference-dir>/<app-slug>/<NNNNN>.req``
raw request files in connection order (the layout tap.py writes), or as a
``<app-slug>.json`` document containing ``{"requests": [string, ...]}``.
Without both a reference capture and a disposable engine socket the adapter
reports the app as ``absent`` with the missing input named; it never marks it
skipped or equal.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import common

TAP = common.ACCEPTANCE / "oracle" / "tap.py"


def request_slug(name):
    return name.replace("/", "__")


def reference_requests(reference_dir, app):
    if reference_dir is None:
        return None
    directory = reference_dir / request_slug(app["name"])
    if directory.is_dir():
        files = sorted(directory.glob("*.req"), key=lambda p: p.name)
        return [path.read_bytes() for path in files] if files else None
    single = reference_dir / f"{request_slug(app['name'])}.json"
    if single.is_file():
        data = json.loads(single.read_text())
        requests = data.get("requests") if isinstance(data, dict) else None
        if isinstance(requests, list):
            return [item.encode("utf-8", "replace") if isinstance(item, str) else bytes(item) for item in requests]
    return None


def normalize_request(raw, roots):
    text = raw.decode("utf-8", "replace")
    head, sep, body = text.partition("\r\n\r\n")
    if not sep:
        head, sep, body = text.partition("\n\n")
    lines = head.replace("\r\n", "\n").split("\n")
    request_line = lines[0] if lines else ""
    headers = []
    for line in lines[1:]:
        if not line:
            continue
        if ":" in line:
            key, value = line.split(":", 1)
            headers.append([key.strip(), common.ladder_lib._replace_roots(value.strip(), roots)])
        else:
            headers.append(["", common.ladder_lib._replace_roots(line, roots)])
    body_value = body
    if body:
        try:
            body_value = json.loads(body)
        except json.JSONDecodeError:
            body_value = common.ladder_lib._replace_roots(body, roots)
    return {
        "request_line": common.ladder_lib._replace_roots(request_line, roots),
        "headers": headers,
        "body": common.ladder_lib.normalize(body_value, roots),
    }


def capture_with_tap(binary, plan_path, target_socket, work):
    listen = Path(work) / "tap.sock"
    out = Path(work) / "tap"
    tap = subprocess.Popen(
        [sys.executable, "-B", str(TAP), str(listen), str(target_socket), str(out)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        deadline = time.time() + 10
        while time.time() < deadline and not listen.exists():
            if tap.poll() is not None:
                break
            time.sleep(0.05)
        if not listen.exists():
            err = tap.stderr.read().decode("utf-8", "replace") if tap.stderr else ""
            raise RuntimeError(f"tap did not start: {err[:300]}")
        cache_root = Path(work) / "cache"
        cache_root.mkdir()
        acquisition_root = Path(work) / "acquisitions"
        acquisition_root.mkdir()
        proc = subprocess.run(
            [
                str(binary), str(plan_path), str(listen), "apply",
                f"--cache-root={cache_root}", f"--acquisition-root={acquisition_root}",
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=90,
        )
        files = sorted(out.glob("*.req"), key=lambda p: p.name)
        return proc, [path.read_bytes() for path in files]
    finally:
        if tap.poll() is None:
            tap.terminate()
            try:
                tap.wait(timeout=3)
            except subprocess.TimeoutExpired:
                tap.kill()
                tap.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--corpus", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--socket", type=Path, default=os.environ.get("LANDO_LADDER_ENGINE_SOCKET"),
                        help="disposable engine socket for candidate apply capture (or LANDO_LADDER_ENGINE_SOCKET)")
    parser.add_argument("--reference-dir", type=Path, default=os.environ.get("LANDO_LADDER_REFERENCE_REQUESTS"),
                        help="directory of reference tap captures (or LANDO_LADDER_REFERENCE_REQUESTS)")
    args = parser.parse_args()
    corpus, _ = common.load_corpus(args.corpus)
    binary = args.binary.resolve()
    entries = {}
    if not binary.is_file():
        for app in corpus["apps"]:
            entries[app["name"]] = common.entry_for("error", "adapter-error", f"binary not found: {binary}")
        common.write_result(args.out, "requests", {"binary": str(binary), "sha256": None}, entries)
        return 0
    reference_dir = args.reference_dir.resolve() if args.reference_dir else None
    target_socket = args.socket.resolve() if args.socket else None
    for app in corpus["apps"]:
        ref = common.load_reference(app)
        if ref.get("ok") is not True:
            entries[app["name"]] = common.entry_for(
                "error", "adapter-error", f"reference oracle failed: {common.error_tag(ref.get('error'))}"
            )
            continue
        expected = reference_requests(reference_dir, app)
        if expected is None:
            entries[app["name"]] = common.entry_for(
                "absent", "absent", "no reference request capture for this app"
            )
            continue
        if target_socket is None or not target_socket.exists():
            entries[app["name"]] = common.entry_for(
                "error", "adapter-error", "no disposable engine socket supplied for request capture"
            )
            continue
        try:
            with tempfile.TemporaryDirectory(prefix="ladder-req-", dir="/tmp") as temp:
                plan_path = Path(temp) / "plan.json"
                plan_path.write_text(json.dumps(ref["plan"]))
                proc, captured = capture_with_tap(binary, plan_path, target_socket, temp)
            roots = app.get("root_tokens", [])
            got = [normalize_request(item, roots) for item in captured]
            want = [normalize_request(item, roots) for item in expected]
            if proc.returncode == 0 and common.ladder_lib.canonical(got) == common.ladder_lib.canonical(want):
                entries[app["name"]] = common.entry_for(
                    "equal", "equal", normalized_sha256=common.ladder_lib.fingerprint(want)
                )
            elif proc.returncode == 0:
                entries[app["name"]] = common.entry_for(
                    "different", "wrong-exit-0",
                    f"{len(got)} captured request(s) differ from {len(want)} reference request(s)",
                    captured_sha256=common.ladder_lib.fingerprint(got),
                    reference_sha256=common.ladder_lib.fingerprint(want),
                )
            else:
                error = common.parse_error(proc.stderr or proc.stdout)
                refusal = common.refusal_detail(error)
                if refusal:
                    entries[app["name"]] = common.entry_for("different", "refused-by-name", refusal)
                else:
                    entries[app["name"]] = common.entry_for(
                        "error", "error-nonzero",
                        f"provider_dev exited {proc.returncode}: {error.get('tag') or error.get('message')}",
                    )
        except Exception as error:
            entries[app["name"]] = common.entry_for("error", "adapter-error", str(error))
    common.write_result(args.out, "requests", common.candidate_info(binary), entries)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
