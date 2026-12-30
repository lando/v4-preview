"""Run the shipping installed-catalog route against disposable npm registry roots."""
import errno
import hashlib
import json
import pty
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from fixtures import environment


def check(binary, baseline, base, original=None):
    env = environment(str(base))
    app = base / "working"
    app.mkdir()
    stop = app / ".lando.stop"
    stop.touch()
    conf, system, user = (base / name for name in ("conf", "system", "data"))
    for root in (conf, system, user):
        root.mkdir()
    for root in (system, user):
        (root / "plugins").mkdir()
    name = "@synthetic/fixture"
    marker = base / "module-ran"

    def install(root, version, command):
        plugins = root / "plugins"
        path = plugins / name / version
        path.mkdir(parents=True)
        registry = plugins / "registry.json"
        registry.write_text(json.dumps({name: dict(name=name, version=version, path=str(path),
                                                  requestedSelector="latest", source="installed")}))
        desc = path / "package.json"
        desc.write_text(json.dumps(dict(name=name, version=version, landoPlugin=dict(
            name=name, version=version, api=4, entry="index.js",
            contributes=dict(commands=[dict(id=command, summary="SUMMARY_CANARY")])))))
        (path / "index.js").write_text(
            f"require('node:fs').writeFileSync({json.dumps(str(marker))}, 'ran');\n")
        return registry, desc

    exact = ("help", "--all", "--format=text")
    bare = ("help", "--all")
    alternatives = [("help", "--format=text", "--all"),
                    ("--format=text", "help", "--all"), ("help", "--all", "--format", "text")]
    comparisons = 0
    observed_regressions = 0

    def invoke(executable, args, settings, tty):
        if not tty:
            p = subprocess.run([executable, *args], cwd=app, env=settings, input=b"",
                               capture_output=True, timeout=10)
            return p.returncode, p.stdout, p.stderr
        with tempfile.TemporaryFile() as stderr:
            master, slave = pty.openpty()
            try:
                with subprocess.Popen([executable, *args], cwd=app, env=settings,
                                      stdin=subprocess.DEVNULL, stdout=slave, stderr=stderr) as p:
                    os.close(slave)
                    slave = -1
                    chunks = []
                    while True:
                        try:
                            chunk = os.read(master, 65536)
                        except OSError as error:
                            if error.errno != errno.EIO:
                                raise
                            break
                        if not chunk:
                            break
                        chunks.append(chunk)
                    code = p.wait(timeout=10)
                stderr.seek(0)
                return code, b"".join(chunks), stderr.read()
            finally:
                os.close(master)
                if slave >= 0:
                    os.close(slave)

    def run(status=0, args=exact, updates=None, tty=False, fallback=False, defaults=False):
        nonlocal comparisons, observed_regressions
        settings = env.copy()
        if defaults:
            settings = {k: v for k, v in env.items() if not k.startswith("LANDO_")}
        settings.update(updates or {})
        actual = invoke(binary, args, settings, tty)
        expected = invoke(baseline, args, settings, tty)
        rc, out, err = actual
        if fallback:
            assert actual == expected, (args, tty, rc, expected[0])
            comparisons += 1
            if original and invoke(original, args, settings, tty) != expected:
                observed_regressions += 1
        else:
            assert rc == status, (args, rc, err)
        assert not marker.exists()
        for value in (b"SUMMARY_CANARY", b"PRIVATE_CANARY", str(base).encode()):
            assert value not in out + err
        if fallback and args[0] in ("help", "--format=text"):
            assert b"synthetic:" not in out + err
        return out.decode()

    def inspect(command="synthetic:user", *, refused=False, updates=None):
        result = subprocess.run(
            [binary, "plugin:inspect", command, "--format=json"],
            cwd=app, env=env | (updates or {}), input=b"", capture_output=True, timeout=10,
        )
        assert result.returncode == (2 if refused else 0), result
        assert not result.stderr and not marker.exists()
        for value in (b"SUMMARY_CANARY", b"ENTRY_CANARY", b"PRIVATE_CANARY", str(base).encode()):
            assert value not in result.stdout
        payload = json.loads(result.stdout)
        assert payload["ok"] == (not refused)
        if refused:
            assert payload["error"]["_tag"] == "NativeUnsupportedError", payload
            assert command.encode() not in result.stdout
            return None
        assert payload["command"] == "meta:plugin:inspect"
        return payload["result"]

    for tty in (False, True):
        for args in [exact, bare, *alternatives]:
            run(args=args, tty=tty, fallback=True, defaults=True)

    assert "INSTALLED PLUGIN COMMANDS" not in run(fallback=True)
    run(fallback=True, tty=True)
    install(system, "1.0.0", "synthetic:system")
    assert "synthetic:system" in run() and "(system, discovered)" in run()
    assert "(system, discovered)" in run(args=("help", "synthetic:system"))
    registry, desc = install(user, "2.0.0", "synthetic:user")
    out = run()
    assert "synthetic:user" in out and "(user, discovered)" in out and "synthetic:system" not in out
    assert run(args=bare) == out
    run(args=bare, tty=True, fallback=True)
    assert run(updates={"LANDO_CONFIG__TELEMETRY__ENABLED": "false"}) == out
    run(updates={"LANDO_CONFIG__TELEMETRY__ENABLED": "true"}, fallback=True)
    for tty in (False, True):
        for args in alternatives:
            run(args=args, tty=tty, fallback=True)
    run(fallback=True, tty=True)
    entry = desc.with_name("index.js")
    entry_bytes = entry.read_bytes()
    observed = inspect()
    assert observed == dict(command="synthetic:user", package=name, version="2.0.0",
                            provenance="user", manifestSha256=hashlib.sha256(desc.read_bytes()).hexdigest(),
                            entrySha256=hashlib.sha256(entry_bytes).hexdigest(), entry="index.js",
                            manifestApi=4, implementation="discovered", execution="unavailable")
    inspect("synthetic:system", refused=True)
    inspect("PRIVATE_CANARY:missing", refused=True)
    inspect(refused=True, updates={"LANDO_CONFIG__DISABLE_PLUGINS": json.dumps([name])})
    inspect(refused=True, updates={"LANDO_CONFIG__PLUGINS": "PRIVATE_CANARY"})
    entry.write_bytes(entry_bytes + b"// ENTRY_CANARY")
    assert inspect()["entrySha256"] == hashlib.sha256(entry.read_bytes()).hexdigest()
    entry.unlink()
    inspect(refused=True)
    outside_entry = base / "outside.js"
    outside_entry.write_bytes(entry_bytes)
    entry.symlink_to(outside_entry)
    inspect(refused=True)
    entry.unlink()
    os.mkfifo(entry)
    inspect(refused=True)
    entry.unlink()
    os.link(outside_entry, entry)
    inspect(refused=True)
    entry.unlink()
    entry.write_bytes(b"x" * 16385)
    inspect(refused=True)
    entry.write_bytes(entry_bytes)
    manifest_bytes = desc.read_bytes()
    desc.write_bytes(manifest_bytes.replace(b"synthetic:user", b"plugin:inspect"))
    inspect("plugin:inspect", refused=True)
    assert "lando plugin:inspect COMMAND" in run(args=("plugin:inspect", "--help"))
    desc.write_bytes(manifest_bytes.replace(b"index.js", b"index.ts"))
    inspect(refused=True)
    desc.write_bytes(manifest_bytes)
    run(fallback=True, args=("synthetic:user", "--trust-project"))
    run(status=2, args=("plugin:inspect", "synthetic:user", "--format=json", "--trust-project"))
    for args in [("plugin:inspect", "--help"), ("help", "plugin:inspect"), ("help", "meta:plugin:inspect")]:
        guide = run(args=args)
        assert ("lando plugin:inspect COMMAND --format=json" in guide or
                "lando plugin:inspect COMMAND [--input=TEXT] --format=json" in guide)
        assert "Reports manifest and entry digests." in guide
        assert "synthetic:" not in guide
    assert "plugin:inspect" in run(args=("help", "plugin"))
    run(status=2, args=("plugin:inspect",))
    run(status=2, args=("plugin:inspect", "synthetic:user"))
    run(status=2, args=("plugin:inspect", "synthetic:user", "--format=text"))
    run(status=2, args=("plugin:inspect", "synthetic:user", "--format=json", "--unsafe"))
    assert not marker.exists()
    out = run(updates={"LANDO_CONFIG__DISABLE_PLUGINS": json.dumps([name])})
    assert "synthetic:" not in out
    run(fallback=True, updates={"LANDO_CONFIG__DISABLE_PLUGINS": "false"})
    run(fallback=True, updates={"LANDO_CONFIG__DISABLE_PLUGINS": '["@lando/service-lando"]'})
    run(fallback=True, updates={"LANDO_CONFIG__PLUGINS": "PRIVATE_CANARY"})
    run(fallback=True, args=("synthetic:user",))
    assert "(user, discovered)" in run(args=("synthetic:user", "--help"))
    body = desc.read_bytes()
    desc.write_bytes(body.replace(b'"2.0.0"', b'"9.0.0"'))
    run(fallback=True)
    desc.unlink()
    run(fallback=True)
    target = base / "outside.json"
    target.write_bytes(body)
    desc.symlink_to(target)
    run(fallback=True)
    desc.unlink()
    authored = json.loads(body)
    command = authored["landoPlugin"]["contributes"]["commands"][0]
    command["aliases"] = ["synthetic-alias"]
    desc.write_text(json.dumps(authored))
    for args in (bare, exact):
        visible = run(args=args)
        assert "synthetic:user" in visible and "(aliases: synthetic-alias)" in visible
    inspect(refused=True)
    del command["aliases"]
    command["hidden"] = True
    desc.write_text(json.dumps(authored))
    assert "synthetic:" not in run()
    desc.write_bytes(body)
    wire = registry.read_bytes()
    # A package left on disk after unregistration no longer shadows system.
    registry.write_text("{}")
    for args in (exact, bare):
        visible = run(args=args)
        assert "synthetic:system" in visible and "synthetic:user" not in visible
    assert desc.read_bytes() == body and entry.read_bytes() == entry_bytes
    legacy = json.loads(wire)
    del legacy[name]["source"]
    del legacy[name]["requestedSelector"]
    registry.write_text(json.dumps(legacy))
    for args in (exact, bare):
        run(args=args, fallback=True)
    registry.write_bytes(wire[:-1] + b',' + wire[1:])
    run(fallback=True)
    registry.write_bytes(wire.replace(str(user).encode(), str(system).encode()))
    run(fallback=True)
    registry.write_bytes(wire)
    config = conf / "config.yml"
    config.write_text("disablePlugins: []\n")
    run(fallback=True)
    config.unlink()
    (app / ".lando.yml").write_text("name: other\n")
    run(fallback=True)
    (app / ".lando.yml").unlink()
    stop.unlink()
    run(fallback=True)

    run(args=bare, fallback=True)

    source = app / ".lando.yml"
    source.write_text("name: fixture\n")
    assert "(user, discovered)" in run(args=bare)
    anchor = app / ".lando"
    anchor.mkdir()
    local_registry, local_manifest = install(anchor, "3.0.0", "synthetic:app")
    local_wire = local_registry.read_bytes()
    local_body = local_manifest.read_bytes()
    for args in (bare, exact):
        out = run(args=args)
        assert "synthetic:app" in out and "(app, discovered)" in out
        assert "synthetic:user" not in out and "synthetic:system" not in out
    def tab(prefix):
        return ("__internal:complete", "1", "bash", "1", "lando", prefix)

    assert run(args=tab("synthetic:")) == "lando-completion 1 none\nsynthetic:app\n"
    declared = json.loads(run(args=("help", "synthetic:app", "--format=json")))
    assert declared["result"] == dict(command="synthetic:app", package=name, version="3.0.0",
                                      provenance="app", implementation="discovered", inputs="unknown")
    alias_body = json.loads(local_body)
    declaration = alias_body["landoPlugin"]["contributes"]["commands"][0]
    declaration["aliases"] = ["sample-app", "help", "app:worktree:list", "experimental:config:fold"]
    local_manifest.write_text(json.dumps(alias_body))
    assert "(app, discovered)" in run(args=("sample-app", "--help"))
    for args in (bare, exact):
        disabled_out = run(args=args, updates={"LANDO_CONFIG__DISABLE_PLUGINS": json.dumps([name])})
        assert "synthetic:app" not in disabled_out and "sample-app" not in disabled_out
    for args in (bare, exact):
        visible = run(args=args)
        assert "synthetic:app" in visible and "(aliases: sample-app)" in visible
        assert "synthetic:user" not in visible and "synthetic:system" not in visible
    declaration["aliases"].append("synthetic:other")
    rival = dict(id="synthetic:other", summary="SUMMARY_CANARY", aliases=["sample-app", "example-extra"])
    alias_body["landoPlugin"]["contributes"]["commands"].append(rival)
    local_manifest.write_text(json.dumps(alias_body))
    visible = run(args=bare)
    assert visible.count("sample-app") == 1 and visible.count("synthetic:other") == 1
    assert "(aliases: example-extra)" in visible
    declaration["aliases"].pop()
    alias_body["landoPlugin"]["contributes"]["commands"].pop()
    local_manifest.write_text(json.dumps(alias_body))
    assert run(args=tab("sample-")) == "lando-completion 1 none\nsample-app\n"
    run(args=("help", "help"), fallback=True)
    run(args=tab("app:worktree:"), fallback=True)
    run(args=tab("experimental:"), fallback=True)
    run(args=("help", "app:worktree:list"), fallback=True)
    declaration["hidden"] = True
    local_manifest.write_text(json.dumps(alias_body))
    assert "synthetic:app" not in run(args=bare) and "sample-app" not in run(args=exact)
    run(status=2, args=("sample-app", "--help"))
    run(args=tab("sample-"), fallback=True)
    declaration["hidden"] = False
    declaration["id"] = "app:worktree:create"
    local_manifest.write_text(json.dumps(alias_body))
    assert "@synthetic/fixture" not in run(args=bare)
    run(args=tab("sample-"), fallback=True)
    run(args=("help", "app:worktree:create"), fallback=True)
    local_manifest.write_bytes(local_body)
    run(args=tab("synthetic:"), updates={"LANDO_CONFIG__DISABLE_PLUGINS": json.dumps([name])}, fallback=True)
    run(args=("__internal:complete", "1", "bash", "2", "lando", "unknown", ""), fallback=True)
    assert "synthetic:app" not in run(args=bare, updates={"LANDO_CONFIG__DISABLE_PLUGINS": json.dumps([name])})
    inspect("synthetic:app", refused=True)
    local_registry.unlink()
    assert "synthetic:user" in run(args=bare)
    assert local_manifest.read_bytes() == local_body
    local_registry.write_bytes(local_wire)
    local_registry.write_bytes(local_wire.replace(str(anchor).encode(), str(system).encode()))
    run(args=bare, fallback=True)
    local_registry.write_bytes(local_wire)
    local_manifest.write_bytes(local_body.replace(b'"3.0.0"', b'"9.0.0"'))
    run(args=bare, fallback=True)
    local_manifest.write_bytes(local_body)
    source.write_text("name: fixture\nplugins: []\n")
    run(args=bare, fallback=True)
    source.write_text("name: fixture\n")
    competing = app / ".lando.local.yml"
    competing.touch()
    run(args=bare, fallback=True)
    competing.unlink()
    relocated = base / "relocated-app-state"
    anchor.rename(relocated)
    anchor.symlink_to(relocated, target_is_directory=True)
    run(args=bare, fallback=True)
    assert not marker.exists()
    print("App-local listing, supersession, unregister, foreign path and alternate-layer refusals passed")
    print(f"{comparisons} byte-exact baseline fallback checks, {observed_regressions} original candidate regressions")
    print("Installed catalog CLI passed absence, provenance, precedence, disables and refusal controls")
    print("Inspection passed digest, entry replacement, missing and symlink checks with no module execution")


if __name__ == "__main__":
    if sys.platform != "linux" or os.geteuid() == 0 or os.getuid() != os.geteuid():
        raise SystemExit("Requires an ordinary Linux user")
    with tempfile.TemporaryDirectory() as tmp:
        paths = [Path(arg).resolve(strict=True) for arg in sys.argv[1:]]
        check(paths[0], paths[1], Path(tmp), paths[2] if len(paths) > 2 else None)
