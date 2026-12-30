"""Exercise the opt-in native CLI using only synthetic installed SDK v1 bytes."""
import ctypes
import json
import os
import re
import socket
from pathlib import Path
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from fixtures import environment


def check(binary, base, *, disabled=False):
    env = environment(str(base))
    cwd, conf, system, data = (base / name for name in ("working", "conf", "system", "data"))
    for root in (cwd, conf, system, data):
        root.mkdir()
    (cwd / ".lando.stop").touch()
    command, owner, version = "synthetic:run", "@synthetic/runner", "1.0.0"
    root = data / "plugins"
    package = root / owner / version
    package.mkdir(parents=True)
    (root / "registry.json").write_text(json.dumps({owner: dict(
        name=owner, version=version, path=str(package), requestedSelector="latest", source="installed")}))
    manifest = dict(name=owner, version=version, landoPlugin=dict(
        name=owner, version=version, api=4, entry="index.js",
        contributes=dict(commands=[dict(id=command, summary="SUMMARY_CANARY")])))
    path = package / "package.json"
    entry = package / "index.js"

    def invoke(*args, status=0):
        p = subprocess.run([binary, *args], cwd=cwd, env=env, input=b"",
                           capture_output=True, timeout=5)
        assert p.returncode == status, (args, p.returncode, p.stdout, p.stderr)
        if args[0] in ("plugin:run", "plugin:inspect", "meta:plugin:run", "meta:plugin:inspect") and args[-1] == "--format=json":
            assert len(p.stdout) <= 1024, "unbounded synthetic SDK response"
        assert all(x not in p.stdout + p.stderr for x in (
            str(base).encode(), b"SUMMARY_CANARY", b"PRIVATE_CANARY"))
        return p.stdout

    def inspect(input_text=None, spelling="plugin:inspect"):
        flags = [] if input_text is None else [f"--input={input_text}"]
        return json.loads(invoke(spelling, command, *flags, "--format=json"))["result"]

    def run(challenge, *, status=0, tag=None, input_text=None, spelling="plugin:run"):
        flags = [] if input_text is None else [f"--input={input_text}"]
        reply = json.loads(invoke(spelling, command, f"--confirm={challenge}", *flags,
                                  "--format=json", status=status))
        assert reply["ok"] == (status == 0)
        if tag:
            assert reply["error"]["_tag"] == tag, reply
        return reply.get("result")

    # API 4 by itself offers no executable challenge, even in the opt-in build.
    path.write_text(json.dumps(manifest))
    basic = '(() => "hello from SDK v1")'
    entry.write_text(basic)
    assert "approvalChallenge" not in inspect()
    wrong = "v1-" + "0" * 64
    run(wrong, status=2)
    for contract in (dict(api=2, capabilities=[]), dict(api=1, capabilities=["filesystem"])):
        manifest["landoNativeSdk"] = contract
        path.write_text(json.dumps(manifest))
        assert "approvalChallenge" not in inspect()
        run(wrong, status=2)
    manifest["landoNativeSdk"] = dict(api=1, capabilities=[])
    path.write_text(json.dumps(manifest))
    direct = subprocess.run([binary, "__internal:sdk-worker-v1"], env={}, cwd=cwd,
                            capture_output=True, timeout=5)
    assert (direct.returncode, direct.stdout, direct.stderr) == (2, b"", b"")
    assert b"__internal:sdk-worker-v1" not in invoke("help", "--all")
    static_entry = Path(__file__).with_name("static-service-fixture.js").read_bytes()
    static_profile = dict(api=1, capabilities=[], input="public-text-v1", result="static-service-v1")
    if disabled:
        assert inspect(spelling="meta:plugin:inspect") == inspect()
        run(wrong, spelling="meta:plugin:run", status=2, tag="NativeUnsupportedError")
        assert "approvalChallenge" not in inspect()
        run(wrong, status=2)
        manifest["landoNativeSdk"] = static_profile
        path.write_text(json.dumps(manifest))
        entry.write_bytes(static_entry)
        invoke("plugin:inspect", command, "--input=hugo", "--format=json", status=2)
        run(wrong, input_text="hugo", status=2)
        print("Default CLI refused execution and withheld challenges for SDK v1")
        return
    assert b"--confirm=CHALLENGE" in invoke("plugin:run", "--help")
    challenge = inspect()["approvalChallenge"]
    assert invoke("meta:plugin:inspect", command, "--format=json") == invoke(
        "plugin:inspect", command, "--format=json")
    flags = (command, f"--confirm={challenge}", "--format=json")
    assert invoke("meta:plugin:run", *flags) == invoke("plugin:run", *flags)
    run(wrong, spelling="meta:plugin:run", status=2)
    assert run(challenge) == dict(sdkApi=1, command=command, value="hello from SDK v1")
    assert inspect()["approvalChallenge"] == challenge
    assert run(challenge) == dict(sdkApi=1, command=command, value="hello from SDK v1")
    run(wrong, status=2)
    invoke(command, "--trust-project", status=2)

    entry.write_text('(() => "changed")')
    run(challenge, status=2)
    assert run(inspect()["approvalChallenge"])["value"] == "changed"
    token = inspect()["approvalChallenge"]
    replacement = package / "next.js"
    replacement.write_bytes(entry.read_bytes())
    replacement.replace(entry)
    run(token, status=2)
    token = inspect()["approvalChallenge"]
    path.write_text(json.dumps(manifest) + "\n")
    run(token, status=2)
    token = inspect()["approvalChallenge"]
    env["LANDO_CONFIG__DISABLE_PLUGINS"] = json.dumps([owner])
    run(token, status=2)
    del env["LANDO_CONFIG__DISABLE_PLUGINS"]

    bad = [
        '(() => process.env.PRIVATE_CANARY)',
        '(() => require("node:fs"))',
        '(() => fetch("https://invalid.invalid"))',
        '(() => Math.random())',
        '(() => new Date())',
        '(() => { let x = []; while (true) x.push("x".repeat(8192)); })',
        '(() => "A".repeat(10000000).length === 10000000 ? "allocated" : "unexpected")',
        '(() => "A".repeat(257))',
        '(() => "\\n")',
        '(() => { throw new Error("PRIVATE_CANARY"); })()',
    ]
    for source in bad:
        entry.write_text(source)
        # Inspect must succeed even when evaluating the entry would fail.
        token = inspect()["approvalChallenge"]
        invoke("plugin:run", "--help")
        run(token, status=2)
    entry.write_text('(() => { while (true) {} })')
    token = inspect()["approvalChallenge"]
    start = time.monotonic()
    run(token, status=2, tag="SdkExecutionLimitError")
    assert time.monotonic() - start < 2, "compiled re-exec budget refusal exceeded test slack"
    entry.write_text(basic)
    assert run(inspect()["approvalChallenge"])["value"] == "hello from SDK v1"
    # A user-facing text workflow with a bundled fixture, and exact value binding.
    manifest["landoNativeSdk"]["input"] = "public-text-v1"
    path.write_text(json.dumps(manifest))
    entry.write_bytes(Path(__file__).with_name("label-fixture.js").read_bytes())
    text = "  Sample App  "
    challenge = inspect(text)["approvalChallenge"]
    assert "approvalChallenge" not in inspect()
    assert run(challenge, input_text=text) == dict(sdkApi=1, command=command, value="fixture-sample-app")
    run(challenge, input_text="Other App", status=2)
    run(challenge, status=2)
    run(challenge, input_text="x" * 65, status=2)
    run(challenge, input_text="-", status=2)
    run(challenge, input_text="bad\nvalue", status=2)

    manifest["landoNativeSdk"] = static_profile
    path.write_text(json.dumps(manifest))
    entry.write_bytes(static_entry)
    assert "approvalChallenge" not in inspect()
    hugo = inspect("hugo")
    assert inspect("hugo", spelling="meta:plugin:inspect") == hugo
    assert hugo["resultProfile"] == "static-service-v1"
    token = hugo["approvalChallenge"]
    run(token, input_text="alternate", status=2, tag="NativeUnsupportedError")
    run(wrong, input_text="hugo", status=2, tag="NativeUnsupportedError")
    # Compare with the actual bundled recipe emitted by the compiled CLI.
    with tempfile.TemporaryDirectory(dir=base) as recipe_tmp:
        recipe_root = Path(recipe_tmp)
        recipe_cwd = recipe_root / "synthetic app"
        recipe_cwd.mkdir()
        (recipe_root / ".lando.stop").touch()
        description = subprocess.run([binary, "recipes:describe", "hugo", "--format=json"],
                                     cwd=recipe_cwd, env=environment(recipe_tmp), capture_output=True,
                                     stdin=subprocess.DEVNULL, timeout=5, check=True)
        landofile = json.loads(description.stdout)["result"]["preview"]["landofile"]
        authored = re.search(r"(?m)^  web:\n((?:^    .+\n)+)", landofile).group(1)
        fields = dict(re.findall(r"(?m)^    (type|webroot): (.+)$", authored))
        assert fields == dict(type="static:nginx", webroot="public")
    expected = dict(name="web", type=fields["type"], port=80, webroot=fields["webroot"])
    assert run(token, input_text="hugo", spelling="meta:plugin:run") == dict(
        sdkApi=1, command=command, profile="static-service-v1", contribution=expected,
        plan=dict(typeId="static", artifact="nginx:1.30-alpine", port=80))
    app_source = cwd / ".lando.yml"
    app_source.write_text("name: private-fixture\n")
    invoke("plugin:inspect", command, "--input=hugo", "--format=json", status=2)
    run(token, input_text="hugo", status=2, tag="NativeUnsupportedError")
    app_source.unlink()
    alternative = dict(name="web", type="static:caddy", port=8080, webroot="dist")
    other = inspect("alternate")["approvalChallenge"]
    assert run(other, input_text="alternate")["contribution"] == alternative
    alt_json = json.dumps(alternative, separators=(",", ":"))
    entry.write_text(f"(() => {json.dumps(alt_json)})")
    run(token, input_text="hugo", status=2, tag="NativeUnsupportedError")
    assert run(inspect("hugo")["approvalChallenge"], input_text="hugo") == dict(
        sdkApi=1, command=command, profile="static-service-v1", contribution=alternative,
        plan=dict(typeId="static:caddy", artifact="caddy:2-alpine", port=8080))

    for difference in (dict(name="Bad"), dict(type="redis"), dict(port=0), dict(port=65536),
                       dict(port="80"), dict(webroot="../PRIVATE_CANARY"), dict(webroot="/app"),
                       dict(image="PRIVATE_CANARY"), dict(shell="PRIVATE_CANARY"),
                       dict(mounts=[]), dict(environment={}), dict(provider="PRIVATE_CANARY")):
        payload = json.dumps(expected | difference, separators=(",", ":"))
        entry.write_text(f"(() => {json.dumps(payload)})")
        run(inspect("hugo")["approvalChallenge"], input_text="hugo", status=2, tag="NativeUnsupportedError")
    for payload in (alt_json.replace('"port":8080', '"port":8080,"port":8080'),
                    alt_json.replace('"port":8080', '"port":8080.0'),
                    alt_json.replace('"webroot"', r'"web\u0072oot"'),
                    alt_json + " ", alt_json + "{}", "x" * 257):
        entry.write_text(f"(() => {json.dumps(payload)})")
        run(inspect("hugo")["approvalChallenge"], input_text="hugo", status=2, tag="NativeUnsupportedError")
    entry.write_text('(() => { throw new Error("PRIVATE_CANARY"); })()')
    run(inspect("hugo")["approvalChallenge"], input_text="hugo", status=2, tag="NativeUnsupportedError")
    entry.write_bytes(static_entry)
    for bad_profile in ("unsupported", "", None):
        path.write_text(json.dumps(manifest | {"landoNativeSdk": static_profile | {"result": bad_profile}}))
        invoke("plugin:inspect", command, "--input=hugo", "--format=json", status=2)
        run(token, input_text="hugo", status=2, tag="NativeUnsupportedError")
    path.write_text(json.dumps(manifest | {"landoNativeSdk": static_profile | {"result": "text-v1"}}))
    text_profile = inspect("hugo")
    assert "resultProfile" not in text_profile
    assert json.loads(run(text_profile["approvalChallenge"], input_text="hugo")["value"]) == expected
    print("Static-service contribution passed both adapters, independently chosen output and refusal controls")

    # A direct entry request and a foreign executable socket peer both refuse.
    parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    with parent, child:
        child.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        libc = ctypes.CDLL(None, use_errno=True)
        pid = os.fork()
        if pid == 0:
            if libc.prctl(38, 1, 0, 0, 0):
                os._exit(99)
            os.dup2(child.fileno(), 3, inheritable=True)
            os.execve(binary, [str(binary), "__internal:sdk-worker-v1"], {})
        assert os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) == 2
    print("Clean opt-in worker passed public text, exact challenge, direct-entry refusal, SDK limits and recovery")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        check(Path(sys.argv[1]).resolve(strict=True), Path(tmp), disabled="--disabled" in sys.argv[2:])
