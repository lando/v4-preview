"""Compiled selected raw config comparisons using disposable Linux installations."""
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

from fixtures import environment
from smoke import ROOT, run

DIRECT = "LANDO_USER_CONF_ROOT"
GENERIC = "LANDO_CONFIG__USER_CONF_ROOT"
TELEMETRY = "LANDO_CONFIG__TELEMETRY__ENABLED"
COMMAND = ["meta:config", "get", "logLevel", "--source", "raw", "--format=json"]
JOINED = ["meta:config", "get", "logLevel", "--source=raw", "--format=json"]
FULL = ["meta:config", "--source=raw", "--format=json"]
CANARY = "SyntheticPrivateMarker"

UNSUPPORTED = {
    "apiVersion": "v4", "command": "cli:native", "ok": False,
    "error": {
        "_tag": "NativeUnsupportedError",
        "message": "This operation is unavailable in the native preview.",
        "remediation": "This build cannot do this. Change or remove the options you passed, or use another command.",
    },
    "warnings": [], "deprecations": [],
}
UNSUPPORTED_STDOUT = (json.dumps(UNSUPPORTED, separators=(",", ":")) + "\n").encode()


def snapshot(base):
    return {
        path.relative_to(base): (state.st_mode, state.st_ino, state.st_nlink, state.st_size,
                                state.st_mtime_ns, state.st_ctime_ns)
        for path in [base, *base.rglob("*")]
        for state in [path.lstat()]
    }


def create(path, data, mode=0o600):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    with os.fdopen(fd, "wb") as file:
        file.write(data)
    assert path.stat().st_mode & 0o777 == mode


def invoke(stage, binary, base, cwd, env, args, *, verbose_reference=False):
    command = stage / "lando"
    before = snapshot(base)
    (stage / binary).rename(command)
    try:
        result = run(command, args, cwd, env)
    finally:
        command.rename(stage / binary)
    assert snapshot(base) == before, (binary, args)
    status, out, err = result
    streams = out + err
    assert CANARY.encode() not in streams, (binary, args, status)
    if verbose_reference:
        assert binary == "reference" and err and os.fsencode(base) in err
        streams = out
    for private in (os.fsencode(base), os.fsencode(stage)):
        assert private not in streams, (binary, args, status)
    return result


def exercise(stage, base, layout):
    exact_count = refusal_count = 0
    cwd = base / layout
    cwd.mkdir(mode=0o700)
    conf = cwd / "installation settings"
    conf.mkdir(mode=0o700)
    entry = conf / "config.yml"
    env = environment(str(base)) | {DIRECT: str(conf), "HOME": str(cwd)}
    defaults = {key: value for key, value in env.items() if key != DIRECT}
    for key in ("LANDO_USER_DATA_ROOT", "LANDO_USER_CACHE_ROOT", "LANDO_SYSTEM_PLUGIN_ROOT"):
        Path(env[key]).mkdir()

    def exact(level, profile=env, args=COMMAND):
        nonlocal exact_count
        expected = invoke(stage, "reference", base, cwd, profile, args)
        actual = invoke(stage, "native", base, cwd, profile, args)
        assert actual == expected and actual[0] == 0 and not actual[2], (args, actual[0], expected[0])
        assert json.loads(actual[1])["result"] == {
            "subcommand": "get", "key": "logLevel", "value": level, "format": "json",
        }
        exact_count += 1

    def refuse(profile=env, args=COMMAND):
        nonlocal refusal_count
        actual = invoke(stage, "native", base, cwd, profile, args)
        assert actual == (2, UNSUPPORTED_STDOUT, b""), (args, actual[0])
        refusal_count += 1

    for level in ("none", "error", "warn", "info", "debug", "trace"):
        create(entry, f"logLevel: {level}\n".encode())
        exact(level)
        exact(level, args=JOINED)
        entry.unlink()

    for body, mode in [(b"logLevel: debug", 0o600), (b"logLevel:   debug  \r\n", 0o400),
                       (b"logLevel: debug".ljust(254) + b"\r\n", 0o600)]:
        create(entry, body, mode)
        exact("debug")
        entry.unlink()

    create(entry, b"logLevel: info\n")
    xdg = cwd / "lando"
    xdg.mkdir(mode=0o700)
    create(xdg / "config.yml", b"logLevel: trace\n")
    home = cwd / ".config" / "lando"
    home.mkdir(parents=True, mode=0o700)
    create(home / "config.yml", b"logLevel: warn\n")
    for profile, level in [
        (defaults, "warn"),
        (defaults | {"XDG_CONFIG_HOME": str(cwd)}, "trace"),
        (defaults | {"XDG_CONFIG_HOME": str(cwd), DIRECT: ""}, "trace"),
        (defaults | {"XDG_CONFIG_HOME": "", GENERIC: ""}, "warn"),
        (defaults | {GENERIC: str(conf)}, "info"),
        (env | {GENERIC: str(conf)}, "info"),
        (env | {GENERIC: ""}, "info"),
        (env | {"XDG_CONFIG_HOME": str(cwd)}, "info"),
    ]:
        exact(level, profile)
    overlay = conf / "config.d"
    overlay.mkdir(mode=0o700)
    refuse()
    overlay.rmdir()
    overlay.symlink_to(xdg)
    refuse()
    overlay.unlink()
    overlay.mkdir(mode=0o700)
    drop_in = overlay / "20-override.yml"
    for content in (
        b"logLevel: error\n",
        b"defaultRenderer: json\n",
        b"defaultRenderer: verbose\n",
    ):
        create(drop_in, content)
        status, out, _ = invoke(
            stage, "reference", base, cwd, env, COMMAND,
            verbose_reference=content == b"defaultRenderer: verbose\n",
        )
        assert status == 0, ("reference drop-in exit", status)
        assert json.loads(out)["result"] == {
            "subcommand": "get", "key": "logLevel", "value": "info", "format": "json",
        }
        refuse()
        refuse(args=JOINED)
        drop_in.unlink()
    overlay.rmdir()
    refuse(args=FULL)

    for delta in [
        {GENERIC: str(xdg)}, {DIRECT: str(base)}, {DIRECT: str(cwd) + "suffix"},
        {DIRECT: str(conf) + "/"}, {DIRECT: str(conf) + "/../lando"},
        {DIRECT: "lando"}, {DIRECT: str(cwd / "nested" / "settings")},
        {"LANDO_CONFIG__LOG_LEVEL": CANARY},
        {"LANDO_CONFIG__SOURCES__USER": "false"}, {TELEMETRY: "true"},
        {"LANDO_PRIVATE": CANARY},
    ]:
        refuse(env | delta)
    for key, valid in [
        ("LANDO_COLOR", "always"),
        ("LANDO_RENDERER", "verbose"),
        ("LANDO_LOG_LEVEL", "debug"),
    ]:
        for value in (valid, CANARY):
            profile = env | {key: value}
            refuse(profile)
            refuse(profile, JOINED)
    refuse({key: value for key, value in env.items() if key != TELEMETRY})
    root_link = cwd / "linked"
    root_link.symlink_to(conf)
    refuse(env | {DIRECT: str(root_link)})

    for args in [
        ["config", *COMMAND[1:]], COMMAND + ["--source=raw"],
        COMMAND + ["--trust-project"], COMMAND + ["--path=" + CANARY],
        ["meta:config", "get", "color", "--source=raw", "--format=json"],
        ["meta:config", "get", "logLevel", "--source=resolved", "--format=json"],
    ]:
        refuse(args=args)
    entry.unlink()
    refuse()

    canary = CANARY.encode()
    for body in [
        b"", b"logLevel:", b"logLevel: ", b"logLevel:info", b" logLevel: info",
        b"logLevel:\tinfo", b"logLevel: info\t", b"logLevel: info\r", b"logLevel: info\n\n",
        b"logLevel: INFO", b"logLevel: true", b"logLevel: 'info'", b"logLevel: \"info\"",
        b"logLevel: null", b"logLevel: [info]", b"logLevel: &anchor info",
        b"logLevel: >\n  info", b"---\nlogLevel: info", b"{logLevel: info}",
        b"logLevel: info\x00" + canary, b"logLevel: info # " + canary,
        b"logLevel: info\nlogLevel: warn", b"logLevel: info\npassword: " + canary,
        b"other:\n  logLevel: info\n  password: " + canary, b"other: " + canary,
        "logLevel:\u00a0info".encode(), "logLeve\u217c: info".encode(), "logLevel: info\u2028".encode(),
        b"\xef\xbb\xbflogLevel: info", b"logLevel: info\xff", b"logLevel: info".ljust(257),
    ]:
        create(entry, body)
        refuse()
        entry.unlink()

    for mode in (0o200, 0o700):
        create(entry, b"logLevel: info\n", mode)
        refuse()
        entry.unlink()
    target = conf / "alternate config.yml"
    create(target, b"logLevel: info\n")
    entry.symlink_to(target)
    refuse()
    entry.unlink()
    entry.symlink_to(conf / "missing")
    refuse()
    entry.unlink()
    os.link(target, entry)
    refuse()
    entry.unlink()
    os.mkfifo(entry, mode=0o600)
    refuse()
    entry.unlink()
    entry.mkdir(mode=0o700)
    refuse()
    print(f"{layout}: {exact_count} exact, {refusal_count} refusals")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with assertions enabled")
    assert sys.platform == "linux" and os.getuid() == os.geteuid() != 0
    assert os.getgid() == os.getegid() != 0
    reference = Path(sys.argv[1]).resolve(strict=True)
    binary = Path(sys.argv[2]).resolve(strict=True) if len(sys.argv) > 2 else ROOT / "dist/lando"
    with tempfile.TemporaryDirectory(prefix="raw-selected-cli-", dir="/tmp") as directory:
        stage = Path(directory)
        shutil.copy(reference, stage / "reference")
        shutil.copy(binary, stage / "native")
        for layout in ("workspace", "Lando local"):
            with tempfile.TemporaryDirectory(prefix="raw-selected-layout-", dir="/tmp") as fixture:
                exercise(stage, Path(fixture), layout)
