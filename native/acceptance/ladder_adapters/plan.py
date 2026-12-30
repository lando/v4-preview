#!/usr/bin/env python3
"""Ladder plan stage adapter: feed the reference document and host facts to the planner tool."""

import argparse
import json
import subprocess
from pathlib import Path

import common


def planner_input(app, ref):
    document = ref["document"]
    ref_plan = ref.get("plan") or {}
    identity = ref_plan.get("identity") or {}
    metadata = ref_plan.get("metadata") or {}
    data_root = identity.get("dataRoot") or f"{app.get('home', '/tmp')}/.local/share/lando"
    source = metadata.get("source") or f"{app['path']}/.lando.yml"
    plan = {
        "document": document,
        "host": common.HOST,
        "appRoot": app["path"],
        "dataRoot": data_root,
        "dataName": document.get("name", ""),
        "resolvedAt": common.FIXED_TIME,
        "source": source,
        "files": common.project_files(app["path"]),
    }
    return {"plan": plan}


def classify(ref, app, proc):
    reference_ok = ref.get("ok") is True
    if proc.returncode == 0:
        try:
            actual = json.loads(proc.stdout)
        except Exception as error:
            return common.entry_for("different", "wrong-exit-0", f"exit 0 with invalid JSON: {error}")
        if not reference_ok:
            return common.entry_for(
                "different",
                "wrong-exit-0",
                f"exit 0 where reference failed: {common.error_tag(ref.get('error'))}",
            )
        row = common.ladder_lib.compare(ref.get("plan"), actual, app.get("root_tokens", []))
        if row["status"] == "equal":
            return common.entry_for("equal", "equal", normalized_sha256=row.get("normalized_sha256"))
        return common.entry_for(
            "different",
            "wrong-exit-0",
            f"{len(row.get('differences', []))} differing path(s)",
            differences=row.get("differences", []),
        )
    error = common.parse_error(proc.stderr or proc.stdout)
    if not reference_ok:
        if common.error_tag(ref.get("error")) == error.get("tag"):
            return common.entry_for("equal", "equal")
        refusal = common.refusal_detail(error)
        if refusal:
            return common.entry_for("different", "refused-by-name", refusal)
        return common.entry_for(
            "different",
            "error-nonzero",
            f"exit {proc.returncode}: {error.get('tag') or error.get('message')}",
        )
    refusal = common.refusal_detail(error)
    if refusal:
        return common.entry_for("different", "refused-by-name", refusal)
    return common.entry_for(
        "error",
        "error-nonzero",
        f"exit {proc.returncode}: {error.get('tag') or error.get('message') or 'unclassified failure'}",
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--corpus", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    corpus, _ = common.load_corpus(args.corpus)
    binary = args.binary.resolve()
    entries = {}
    if not binary.is_file():
        for app in corpus["apps"]:
            entries[app["name"]] = common.entry_for("error", "adapter-error", f"binary not found: {binary}")
        common.write_result(args.out, "plan", {"binary": str(binary), "sha256": None}, entries)
        return 0
    for app in corpus["apps"]:
        try:
            ref = common.load_reference(app)
            if ref.get("ok") is not True:
                entries[app["name"]] = common.entry_for(
                    "error", "adapter-error", f"reference oracle has no document/plan: {common.error_tag(ref.get('error'))}"
                )
                continue
            payload = planner_input(app, ref)
            proc = subprocess.run(
                [str(binary)],
                cwd=common.REPO,
                env=common.base_env(app),
                input=json.dumps(payload),
                capture_output=True,
                text=True,
                timeout=60,
            )
            entries[app["name"]] = classify(ref, app, proc)
        except subprocess.TimeoutExpired:
            entries[app["name"]] = common.entry_for("error", "error-timeout", "planner timed out")
        except Exception as error:
            entries[app["name"]] = common.entry_for("error", "adapter-error", str(error))
    common.write_result(args.out, "plan", common.candidate_info(binary), entries)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
