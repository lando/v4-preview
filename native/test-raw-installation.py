"""Direct canonical CLI comparisons. Only synthetic roots, no file contents."""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from fixtures import environment
from smoke import ROOT, run

BINARY = ROOT / "dist/lando"
DIRECT = "LANDO_USER_CONF_ROOT"
GENERIC = "LANDO_CONFIG__USER_CONF_ROOT"
OPT_OUT = "LANDO_CONFIG__TELEMETRY__ENABLED"
COMMAND = ["meta:config", "--source", "raw", "--format=json"]
JOINED = ["meta:config", "--source=raw", "--format=json"]


def snapshot(base):
    return {p.relative_to(base): (s.st_mode, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
            for p in [base, *base.rglob("*")] for s in [p.lstat()]}


def check(base, cwd, env, args, reference=None):
    before = snapshot(base)
    actual = run(BINARY, args, cwd, env)
    assert snapshot(base) == before
    status, out, err = actual
    assert not err and os.fsencode(base) not in out and b"PrivateMarker" not in out
    if reference:
        expected = run(reference, args, cwd, env)
        assert snapshot(base) == before
        assert actual == expected and status == 0, (args, status, expected[0])
        assert json.loads(out)["result"] == {"format": "json", "raw": {}}
    else:
        assert status == 2 and json.loads(out)["error"]["_tag"] == "NativeUnsupportedError", args


def exercise(reference, base, layout):
    cwd = base / layout
    cwd.mkdir(mode=0o700)
    env = environment(str(base))
    conf = cwd / "installation settings"
    env[DIRECT] = str(conf)
    for key in ("LANDO_USER_DATA_ROOT", "LANDO_SYSTEM_PLUGIN_ROOT", "LANDO_USER_CACHE_ROOT"):
        Path(env[key]).mkdir()
    # Decoys must not override an explicit root. Never pass an existing
    # settings entry to the reference reader.
    xdg = base / "alternate"
    xdg.mkdir()
    defaults = dict(env, HOME=str(cwd))
    del defaults[DIRECT]
    exact = [
        env, dict(env, XDG_CONFIG_HOME=str(xdg)), dict(env, **{GENERIC: str(conf)}),
        dict(env, **{GENERIC: ""}), dict(defaults, **{GENERIC: str(conf)}),
        dict(defaults, XDG_CONFIG_HOME=str(cwd), **{DIRECT: ""}),
        defaults, dict(env, **{DIRECT: str(cwd), OPT_OUT: "false"}),
    ]
    for case in exact:
        for args in (COMMAND, JOINED):
            check(base, cwd, case, args, reference)
    conf.mkdir()
    (cwd / ".config/lando").mkdir(parents=True)
    check(base, cwd, env, COMMAND, reference)
    check(base, cwd, defaults, COMMAND, reference)

    invalid = [
        {GENERIC: str(xdg)}, {DIRECT: str(base)}, {DIRECT: str(cwd) + "other"},
        {DIRECT: str(conf) + "/"}, {DIRECT: str(conf) + "/../other"},
        {DIRECT: "relative"}, {DIRECT: str(cwd / "token")}, {DIRECT: str(cwd / "nested/other")},
        {DIRECT: str(cwd / "bad\nkey")}, {OPT_OUT: "1"}, {"LANDO_HOST_PROXY": "1"},
        {"LANDO_CONFIG__SOURCES__USER": "false"}, {"LANDO_PRIVATE": "PrivateMarker"},
    ]
    for delta in invalid:
        check(base, cwd, env | delta, COMMAND)
    check(base, cwd, {k: v for k, v in env.items() if k != OPT_OUT}, COMMAND)
    for args in [["config", *COMMAND[1:]], COMMAND + ["--source=raw"],
                 COMMAND + ["--path=PrivateMarker"], COMMAND + ["--trust-project"],
                 ["meta:config", "get", "PrivateMarker", *COMMAND[1:]]]:
        check(base, cwd, env, args)

    link = cwd / "linked"
    link.symlink_to(conf)
    check(base, cwd, env | {DIRECT: str(link)}, COMMAND)
    link.unlink()
    link.symlink_to(base / "missing")
    check(base, cwd, env | {DIRECT: str(link)}, COMMAND)
    entry = conf / "config.yml"
    entry.symlink_to(base / "missing")
    check(base, cwd, env, COMMAND)
    entry.unlink()
    entry.touch()
    check(base, cwd, env, COMMAND)
    entry.unlink()
    os.mkfifo(entry)
    check(base, cwd, env, COMMAND)
    entry.unlink()
    entry.mkdir()
    check(base, cwd, env, COMMAND)
    print(f"{layout}: {2 * len(exact) + 2} exact, {len(invalid) + 12} refusals")


def metadata_errors(base):
    # Simulate syscall failures at link time without altering permissions or
    # trying to access any inaccessible object. No fallback after an error.
    probe = base / "errors"
    subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror",
                    ROOT / "cli/raw_observation.c", "-Wl,--wrap=fstatat", "-x", "c",
                    "-", "-o", probe], check=True, cwd=base, text=True, input=r"""
#include <errno.h>
#include <stdint.h>
#include <string.h>
#include <sys/stat.h>
uint64_t lando_raw_missing_v1(const uint8_t *, size_t);
static int failure, calls;
int __wrap_fstatat(int fd, const char *name, struct stat *st, int flags) {
    (void)fd; (void)st; (void)flags;
    if (strcmp(name, "config.yml")) return -1;
    calls++;
    errno = failure;
    return -1;
}
int main(int argc, char **argv) {
    if (argc != 2) return 1;
    const int errors[] = { EACCES, EPERM, ELOOP, EIO, ENOTDIR, ESTALE, ENOENT };
    for (size_t i = 0; i < sizeof(errors) / sizeof(*errors); ++i) {
        failure = errors[i];
        calls = 0;
        uint64_t result = lando_raw_missing_v1((const uint8_t *)argv[1], strlen(argv[1]));
        if (calls != 1 || result != (failure == ENOENT)) return 1;
    }
    return 0;
}
""")
    subprocess.run([probe, base], check=True, cwd=base, env={})
    print("7 single-lookup errno controls")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with assertions enabled")
    assert sys.platform == "linux" and os.getuid() == os.geteuid() != 0
    with tempfile.TemporaryDirectory() as root:
        metadata_errors(Path(root))
    if len(sys.argv) > 2:
        BINARY = Path(sys.argv[2]).resolve(strict=True)
    for layout in ("workspace", "Lando local"):
        with tempfile.TemporaryDirectory() as root:
            exercise(Path(sys.argv[1]).resolve(strict=True), Path(root), layout)
