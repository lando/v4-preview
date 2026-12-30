#!/usr/bin/env python3
"""List first-parent origin/main changes missing from native/UPSTREAM-PORTS.md.

The comparison base defaults to the fork commit named in the document's
prose ("The fork is `...`"); override it with --since.  Exit status is 1 when
any first-parent change is missing, 0 when the table covers them all.
"""

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PORTS = ROOT / "native/UPSTREAM-PORTS.md"


def git(*args, cwd=ROOT):
    return subprocess.check_output(["git", *args], cwd=cwd, text=True).strip()


def listed_numbers(text):
    return {int(number) for number in re.findall(r"^\|\s*#(\d+)\s*\|", text, re.MULTILINE)}


def declared_fork(text):
    match = re.search(r"The fork is\s+`([0-9a-f]{7,40})`", text)
    if not match:
        raise SystemExit("No fork commit named in UPSTREAM-PORTS.md; pass --since")
    return match.group(1)


def first_parent_changes(since, base_ref="origin/main"):
    fmt = "%H%x09%s"
    output = git("log", "--first-parent", "--format=" + fmt, f"{since}..{base_ref}")
    rows = []
    for line in output.splitlines():
        if not line:
            continue
        sha, subject = line.split("\t", 1)
        match = re.search(r"\(#(\d+)\)\s*$", subject)
        rows.append(
            {
                "sha": sha,
                "short": sha[:9],
                "subject": subject,
                "pr": int(match.group(1)) if match else None,
            }
        )
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--file", type=Path, default=PORTS)
    parser.add_argument("--since", help="commit before the first change to compare")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--base-ref", default="origin/main")
    args = parser.parse_args()

    text = args.file.read_text()
    since = args.since or declared_fork(text)
    listed = listed_numbers(text)
    rows = first_parent_changes(since, args.base_ref)
    missing = [
        row
        for row in rows
        if row["pr"] is None or row["pr"] not in listed
    ]
    if args.json:
        print(json.dumps({"since": since, "listed": len(listed), "changes": len(rows), "missing": missing}, indent=2))
    else:
        for row in missing:
            label = f"#{row['pr']}" if row["pr"] is not None else "(no PR)"
            print(f"{label:8} {row['short']} {row['subject']}")
    return 1 if missing else 0


if __name__ == "__main__":
    raise SystemExit(main())
