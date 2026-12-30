"""Exercise the opt-in native CLI using only synthetic installed SDK v1 bytes."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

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
        assert all(x not in p.stdout + p.stderr for x in (
            str(base).encode(), b"SUMMARY_CANARY", b"PRIVATE_CANARY"))
        return p.stdout

    def inspect():
        return json.loads(invoke("plugin:inspect", command, "--format=json"))["result"]

    def run(challenge, *, status=0, tag=None):
        reply = json.loads(invoke("plugin:run", command, f"--confirm={challenge}", "--format=json", status=status))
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
    if disabled:
        assert "approvalChallenge" not in inspect()
        run(wrong, status=2)
        print("Default CLI refused execution and withheld challenges for SDK v1")
        return
    assert b"--confirm=CHALLENGE" in invoke("plugin:run", "--help")
    challenge = inspect()["approvalChallenge"]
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
    run(inspect()["approvalChallenge"], status=2, tag="SdkExecutionLimitError")
    entry.write_text(basic)
    assert run(inspect()["approvalChallenge"])["value"] == "hello from SDK v1"
    print("Opt-in SDK v1 CLI passed execution, denial, digest/inode changes, no host API, limits and recovery")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        check(Path(sys.argv[1]).resolve(strict=True), Path(tmp), disabled="--disabled" in sys.argv[2:])
