"""Check the pinned compiled TypeScript CLI against synthetic observations."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import stat
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
MANIFEST = json.loads((HERE / "reference.json").read_text())
CANARY = b"OracleCanaryValue"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify(source, binary):
    def git(*args):
        return subprocess.check_output(["git", "-C", source, *args], text=True).strip()

    require(platform.system() == "Linux" and platform.machine() == "x86_64",
            "The oracle capture requires Linux x64.")
    require(os.getuid() != 0, "Run the oracle as an unprivileged user.")
    require(git("rev-parse", "HEAD") == MANIFEST["revision"], "Wrong source revision.")
    require(git("rev-parse", "HEAD^{tree}") == MANIFEST["tree"], "Wrong source tree.")
    require(not git("status", "--porcelain"), "The oracle checkout must be clean.")
    require(digest(source / "bun.lock") == MANIFEST["lock_sha256"], "Wrong frozen lockfile.")
    require((source / ".bun-version").read_text().strip() == MANIFEST["bun"], "Wrong Bun pin.")
    actual = digest(binary)
    receipt = (source / "core/dist/lando.source-digest").read_text().splitlines()
    require(receipt == [MANIFEST["source_receipt"], actual],
            "The source receipt does not bind this executable to the oracle.")
    return actual


def snapshot(root):
    result = {}
    for path in sorted(root.rglob("*")):
        mode = path.lstat().st_mode
        if stat.S_ISREG(mode):
            value = digest(path)
        elif stat.S_ISDIR(mode):
            value = None
        else:
            raise ValueError("Unexpected special file in the fixture.")
        result[path.relative_to(root)] = (mode, value)
    return result


def run(binary, case):
    with tempfile.TemporaryDirectory(prefix="lando-oracle-", dir="/tmp") as tmp:
        root = Path(tmp)
        for name in ("app", "home", "shared", "tmp"):
            (root / name).mkdir()
        (root / ".lando.stop").touch()
        (root / "app/.lando.yml").write_text(case["landofile"])
        docker = f"unix://{root}/no-docker.sock"
        env = {
            "PATH": "/usr/bin:/bin",
            "HOME": str(root / "home"),
            "TMPDIR": str(root / "tmp"),
            "LANG": "C.UTF-8",
            "CI": "1",
            "NO_COLOR": "1",
            "GIT_CEILING_DIRECTORIES": str(root),
            "LANDO_PROVIDER": "podman",
            "LANDO_TEST_PODMAN_SOCKET": str(root / "no-engine.sock"),
            "LANDO_TEST_DOCKER_SOCKET": docker,
            "DOCKER_HOST": docker,
            "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
            **case["environment"],
        }
        for key, name in (("USER_CACHE", "cache"), ("USER_DATA", "data"),
                          ("USER_CONF", "conf"), ("SYSTEM_PLUGIN", "plugins")):
            env[f"LANDO_{key}_ROOT"] = str(root / name)
        before = snapshot(root)
        result = subprocess.run([binary, *case["argv"]], cwd=root / "app", env=env,
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
        after = snapshot(root)
        require(all(after.get(path) == value for path, value in before.items()),
                "An existing fixture entry changed.")
        writes = sorted({path.parts[0] for path in after.keys() - before.keys()})
        require(writes == case["may_write"], f"Unexpected fixture writes: {writes}")
        require(CANARY not in result.stdout + result.stderr, "A synthetic canary leaked.")
        if case["id"] == "destroy-preview":
            providers = json.loads(result.stdout)["result"]["inventory"]["providers"]
            require(all(row["runtime"]["state"] == "unknown" for row in providers),
                    "Destroy preview observed a provider endpoint.")
        return {
            "status": result.returncode,
            "stdout": result.stdout.replace(os.fsencode(root), b"<FIXTURE_ROOT>").decode("utf-8"),
            "stderr": result.stderr.replace(os.fsencode(root), b"<FIXTURE_ROOT>").decode("utf-8"),
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="clean upstream oracle checkout")
    parser.add_argument("binary", type=Path, help="compiled TypeScript CLI")
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    binary = args.binary.resolve(strict=True)
    binary_before = verify(source, binary)
    cases = json.loads((HERE / "cases.json").read_text())
    expected = json.loads((HERE / "expected.json").read_text())
    require(len(cases) == len(expected) == MANIFEST["compiled_cases"]
            and {case["id"] for case in cases} == set(expected), "Incorrect case inventory.")
    errors = []
    for case in cases:
        name = case["id"]
        try:
            actual = run(binary, case)
            require(actual["status"] == case["status"], f"Unexpected exit {actual['status']}.")
            differing = [key for key in actual if actual[key] != expected[name][key]]
            require(not differing, f"Different observation fields: {', '.join(differing)}")
        except (ValueError, OSError, subprocess.TimeoutExpired) as error:
            errors.append(name)
            print(f"FAIL {name} {error}")
        else:
            print(f"PASS {name}")
    require(digest(binary) == binary_before, "The oracle changed during execution.")
    print(f"{len(cases) - len(errors)}/{len(cases)} compiled TypeScript checks passed.")
    return bool(errors)


if __name__ == "__main__":
    raise SystemExit(main())
