"""Run the frozen static guide suite with both complete installs at one path."""

import argparse
import json
import os
import shlex
import shutil
import stat
import subprocess
import tempfile
from hashlib import sha256
from pathlib import Path

import guides as g
from guides import require

from controls import NOTICES  # isort: skip

LAYOUT = "same-path-v1"


def package(root):
    """Record every path, including empty directories and modes."""
    require(
        root.resolve(strict=True) == root and root.is_dir(),
        "Expected canonical install directory",
    )
    tree = {}
    for path in (root, *root.rglob("*")):
        info = path.lstat()
        mode = info.st_mode
        require(
            stat.S_ISREG(mode) or stat.S_ISDIR(mode), f"Non-regular install path {path}"
        )
        require(not mode & (stat.S_ISUID | stat.S_ISGID), "Unexpected special mode")
        item = {"mode": mode}
        if stat.S_ISREG(mode):
            item.update(bytes=info.st_size, sha256=g.digest(path))
        tree[str(path.relative_to(root))] = item
    return tree


def staged_tree(side, assets, tree):
    entry = assets["entry"]
    require(
        entry in ({"lando"} if side == "reference" else {"lando", "lando-linux-x64"}),
        "Unexpected entry",
    )
    paths = {entry}
    dirs = {"."}
    if side == "candidate":
        paths.update("licenses/blood/" + name for name in NOTICES)
        dirs.update(("licenses", "licenses/blood"))
        require(not g.missing_notices(assets), "Wrong notices")
    else:
        require(assets["files"][entry]["sha256"] == g.REFERENCE, "Wrong reference")
    require(
        set(tree) == paths | dirs and set(assets["files"]) == paths,
        "Unexpected package contents",
    )
    require(
        assets["bytes"] == sum(f["bytes"] for f in assets["files"].values()),
        "Wrong package size",
    )
    for name, item in tree.items():
        mode = item["mode"]
        require(not mode & (stat.S_ISUID | stat.S_ISGID), "Unexpected special mode")
        if name in dirs:
            require(stat.S_ISDIR(mode) and set(item) == {"mode"}, "Invalid directory")
        else:
            require(
                stat.S_ISREG(mode) and item == assets["files"][name] | {"mode": mode},
                "Invalid file",
            )
    require(tree[entry]["mode"] & stat.S_IXUSR, "Entry must be executable")
    return {("lando" if name == entry else name): item for name, item in tree.items()}


def check_private(root, expected):
    require(
        root.lstat().st_mode == stat.S_IFDIR | 0o700
        and {p.name for p in root.iterdir()} == expected,
        "Unexpected private root contents or permissions",
    )


def run_side(side, root, assets, private, plan, files):
    check_private(private, set())
    original = package(root)
    expected = staged_tree(side, assets, original)
    install = private / "install"
    exe = install / "lando"
    # Copy once per side. Never run in place or link to the input stage.
    shutil.copytree(root, install, symlinks=True)
    if assets["entry"] != "lando":
        (install / assets["entry"]).rename(exe)
    check_private(private, {"install"})
    before = package(install)
    require(before == expected, "Incorrect staged copy")
    rows = [g.observe(exe, case, private / "fixture", files) for case in plan]
    check_private(private, {"install"})
    after = package(install)
    require(
        after == before and package(root) == original,
        "Install changed during execution",
    )
    shutil.rmtree(install)
    check_private(private, set())
    return rows, {
        "executable": str(exe),
        "original": original,
        "before": before,
        "after": after,
    }


def provenance(roots, entries):
    info = g.provenance(roots, entries)
    info["harness"]["same_path.py"] = g.digest(Path(__file__))
    return info


def collect(args, plan):
    source = args.source.resolve(strict=True)
    roots = {side: getattr(args, side).absolute() for side in g.SIDES}
    require(
        all(r.resolve(strict=True) == r for r in roots.values()),
        "Install roots must be canonical",
    )
    entries = {
        "reference": roots["reference"] / "lando",
        "candidate": roots["candidate"] / args.candidate_entry,
    }
    target = args.output.absolute()
    require(
        target.resolve() == target
        and not target.exists()
        and not any(target.is_relative_to(r) for r in [source, *roots.values()]),
        "Choose a fresh external report",
    )
    files = g.source_files(source)
    info = provenance(roots, entries)
    originals = {side: g.snapshot(root) for side, root in roots.items()}
    layout = {"kind": LAYOUT}
    pairs = [{"scenario": c["id"] + "/" + c["name"]} for c in plan]
    # Report volume also supplies space for the full compiled reference.
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        for side in g.SIDES:
            rows, layout[side] = run_side(
                side, roots[side], info["assets"][side], Path(tmp), plan, files
            )
            for pair, row in zip(pairs, rows, strict=True):
                pair[side] = row
    report = {"layout": layout, "provenance": info, "observations": pairs}
    summary = verify(report, plan)
    require(
        info == provenance(roots, entries)
        and files == g.source_files(source)
        and all(g.snapshot(roots[k]) == originals[k] for k in roots),
        "Inputs changed during run",
    )
    with os.fdopen(
        os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"
    ) as out:
        out.write(json.dumps(report | {"summary": summary}, indent=2).encode())
    print("Report SHA-256", g.digest(target))
    return summary


def verify(report, plan):
    info = report["provenance"]
    require(
        info["harness"] == g.harness() | {"same_path.py": g.digest(Path(__file__))}
        and info["revision"] == g.REVISION
        and info["source"] == g.SOURCE
        and info["inputs"] == g.PINS,
        "Harness or reference changed",
    )
    layout = report["layout"]
    require(
        layout["kind"] == LAYOUT,
        "Wrong layout or driver",
    )
    path = Path(layout["reference"]["executable"])
    require(
        path.is_absolute()
        and path.parts[-2:] == ("install", "lando")
        and ".." not in path.parts,
        "Invalid installation path",
    )
    for side in g.SIDES:
        record = layout[side]
        expected = staged_tree(side, info["assets"][side], record["original"])
        require(
            record["executable"] == str(path)
            and record["before"] == record["after"] == expected,
            "Installation evidence differs",
        )
    pairs = report["observations"]
    result = g.evaluate(plan, pairs)
    # The first two frozen shellenv commands embed this path in POSIX output.
    # Parse only the assignment. No evaluation or rewriting of either stream.
    (shell,) = [
        p
        for p in pairs
        if p["scenario"] == "shell-completion/shellenv-registers-completion"
    ]
    for row in shell["reference"][:2]:
        script = json.loads(row["stdout"])["result"]
        assignments = [
            line
            for line in script.splitlines()
            if line.startswith("_lando_shellenv_path=")
        ]
        require(
            len(assignments) == 1
            and shlex.split(assignments[0]) == [f"_lando_shellenv_path={path.parent}"],
            "Reference installation path mismatch",
        )
    return result


def replay(path, expected, plan):
    raw = path.read_bytes()
    require(sha256(raw).hexdigest() == expected, "Report digest mismatch")
    report = json.loads(raw)
    result = verify(report, plan)
    require(result == report["summary"], "Replay disagrees with recorded verdict")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    run = modes.add_parser("run")
    for name in ("source", "reference", "candidate", "output"):
        run.add_argument(name, type=Path)
    run.add_argument(
        "--candidate-entry", choices=("lando", "lando-linux-x64"), default="lando"
    )
    check = modes.add_parser("replay")
    check.add_argument("report", type=Path)
    check.add_argument("sha256")
    args = parser.parse_args()
    try:
        plan = g.frozen()
        result = (
            collect(args, plan)
            if args.mode == "run"
            else replay(args.report, args.sha256, plan)
        )
    except (
        ValueError,
        OSError,
        KeyError,
        IndexError,
        TypeError,
        subprocess.SubprocessError,
    ) as e:
        parser.error(str(e))
    print(LAYOUT, dict(result["scenarios"]), dict(result["invocations"]))
    if result["scenarios"]["reference-error"]:
        return 2
    return int(result["scenarios"]["pass"] != 28)


if __name__ == "__main__":
    raise SystemExit(main())
