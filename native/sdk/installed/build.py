"""Build an isolated, stdin-only installed discovery probe."""
import json
from pathlib import Path
import shutil
import subprocess

HERE = Path(__file__).resolve().parent


def _catalog():
    data = json.loads((HERE.parents[1] / "catalog.json").read_text())
    occupied = {token for command in data["commands"] for token in command} | {"help"}
    rows = []
    for row in data["pages"]["--all"]["sections"][0]["rows"]:
        term = row["term"]
        body = row["summary"] + (f' ({row["aside"]})' if row["aside"] else "")
        if term not in occupied or any(c in term + body for c in "\r\n\t"):
            raise ValueError(f"Unsupported help row {term!r}")
        rows.append(f"{term}\t{body}")
    text = "\n".join(rows)
    if '"###' in text:
        raise ValueError("Invalid raw string delimiter")
    return ('namespace probe\n\n'
            f'priv fn occupied() -> Vec<str> {{ {json.dumps(sorted(occupied))} }}\n'
            f'priv fn rows() -> str {{ r###"{text}"### }}\n')


def build(root: Path, *, authored=None) -> Path:
    workspace = root.resolve() / "installed"
    probe = workspace / "probe"
    probe.mkdir(parents=True)
    sdk = workspace / "sdk"
    sdk.mkdir()
    for path in HERE.parent.glob("*.blood"):
        shutil.copy(path, sdk)
    (workspace / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["probe", "sdk"] }')
    (probe / "package.blood").write_text(
        'Package { name: "probe", caps: [.Env, .Stdio], deps: [Dep { name: "sdk", caps: [] }] }')
    if authored is None:
        shutil.copy(HERE / "host.blood.in", probe / "main.blood")
    else:
        shutil.copy(HERE / "help/authored.blood.in", probe / "main.blood")
        (probe / "fixture.blood").write_text(authored)
    (probe / "catalog.blood").write_text(_catalog())
    binary = workspace / "inspect"
    for args in (["lint"], ["build", "probe.main", "--release", "-o", binary]):
        subprocess.run(["blood", "--frozen", *args], cwd=workspace, check=True)
    return binary
