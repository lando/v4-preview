#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Compare the complete setup lifecycle with a saved, same-host reference capture."""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Final, TypeAlias

Json: TypeAlias = "None | bool | int | float | str | list[Json] | dict[str, Json]"
Delta: TypeAlias = tuple[str, Json, Json]
STEPS: Final = ("setup", "smoke", "readiness", "uninstall", "purge")
KNOWN: Final = {
    "uninstall.result.steps.git-global-ignore.detail",
    "purge.result.steps.git-global-ignore.detail",
    "purge.result.steps.git-global-ignore.status",
    "purge.result.steps.git-global-ignore.outcome",
    "purge.result.steps.user-data-root.detail",
}


def load(folder: Path, step: str) -> Json:
    """Remove run identities, leaving all report values and ordering intact."""
    home = (folder / "home").read_text().strip()
    assert home.startswith("/") and home != "/"
    document = json.loads((folder / f"{step}.json").read_bytes())
    if step == "readiness":
        del document["updatedAt"]
        del document["runtimeService"]["pid"]
    if step in ("setup", "smoke"):
        assert Path(document["result"]["installDir"]).is_absolute()
        document["result"]["installDir"] = "<INSTALL>"
    text = json.dumps(document).replace(home, "<HOME>")
    text = text.replace(home.replace("/", "\\\\"), "\\\\<HOME>")
    text = re.sub(r"(?<=SHA-256 )[0-9A-F:]{95}", "<SHA256>", text)
    text = re.sub(r"(?<=-delstore Root )[0-9A-F]{40}", "<SHA1>", text)
    return json.loads(text)


def compare(reference: Json, native: Json, path: str) -> list[Delta]:
    """Align same-ID rows by position; reordering still shows as a difference."""
    if reference == native:
        return []
    match reference, native:
        case dict() as left, dict() as right if left.keys() == right.keys():
            return [
                delta for key in sorted(left)
                for delta in compare(left[key], right[key], f"{path}.{key}")
            ]
        case list() as left, list() as right if len(left) == len(right):
            differences: list[Delta] = []
            for i, (expected, actual) in enumerate(zip(left, right, strict=True)):
                match expected, actual:
                    case {"id": str(key)}, {"id": str(other)} if key == other:
                        row = key
                    case _:
                        row = str(i)
                differences.extend(compare(expected, actual, f"{path}.{row}"))
            return differences
        case _:
            return [(path, reference, native)]


if __name__ == "__main__":
    oracle, observed = map(Path, sys.argv[1:])
    changes = [
        row for step in STEPS
        for row in compare(load(oracle, step), load(observed, step), step)
    ]
    for key, reference, native in changes:
        print(f"{key}: reference={reference!r}; native={native!r}")
    assert {key for key, _, _ in changes} == KNOWN, changes
    print(f"Full lifecycle comparison: {len(STEPS)} captures, {len(changes)} named field differences")
