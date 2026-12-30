"""Compare selected raw settings in disposable installations under a real Linux user."""
import json
import os
import runpy
import shutil
import sys
import tempfile
from pathlib import Path

from fixtures import environment
from smoke import ROOT

helpers = runpy.run_path(str(Path(__file__).with_name("test-raw-log-level.py")))
create = helpers["create"]
invoke = helpers["invoke"]
CANARY = helpers["CANARY"]
DIRECT = helpers["DIRECT"]
UNSUPPORTED = {
    "json": (2, helpers["UNSUPPORTED_STDOUT"], b""),
    "yaml": (2, b"", b"This operation is unavailable in the native preview. This build cannot do this. Change or remove the options you passed, or use another command.\n"),
}
MISSING = object()
SELECTORS = (
    "logLevel", "telemetry.enabled", "router.enabled", "router.portHelper",
    "router.httpPort", "router.httpsPort",
)


def command(key, output, joined):
    source = ["--source=raw"] if joined else ["--source", "raw"]
    return ["meta:config", "get", key, *source, f"--format={output}"]


def exercise(stage, base, layout):
    cwd = base / layout
    cwd.mkdir(mode=0o700)
    conf = cwd / "installation settings"
    conf.mkdir(mode=0o700)
    file = conf / "config.yml"
    env = environment(str(base)) | {DIRECT: str(conf), "HOME": str(cwd)}
    for key in ("LANDO_USER_DATA_ROOT", "LANDO_USER_CACHE_ROOT", "LANDO_SYSTEM_PLUGIN_ROOT"):
        Path(env[key]).mkdir()

    exact_count = refusal_count = 0

    def exact(key, value):
        nonlocal exact_count
        for output in UNSUPPORTED:
            for joined in (False, True):
                args = command(key, output, joined)
                expected = invoke(stage, "reference", base, cwd, env, args)
                actual = invoke(stage, "native", base, cwd, env, args)
                assert actual == expected and actual[0] == 0 and not actual[2], (
                    layout, args, value, actual[0], expected[0],
                )
                if output == "json":
                    wanted = {"subcommand": "get", "key": key, "format": output}
                    if value is not MISSING:
                        wanted["value"] = value
                    assert json.loads(actual[1])["result"] == wanted, (layout, args, value)
                exact_count += 1

    def refuse(key, *, label, profile=env, change=lambda args: args):
        nonlocal refusal_count
        for output, expected in UNSUPPORTED.items():
            args = change(command(key, output, True))
            actual = invoke(stage, "native", base, cwd, profile, args)
            assert actual == expected, (layout, label, output, actual[0])
            refusal_count += 1

    for level in ("none", "error", "warn", "info", "debug", "trace"):
        create(file, f"logLevel: {level}\n".encode())
        exact("logLevel", level)
        file.unlink()

    mixed = (
        b"router:\n  httpsPort: 65535\n  portHelper: false\n  httpPort: 1\n  enabled: true\n"
        b"logLevel: error\ntelemetry:\n  enabled: true\n"
    )
    for body, values in [
        (mixed, ("error", True, True, False, 1, 65535)),
        (b"telemetry:\r\n  enabled: false\r\nrouter:\r\n  enabled: false\r\n"
         b"  portHelper: true\r\n  httpsPort: 80\r\n  httpPort: 443\r\nlogLevel: warn\r\n",
         ("warn", False, False, True, 443, 80)),
        (b"router:\n  httpPort: 8080\n  httpsPort: 8080", (MISSING, MISSING, MISSING, MISSING, 8080, 8080)),
        (b"router:\n   enabled: false", (MISSING, MISSING, False, MISSING, MISSING, MISSING)),
    ]:
        create(file, body)
        for key, value in zip(SELECTORS, values, strict=True):
            exact(key, value)
        file.unlink()

    valid = b"router:\n  httpPort: 8080\n"
    private = f"password: {CANARY}\n".encode()
    invalid = b"telemetry:\n  enabled: FALSE\n"
    for label, body in [
        ("private before", private + valid), ("private after", valid + private),
        ("invalid sibling before", invalid + valid), ("invalid sibling after", valid + invalid),
        ("private router sibling before", b"router:\n  " + private + b"  httpPort: 8080\n"),
        ("private router sibling after", valid + b"  " + private),
        ("literal dot", b"router.httpPort: 8080\n"),
        ("duplicate leaf", valid + b"  httpPort: 9090\n"),
        ("duplicate section", valid + b"router:\n  httpsPort: 9090\n"),
        ("duplicate scalar", valid + b"logLevel: info\nlogLevel: warn\n"),
        ("empty file", b""), ("empty map", b"router:\n"),
        ("empty value", b"router:\n  httpPort:\n"),
        ("merge", valid + b"  <<: {httpsPort: 8090}\n"),
        ("nested", valid + b"  httpsPort:\n    other: 8080\n"),
        ("list", valid + b"  httpsPort: [8080]\n"),
        ("flow", b"router: {httpPort: 8080}\n"),
        ("comment canary", valid + f"# {CANARY}\n".encode()),
        ("non ASCII", valid + "logLeveℓ: info\n".encode()),
        ("inconsistent indentation", b"router:\n   httpPort: 8080\n  httpsPort: 9090\n"),
        ("oversize", valid + b"logLevel: info".ljust(257)),
        *((f"port spelling {value!r}", b"router:\n  httpPort: " + value + b"\n")
          for value in (b"0", b"-1", b"65536", b"99999999999999999999999999999", b"+1",
                        b"01", b"1.0", b"1e1", b"0x10", b"'80'", b'"80"', b"true")),
        *((f"boolean spelling {value!r}", valid + b"  enabled: " + value + b"\n")
          for value in (b"True", b"FALSE", b"yes", b"off", b"0", b"'false'", b"null")),
    ]:
        create(file, body)
        refuse("router.httpPort", label=label)
        file.unlink()

    create(file, mixed)
    overlay = conf / "config.d"
    overlay.mkdir(mode=0o700)
    refuse("router.httpPort", label="empty drop-in directory")
    entry = overlay / "20-public.yml"
    create(entry, b"router:\n  httpPort: 8280\n")
    refuse("router.httpPort", label="populated drop-in directory")
    entry.unlink()
    overlay.rmdir()
    overlay.symlink_to(cwd / "missing")
    refuse("router.httpPort", label="dangling drop-in symlink")
    overlay.unlink()

    for key in ("router", "router[httpPort]", "router..httpPort", "router.httpport",
                "router.httpPort.value", "router.httpPort[0]", f"router.{CANARY}",
                "--help", "--version", f"--log-level={CANARY}"):
        refuse(key, label="unsupported selector")
    for label, transform in [
        ("alias", lambda args: ["config", *args[1:]]),
        ("appended help", lambda args: [*args, "--help"]),
        ("appended log level", lambda args: [*args, f"--log-level={CANARY}"]),
        ("log level before format", lambda args: [*args[:-1], f"--log-level={CANARY}", args[-1]]),
        ("log level before source", lambda args: [*args[:3], f"--log-level={CANARY}", *args[3:]]),
        ("extra source option", lambda args: [*args, "--source=raw"]),
        ("resolved source", lambda args: [*args[:3], "--source=resolved", args[-1]]),
    ]:
        refuse("router.httpPort", label=label, change=transform)

    raw_get = command("router.httpPort", "yaml", True)[:-1]
    for args in [
        [*raw_get, "--format="],
        *([*raw_get, f"--log-level={CANARY}", *format_args]
          for format_args in ([], ["--format="], ["--format=bogus"])),
    ]:
        actual = invoke(stage, "native", base, cwd, env, args)
        assert actual == UNSUPPORTED["yaml"], (layout, "missing or invalid format", actual[0])
        refusal_count += 1

    for key in ("LANDO_RENDERER", "LANDO_COLOR", "LANDO_LOG_LEVEL"):
        refuse("router.httpPort", label=key, profile=env | {key: CANARY})
    for root in (base, cwd / "nested" / "settings", Path(str(cwd) + "suffix")):
        refuse("router.httpPort", label="out-of-domain", profile=env | {DIRECT: str(root)})
    print(f"{layout}: {exact_count} exact, {refusal_count} refusals")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with assertions enabled")
    assert sys.platform == "linux" and os.getuid() == os.geteuid() != 0
    assert os.getgid() == os.getegid() != 0
    if len(sys.argv) not in (2, 3):
        raise SystemExit("usage: test-raw-settings.py REFERENCE [NATIVE]")
    reference = Path(sys.argv[1]).resolve(strict=True)
    native = (Path(sys.argv[2]) if len(sys.argv) == 3 else ROOT / "dist/lando").resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="raw-scalar-cli-", dir="/tmp") as directory:
        stage = Path(directory)
        shutil.copy(reference, stage / "reference")
        shutil.copy(native, stage / "native")
        for layout in ("workspace", "Lando local"):
            with tempfile.TemporaryDirectory(prefix="raw-scalar-layout-", dir="/tmp") as fixture:
                exercise(stage, Path(fixture), layout)
