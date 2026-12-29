from pathlib import Path
import shutil
import subprocess
import sys

from catalog import DESCRIBE_PINS
from stage_config import stage_config

ROOT = Path(__file__).resolve().parents[1]


def stage_preview(directory):
    stage_config(directory)
    (directory / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["preview", ".local/config"] }\n')
    stage = directory / "preview"
    stage.mkdir()
    for name in ("plan", "response", "root"):
        shutil.copyfile(ROOT / "preview" / f"{name}.blood", stage / f"{name}.blood")
    manifest = (ROOT / "preview/package.blood").read_text()
    if manifest != '''Package {
    name: "preview"
    entry: "preview.main"
    caps: [.Stdio]
    deps: [Dep { name: "config", caps: [] }]
}
''':
        raise RuntimeError("Review preview fixture capabilities")
    (stage / "package.blood").write_text(manifest)
    with (stage / "declarations.blood").open("wb") as out:
        subprocess.run([sys.executable, "-B", ROOT / "embed.py", "preview"],
                       check=True, cwd=directory, stdout=out, timeout=30)
    return stage


def stage_model(directory):
    stage = stage_preview(directory)
    shutil.copyfile(ROOT / "fixture/transaction.blood", stage / "transaction.blood")
    (stage / "pins.blood").write_text("namespace preview\n" + "".join(
        f'fn {key}_pin() -> str {{ "{DESCRIBE_PINS[key]}" }}\n' for key in ("redis", "mailpit")))
    return stage


def build(directory):
    stage = stage_model(directory)
    shutil.copyfile(ROOT / "fixture/probe.blood", stage / "probe.blood")
    subprocess.run(["blood", "--frozen", "build", "preview.main", "--release", "-o", "model"],
                   cwd=directory, check=True, timeout=120)
    return directory / "model"
