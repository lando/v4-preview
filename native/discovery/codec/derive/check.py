"""Compare authored YAML derivation against the pinned offline upstream decoder."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
NATIVE = HERE.parents[2]
sys.path.insert(0, str(NATIVE / "acceptance"))
from cases import APP

PIN = "48d4e918701ed311fcef13826167c09619fdc4f2"
FILES = [
    *("engine/src/cache/" + name + ".ts" for name in (
        "command-index", "command-index-derive", "command-compiler",
        "command-index-source", "command-index-validation", "command-diagnostic-validation",
        "canonical", "tooling-run-summary",
    )),
    "sdk/src/digest/index.ts",
    "landofile/src/tooling-input-normalize.ts",
    "landofile/src/tooling-normalize.ts",
    "landofile/src/provenance.ts",
    "plugins/service-lando/src/services/postgres.ts",
    "plugins/service-lando/src/services/node-tooling.ts",
]


def stage(work, checkout):
    for name in FILES:
        pinned = subprocess.check_output(["git", "show", f"{PIN}:{name}"], cwd=NATIVE)
        assert (checkout / name).read_bytes() == pinned, name

    config = work / "config"
    config.mkdir()
    for path in (NATIVE / "config").glob("*.blood"):
        shutil.copy(path, config)
    package = (NATIVE / "config/package.blood").read_text()
    (config / "package.blood").write_text(package.replace('    toolchain: "0.0.26"\n', ""))
    shutil.copy(NATIVE / "config/package.lock", work)
    codec = work / "lcac"
    codec.mkdir()
    for path in (HERE.parent / "codec.blood", HERE.parent / "fingerprint.blood", HERE / "model.blood"):
        shutil.copy(path, codec)
    shutil.copy(HERE / "driver.blood.in", codec / "driver.blood")
    (codec / "package.blood").write_text("""Package {
    name: "lcac"
    entry: "lcac.main"
    caps: [.Stdio]
    deps: [Dep { name: "config", source: .Path { path: "../config" }, caps: [] }]
}
""")
    (work / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["lcac", "config"] }')
    for args in (["check"], ["lint", "lcac"], ["build", "lcac.main", "--release", "-o", "derive"]):
        subprocess.run(["blood", "--frozen", *args], cwd=work, check=True)
    oracle = work / "native-src/discovery/oracle.ts"
    oracle.parent.mkdir(parents=True)
    shutil.copy(HERE / "oracle.ts", oracle)
    for name in ("engine", "node_modules"):
        (work / name).symlink_to(checkout / name)
    return work / "derive", oracle


def exercise(work, checkout):
    native, oracle = stage(work, checkout)
    bun = Path(shutil.which("bun"))
    env = {"BUN_CONFIG_NO_INSTALL": "1"}
    assert subprocess.check_output([bun, "--version"], cwd=work, env=env).strip() == b"1.5.0"

    revisions = subprocess.check_output([native], input=b"revision", cwd=work, env={}, timeout=10)
    upstream_revisions = subprocess.check_output(
        [bun, "--no-install", oracle, "revision"], input=b"", cwd=work, env=env, timeout=15)
    assert json.loads(revisions) == json.loads(upstream_revisions)
    assert len(set(json.loads(revisions))) == 2

    def run(source, code=0):
        result = subprocess.run([native], input=json.dumps(source).encode(), cwd=work, env={},
                                timeout=10, capture_output=True)
        assert (result.returncode, result.stderr) == (code, b""), result
        if code:
            assert result.stdout == b"", result
        return result.stdout.decode()

    body = APP[".lando.yml"].decode()
    source = {
        "file": str(work / "synthetic app/.lando.yml"), "body": body,
        "version": "4.0.0-dev+48d4e9187", "modified": 1700000000000, "generated": 1700000004000,
    }
    second_task = "  verify:\n    service: db\n    cmd: echo verify\n"
    variants = {
        "original": body,
        "task name": body.replace("  lint:", "  verify:"),
        "service name": body.replace("web", "frontend"),
        "command argument": body.replace("echo lint", "echo check"),
        "program": body.replace("echo lint", "printf lint"),
        "service order": body.replace("  web:\n    type: node:22\n  db:\n    type: postgres\n",
                                      "  db:\n    type: postgres\n  web:\n    type: node:22\n"),
        "comment": "# generated fixture\n" + body,
        "description": body.replace("    cmd:", "    description: Verify project\n    cmd:"),
        "quoted description": body.replace("    cmd:", """    description: 'Check "web" before release'
    cmd:"""),
        "second task last": body + second_task,
        "second task first": body.replace("tooling:\n", "tooling:\n" + second_task),
        "mailpit": body.replace("tooling:\n", "  inbox:\n    type: mailpit\ntooling:\n"),
    }
    results = {}
    for label, authored in variants.items():
        sample = dict(source, body=authored)
        if label == "comment":
            sample.update(file=str(work / "another app/.lando.yml"), version="4.0.0-dev+probe",
                          modified=1700000050123.25, generated=1700000050400)
        wire = run(sample)
        assert bytes.fromhex(wire).startswith(b"LCAC")
        output = subprocess.check_output([bun, "--no-install", oracle], cwd=work, env=env,
                                         input=json.dumps({"source": sample, "hex": wire}).encode(),
                                         timeout=15)
        results[label] = json.loads(output)

    first = results["original"]
    for label, result in results.items():
        assert result["revision"] == first["revision"], label
        if label == "original":
            continue
        assert result["content"] != first["content"], label
        if label in ("service order", "comment"):
            assert result["tooling"] == first["tooling"], label
        else:
            assert result["tooling"] != first["tooling"], label
        if label in ("service order", "comment", "command argument", "mailpit"):
            assert result["fingerprint"] == first["fingerprint"], label
        else:
            assert result["fingerprint"] != first["fingerprint"], label

    left, right = results["second task last"], results["second task first"]
    assert left["content"] != right["content"]
    for key in ("tooling", "revision", "fingerprint"):
        assert left[key] == right[key], key

    refusals = [
        dict(source, **{key: "0" * 64})
        for key in ("tooling", "revision", "fingerprint", "content")
    ] + [
        dict(source, body=body.replace("echo lint", "[echo, lint]")),
        dict(source, body=body.replace("echo lint", "echo lint; echo other")),
        dict(source, body=body.replace("echo lint", "echo $HOME")),
        dict(source, body=body.replace("service: web", "service: missing")),
        dict(source, body=body + "includes: [other.yml]\n"),
        dict(source, body=body + body.split("tooling:\n", 1)[1]),
        dict(source, body=body.replace("  web:", "  web: &shared")
                              .replace("  db:\n    type: postgres", "  db: *shared")),
        dict(source, body=body + "    flags:\n      quiet:\n        boolean: true\n"),
        dict(source, file=str(work) + "/synthetic app/../.lando.yml"),
        dict(source, body=body.replace("  lint:", "  npm:")),
        dict(source, body=body.replace("    service: web", "    <<: {service: web}")),
        dict(source, body=body.split("tooling:\n", 1)[0] + "tooling: {}\n"),
    ]
    for sample in refusals:
        run(sample, 1)
    print(f"{len(results)} upstream decode and byte comparisons and {len(refusals)} refusals and two input revision comparisons passed")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Checks require assertions")
    checkout = Path(sys.argv[1]).resolve(strict=True)
    with TemporaryDirectory(dir="/tmp") as tmp:
        exercise(Path(tmp), checkout)
