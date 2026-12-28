"""Compare the read-only SDK route against a trusted compiled Lando on synthetic roots."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
NATIVE = HERE.parent
sys.path.insert(0, str(NATIVE))
from fixtures import environment


def build(root, commands=()):
    workspace = root / "native"
    cli = workspace / "cli"
    cli.mkdir(parents=True)

    def copy_package(name):
        target = workspace / name
        target.mkdir()
        for path in (NATIVE / name).glob("*.blood"):
            shutil.copy(path, target)

    for package in ("support", "ui", "sdk"):
        copy_package(package)
    shutil.copy(HERE / "test/host.blood.in", cli / "main.blood")
    dispatch = "dispatch" if commands else "inspection"
    shutil.copy(HERE / f"test/{dispatch}.blood.in", cli / "dispatch.blood")
    members = ["cli", "support", "ui", "sdk"]

    def manifest(dependency):
        (workspace / "workspace.blood").write_text(
            f'Workspace {{ toolchain: "0.0.26", members: {json.dumps(members)} }}')
        (cli / "package.blood").write_text(
            'Package { name: "lando", entry: "lando.main", caps: [.Env, .Stdio], deps: ['
            'Dep { name: "ui", caps: [.Env, .Stdio] }, Dep { name: "support", caps: [] }, '
            f'Dep {{ name: "{dependency}", caps: [] }}] }}')

    if commands:
        # Resolve the staged product packages without granting the fixture
        # access to discovery, configcli or the filesystem. No recipe or
        # template handlers are copied, so their catalog emitters stay out.
        shutil.copy(NATIVE.parent / ".bun-version", root)
        for path in ("catalog.json", "configure.py", "package.lock"):
            shutil.copy(NATIVE / path, workspace)
        for package in ("config", "config/configcli", "discovery"):
            copy_package(package)
        shutil.copy(NATIVE / "config/package.lock", workspace / "config")
        members.extend([".local/config", ".local/configcli", ".local/discovery"])
        manifest("sdk")
        subprocess.run([sys.executable, "-B", "configure.py"], cwd=workspace, check=True)
        subprocess.run(["blood", "--frozen", "build", "lando.main", "--release", "-o", "control"],
                       cwd=workspace, check=True)
        handler = workspace / "inspection"
        handler.mkdir()
        (handler / "commands.txt").write_text("\n".join(commands) + "\n")
        shutil.copy(HERE / "test/metadata.blood.in", handler / "run.blood")
        (handler / "package.blood").write_text(
            'Package { name: "inspection", caps: [], deps: [Dep { name: "sdk", caps: [] }, '
            'Dep { name: "support", caps: [] }] }')
        members.append("inspection")
        manifest("inspection")
        subprocess.run([sys.executable, "-B", "-c",
                        "from configure import write_routes; write_routes(('inspection',))"],
                       cwd=workspace, check=True)
    else:
        manifest("sdk")
    for args in (["lint"], ["test"], ["build", "lando.main", "--release", "-o", "lando"]):
        subprocess.run(["blood", "--frozen", *args], cwd=workspace, check=True)
    return workspace / "lando"


SAVED = b'trustedPlugins:\n  - "@lando/example"\n  - "Plugin-A"\ntrustedAuthoringRoots:\n  - "/synthetic/My Folder"\n'
CASES = [
    ("plugin:trust list", None, 0),
    ("meta:plugin:trust list --format=json", None, 0),
    ("plugin:trust list --format=yaml", None, 0),
    ("plugin:trust list -j", b"trustedPlugins:\ntrustedAuthoringRoots:\n", 0),
    ("plugin:trust list --renderer=plain", SAVED, 0),
    ("plugin:trust list", SAVED, 0),
    ("meta:plugin:trust list -j", SAVED, 0),
    ("--format json plugin:trust list", SAVED, 0),
    ("meta:plugin:trust list --format=yaml", SAVED, 0),
    ("plugin:trust --json list", b"broken: true", 0),
    ("plugin:trust list --json=trustedPlugins,kind", SAVED, 0),
    ("plugin:trust list --json=pluginName", SAVED, 0),
    ("plugin:trust list --json=kind,kind", SAVED, 1),
    ("plugin:trust list --json=unknown", SAVED, 1),
    ("plugin:trust list --json=foo1", SAVED, 1),
    ("plugin:trust list --json=bad-key", SAVED, 1),
    ("plugin:trust list --json=kind.foo", SAVED, 1),
    ("plugin:trust list --json trustedPlugins.0", SAVED, 1),
    ("plugin:trust list --json=pluginName.abc", SAVED, 1),
    ("plugin:trust list --json=pluginName,kind.foo", SAVED, 1),
    ("plugin:trust list --renderer=json --renderer=plain", SAVED, 0),
    ("plugin:trust list --format=yaml", b'trustedPlugins:\n  - "e"\n  - "E"\n  - "0xgo"\n', 0),
    ("plugin:trust list --json=kind --format=json", SAVED, 0),
    ("plugin:trust list --json trustedAuthoringRoots,kind", SAVED, 0),
    ("plugin:trust list --format=json", b"trustedPlugins: []\ntrustedAuthoringRoots: []", 0),
    ("plugin:trust list --format=yaml", b'trustedPlugins:\n  - "123abc"\n  - "-x"\n  - "e123"\n', 0),
    ("plugin:trust list -j", b"trustedPlugins:\n  - plugin-one\ntrustedAuthoringRoots:\n  - /synthetic", 0),
    ("plugin:trust list --renderer=json", b'trustedPlugins:\n  - "Zed"\n  - "Zed"\n  - "Alpha"\n', 0),
    ("plugin:trust list --format=json", 'trustedAuthoringRoots:\n  - "/synthetic/Été"\n'.encode(), 0),
    ("plugin:trust list --format=json", b"trustedAuthoringRoots:\n  - '/synthetic/with\"quote'\n", 0),
    ("plugin:trust list --format=json", SAVED.replace(b"\n", b"\r\n"), 0),
]


def execute(binary, args, data, reference):
    with tempfile.TemporaryDirectory() as tmp:
        env = environment(tmp)
        store = Path(env["LANDO_USER_CONF_ROOT"]) / "plugin-trust.yml"
        if reference and data is not None:
            store.parent.mkdir()
            store.write_bytes(data)
        result = subprocess.run([binary, *args.split()], cwd=tmp, env=env, capture_output=True,
                                timeout=15, input=b"" if reference or data is None else data)
        after = store.read_bytes() if store.exists() else None
        if after != (data if reference else None):
            raise AssertionError(f"Unexpected store change during {args}")
        return result.returncode, result.stdout, result.stderr


def compare(binary, reference):
    for args, data, expected in CASES:
        baseline = execute(reference, args, data, True)
        actual = execute(binary, args, data, False)
        if baseline[0] != expected or not baseline[1] or actual != baseline:
            raise AssertionError((args, baseline, actual))
    print(f"{len(CASES)} exact compiled inspection comparisons passed")
    # Never send a mutating command to the reference, even in a temporary home.
    for command in ("plugin:trust revoke demo", "plugin:trust demo", "plugin:trust list extra",
                    "plugin:trust list --dry-run", "plugin:trust list --help"):
        status, out, err = execute(binary, command, SAVED, False)
        if status != 2 or out or not err:
            raise AssertionError((command, status, out, err))
    for malformed in (SAVED + b"unknown: true", b"trustedPlugins: false", b"\xff", b"x" * 65537):
        status, out, err = execute(binary, "plugin:trust list", malformed, False)
        if status != 1 or out or err != b"Cannot inspect this plugin trust document.\n":
            raise AssertionError((status, out, err))
    print("9 native-only refusal cases passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, required=True)
    options = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        compare(build(Path(tmp)), options.baseline.resolve(strict=True))
