from pathlib import Path
import shutil
import subprocess
import sys

from catalog import DESCRIBE_PINS

ROOT = Path(__file__).resolve().parents[1]


def build(directory):
    stage = directory / "preview"
    stage.mkdir()
    for name in ("plan", "response", "root"):
        shutil.copyfile(ROOT / "preview" / f"{name}.blood", stage / f"{name}.blood")
    for name in ("probe", "transaction"):
        shutil.copyfile(ROOT / "fixture" / f"{name}.blood", stage / f"{name}.blood")
    (stage / "package.blood").write_text(
        'Package { name: "preview", entry: "preview.main", caps: [.Stdio] }\n')
    with (stage / "declarations.blood").open("wb") as out:
        subprocess.run([sys.executable, "-B", ROOT / "embed.py", "preview"],
                       check=True, cwd=directory, stdout=out, timeout=30)
    (stage / "pins.blood").write_text("namespace preview\n" + "".join(
        f'fn {key}_pin() -> str {{ "{DESCRIBE_PINS[key]}" }}\n' for key in ("redis", "mailpit")))
    (directory / "workspace.blood").write_text('Workspace { toolchain: "0.0.26", members: ["preview"] }\n')
    subprocess.run(["blood", "--frozen", "build", "preview.main", "--release", "-o", "model"],
                   cwd=directory, check=True, timeout=120)
    return directory / "model"
