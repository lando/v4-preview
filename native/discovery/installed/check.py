"""Independent synthetic comparisons. No plugin code or live registry reads."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from readonly.check import snapshot


def compare(work, reference):
    home = work / "home"
    app = home / "app with spaces"
    nested = app / "nested"
    nested.mkdir(parents=True)
    (app / ".lando.yml").write_text("name: metadata-demo\n")
    (home / ".lando.stop").touch()
    registries = {"system": home / "system/plugins", "user": home / "data/plugins", "app": app / ".lando/plugins"}
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_SYSTEM_PLUGIN_ROOT": str(home / "system"),
           "LANDO_CONFIG__TELEMETRY__ENABLED": "false"}
    for key in ["conf", "cache", "data"]:
        env[f"LANDO_USER_{key.upper()}_ROOT"] = str(home / key)

    (work / "driver.blood").write_text(f'''namespace discovery.driver
pub fn main() -> u8 needs {{ std.sys.Env, std.sys.Stdio, std.sys.Fs }} {{
    discovery.synthetic(std.os.args(), "4.0.0-dev+48d4e9187", "{home}")
}}
''')
    subprocess.run([HERE.parent / "workspace.sh", "installed", work], check=True)
    binary = work / "adapter"
    packages = set()
    layer_file = home / "layers.json"

    def install(tier, summary, name="fixture", command="zedprobe:sync", **options):
        root = home / f"package {len(packages)}"
        root.mkdir()
        packages.add(root)
        entry = dict(id=command, summary=summary, **options)
        manifest = dict(name=name, version="1.0.0", api=4, contributes=dict(commands=[entry]))
        (root / "package.json").write_text(json.dumps(dict(landoPlugin=manifest)))
        registry = registries[tier] / "registry.json"
        registry.parent.mkdir(exist_ok=True, parents=True)
        registry.write_text(json.dumps({name: dict(name=name, path=str(root))}))
        return registry, root / "package.json"

    def observe(registry):
        # Only files created by install() are eligible. No filesystem search,
        # plugin import, selection, alias resolution or collision logic here.
        try:
            entries = json.loads((registry / "registry.json").read_bytes())
        except (FileNotFoundError, ValueError):
            return []
        result = []
        for entry in entries.values():
            path = Path(entry["path"])
            assert path in packages
            try:
                result.append(json.dumps(json.loads((path / "package.json").read_bytes())["landoPlugin"]))
            except (FileNotFoundError, ValueError):
                continue
        return result

    count = 0

    def request(label, prefix="zedprobe:", expected=None, before=()):
        nonlocal count
        layers = {k: observe(v) for k, v in registries.items()}
        layers.update(version="4.0.0-dev+48d4e9187", home=str(home), app_root=str(app))
        layer_file.write_text(json.dumps(layers))
        state = snapshot(home)
        answers = []
        for exe, settings in [(reference, env), (binary, {"HOME": str(home)})]:
            r = subprocess.run([exe, "__internal:complete", "1", "bash", str(len(before) + 1), "lando", *before, prefix],
                               cwd=nested, env=settings, capture_output=True, timeout=10)
            assert snapshot(home) == state, label
            answers.append((r.returncode, r.stdout, r.stderr))
        assert answers[0] == answers[1] and answers[0][0] == 0 and not answers[0][2], (label, answers)
        if expected is not None:
            assert answers[0][1] == ("lando-completion 1 none\n" + expected).encode(), (label, answers)
        count += 1

    request("absent", expected="")
    system, _ = install("system", "System")
    request("system", expected="zedprobe:sync\tSystem\n")
    baseline = json.loads(layer_file.read_bytes())
    invalid = [None, "{", json.dumps(baseline | {"system": baseline["system"] * 129})]
    invalid.extend(json.dumps(baseline | {field: "unrelated"}) for field in ["version", "app_root", "home"])
    invalid.append(json.dumps(baseline | {"disabled": ["fixture"]}))
    for sample in invalid:
        if sample is None:
            layer_file.unlink()
        else:
            layer_file.write_text(sample)
        state = snapshot(home)
        r = subprocess.run([binary, "__internal:complete", "1", "bash", "1", "lando", "zedprobe:"],
                           cwd=nested, env={"HOME": str(home)}, capture_output=True, timeout=10)
        assert (r.returncode, r.stdout, r.stderr) == (0, b"lando-completion 1 none\n", b"")
        assert state == snapshot(home)
    print(len(invalid), "native-only fallback checks passed")
    layer_file.write_text(json.dumps(baseline))
    sibling = home / "sibling"
    sibling.mkdir()
    (sibling / ".lando.yml").write_text("name: sibling\n")
    for other in (sibling, home):
        state = snapshot(home)
        r = subprocess.run([binary, "__internal:complete", "1", "bash", "1", "lando", "zedprobe:"],
                           cwd=other, env={"HOME": str(home)}, capture_output=True, timeout=10)
        assert (r.returncode, r.stdout, r.stderr) == (0, b"lando-completion 1 none\n", b"")
        assert state == snapshot(home)
    user, _ = install("user", "User", aliases=["zednick"])
    request("user", expected="zedprobe:sync\tUser\n")
    request("output flags", "--", before=("zedprobe:sync",))
    request("formats", "--format=", before=("zedprobe:sync",))
    request("file fallback", "", before=("zedprobe:sync",))
    request("alias", "zednick", "zednick\tUser\n")
    local, manifest = install("app", "Application", topLevelAlias=True)
    request("app", expected="zedprobe:sync\tApplication\n")
    request("top level alias", "sync")
    request("shadowed alias", "zednick", "")
    manifest.write_text("{")
    request("bad package", expected="zedprobe:sync\tUser\n")
    local.write_text("{")
    request("bad registry", expected="zedprobe:sync\tUser\n")
    install("app", "Other", name="another")
    request("different owner same id", expected="zedprobe:sync\tUser\n")
    install("app", "Hidden", hidden=True)
    request("hidden", expected="")
    install("app", "Collision", command="app:start", aliases=["zedcollision"])
    request("built-in collision", "zedcollision", "")
    request("protected start", "start")
    install("app", "Bundled", name="another", command="db:export", aliases=["zedcollision"])
    request("bundled collision", "zedcollision", "")
    install("app", "Alias conflict", aliases=["start"])
    request("fixed alias", "start")
    install("app", "Reserved", aliases=["app", "scratch:other"])
    request("reserved prefix", "scratch:other")
    request("namespace head", "app")
    install("app", "Allowed", aliases=["app:zedextra", "github-actions"])
    request("app alias", "app:zedextra")
    request("plugin help topic", "github-actions")
    install("app", "Bad token", aliases=["bad\nname"])
    request("invalid alias", expected="zedprobe:sync\tUser\n")
    local.unlink()
    request("app removal", expected="zedprobe:sync\tUser\n")
    user.unlink()
    request("user removal", expected="zedprobe:sync\tSystem\n")
    system.unlink()
    request("all removed", expected="")
    print(count, "exact installed metadata replies, all fixture snapshots unchanged")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable Python assertions")
    with TemporaryDirectory(dir="/tmp", prefix="lando-installed-") as tmp:
        compare(Path(tmp), Path(sys.argv[1]).resolve(strict=True))
