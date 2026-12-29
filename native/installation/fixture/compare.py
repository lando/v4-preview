"""Test-only host supplies independent approved roots, settings and overrides."""
import re
import runpy
import secrets
from contextlib import contextmanager
import shutil
import sys
import tempfile
from pathlib import Path

NATIVE = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(NATIVE))
schema = runpy.run_path(str(NATIVE / "test-config-description.py"))
environment, invoke = schema["environment"], schema["invoke"]
HTTP, HTTPS = schema["HTTP"], schema["HTTPS"]
ROOTS = ("LANDO_USER_DATA_ROOT", "LANDO_USER_CONF_ROOT", "LANDO_USER_CACHE_ROOT", "LANDO_SYSTEM_PLUGIN_ROOT")
FILES = {
    "absent": None,
    "empty": "{}\n",
    "policy": "telemetry:\n  enabled: true\nlandofileLoad:\n  allowOutsideRoot: true\n",
    "mixed": "landofileLoad:\n  allowOutsideRoot: true\nrouter:\n  httpsPort: 8443\n",
    "ports": "router:\n  httpPort: 8080\n  httpsPort: 8443\n",
}
OVERRIDES = {
    "none": {}, "http": {HTTP: "8081"}, "https": {HTTPS: "8444"},
    "http-clash": {HTTP: "443"}, "https-clash": {HTTPS: "80"},
}


def roots_for(root, split):
    env = environment(str(root))
    if split:
        for name, child in zip(ROOTS, ["storage/durable", "home/preferences", "scratch files", "shared/addons"], strict=True):
            path = root / child
            path.parent.mkdir(exist_ok=True)
            env[name] = str(path)
        env["LANDO_CONFIG__TELEMETRY__ENABLED"] = "false"
    return env


@contextmanager
def disposable(split):
    # A letter-based random suffix could accidentally contain a blocked word.
    prefix = "public settings " if split else "disposable-"
    root = Path("/tmp") / f"{prefix}{secrets.randbits(96)}"
    root.mkdir(mode=0o700)
    try:
        yield root
    finally:
        shutil.rmtree(root)


def exercise(stage, rows, split):
    with disposable(split) as root:
        cwd = root / "projects" / "site"
        cwd.mkdir(parents=True)
        env = roots_for(root, split)
        paths = [env[key] for key in ROOTS]
        conf = Path(env["LANDO_USER_CONF_ROOT"])
        settings = conf / "config.yml"

        comparisons = refusals = 0

        def check(args, file, override, pattern=None):
            nonlocal comparisons
            assert FILES[file] == (settings.read_text() if settings.exists() else None)
            expected = invoke(stage, "reference", root, cwd, env | OVERRIDES[override], args)
            assert not expected[2] and expected[0] == int(override.endswith("-clash")), args
            if args[1] == "get":
                request = args[2]
            elif args[1] == "--source":
                request = "raw"
            elif args[1] == "validate":
                request = "validate"
            else:
                request = "config"
            # The observer receives no Lando settings via environment.
            actual = invoke(stage, "observer", root, cwd, {}, [request, file, override, *paths])
            assert actual == expected, (args, file, override, actual[0], expected[0])
            if pattern is not None:
                assert re.search(pattern, actual[1].decode()), args
            comparisons += 1

        runs = assertions = 0
        for args, extra, code, pattern in rows:
            if args[1] == "describe":
                continue
            override = "https-clash" if extra else "none"
            assert extra == OVERRIDES[override] and code == int(bool(extra))
            check(args, "absent", override, pattern)
            runs += 1
            assertions += int(pattern is not None)
        assert (runs, assertions) == (9, 6)

        for key in ["userConfRoot", "systemPluginRoot"]:
            check(["config", "get", key, "--format=json"], "absent", "none")
        check(["config", "validate", "--format=json"], "absent", "http-clash")
        for override in ["http", "https"]:
            check(["config", "--format=json"], "absent", override)
        conf.mkdir()
        for file in ["empty", "policy", "mixed", "ports"]:
            settings.write_text(FILES[file])
            check(["config", "--format=json"], file, "none")
            if file == "empty":
                check(["config", "--source", "raw", "--format=json"], file, "none")
            if file == "ports":
                for override in ["http", "https"]:
                    check(["config", "--format=json"], file, override)
                for override in ["http-clash", "https-clash"]:
                    check(["config", "validate", "--format=json"], file, override)

        def refuse(request, file, override, code, values=paths):
            nonlocal refusals
            result = invoke(stage, "observer", root, cwd, {}, [request, file, override, *values])
            assert result == (code, b"", b""), (request, file, override)
            refusals += 1

        refuse("config", "unknown", "none", 3)
        refuse("raw", "unknown", "none", 3)
        refuse("config", "ports", "unknown", 3)
        refuse("validate", "ports", "none", 2)
        refuse("raw", "ports", "none", 2)
        refuse("raw", "other", "none", 2)
        refuse("config", "ports", "multiple", 2)
        refuse("config", "ports", "http-clash", 2)
        refuse("password", "ports", "none", 2)
        for invalid in [paths[1], paths[1] + "/sub", "/private/secret/OpaqueCanary", "../bad", "/x" * 513]:
            refuse("config", "ports", "none", 2, [invalid, *paths[1:]])
        for invalid in ["/.ssh/OpaqueCanary", "/private/OpaqueCanary", "/api key/OpaqueCanary", "/pwd/OpaqueCanary"]:
            values = [paths[0], invalid, *paths[2:]]
            refuse("userConfRoot", "ports", "none", 2, values)
            refuse("validate", "ports", "https-clash", 2, values)
        assert (comparisons - runs, refusals) == (14, 22)
        print(f"Layout {'split' if split else 'siblings'}: {runs} guide invocations, {assertions} assertions, "
              f"{comparisons - runs} additional exact comparisons, {refusals} silent refusals")


if __name__ == "__main__":
    source, reference, observer = map(Path, sys.argv[1:])
    cases = list(schema["guide_cases"](source))
    with tempfile.TemporaryDirectory() as folder:
        stage = Path(folder)
        shutil.copy(reference, stage / "reference")
        shutil.copy(observer, stage / "observer")
        for split in [False, True]:
            exercise(stage, cases, split)
