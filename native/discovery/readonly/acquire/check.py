"""Build the isolated reader with the existing CLI stamp and no publication entry."""
from pathlib import Path
from stat import S_IMODE
import os
import shlex
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
DISC = HERE.parents[1]
sys.path[:0] = [str(DISC.parent / "acceptance"), str(DISC)]
from cases import APP, slice_cases
from gate import environment, snapshot
from readonly.check import digest, encode

VERSION = "4.0.0-dev+48d4e9187"


def build(work):
    host = work / "discovery"
    for name in ["discovery", "config", "support"]:
        (work / name).mkdir()
        for path in (DISC.parent / name).glob("*.blood"):
            shutil.copy(path, work / name)
    config = work / "config/package.blood"
    config.write_text(config.read_text().replace('    toolchain: "0.0.26"\n', ''))
    shutil.copy(DISC.parent / "config/package.lock", work)
    (work / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["discovery", "config", "support"] }')
    for path in [
                 DISC / "installed/handles/observe.c", DISC / "installed/handles/observe.h",
                 DISC / "installed/handles/pinned.h", DISC.parent / "cli/ordinary.h",
                 DISC.parent / "cli/names.c", DISC.parent / "cli/raw_observation.c",
                 DISC.parent / "cli/installed_registry.h"]:
        shutil.copy(path, host)
    lookup = (DISC.parent / "cli/completion_lookup.c").read_text()
    (host / "lookup.c").write_text(lookup.replace("../discovery/installed/handles/pinned.h", "pinned.h"))
    manifest = host / "package.blood"
    manifest.write_text(manifest.read_text().rstrip().removesuffix("}") +
        '    ffi: Ffi { symbols: ["lando_environment_names_v1", "lando_directory", "lando_tooling", "lando_generation_status", '
        '"lando_admit", "lando_source", "lando_static_cache_create"], '
        'common: Link { c_sources: ["lookup.c", "names.c", "raw_observation.c"] } }\n}\n')
    stamp = (DISC.parent / "cli/stamp.blood").read_text()
    assert f'fn version() -> str {{ "{VERSION}" }}' in stamp
    (host / "stamp.blood").write_text(stamp.replace("namespace lando", "namespace discovery.driver"))
    binding = (DISC.parent / "cli/completion_host.blood").read_text()
    (host / "binding.blood").write_text(binding.replace("namespace lando", "namespace discovery.driver"))
    (host / "driver.blood").write_text("""namespace discovery.driver
pub fn main() -> u8 needs { std.sys.Env, std.sys.Stdio, std.sys.Fs } {
    provide { CompletionSymbols, CompletionHost } { discovery.invocation_completion(std.os.args(), version()) }
}
""")
    combined_link(host)
    admission_control(work, host)
    binary = work / "reader"
    for args in (["check"], ["lint", "discovery"], ["build", "discovery.driver.main", "--release", "-o", binary]):
        subprocess.run(["blood", "--frozen", *args], cwd=work, check=True)
    return binary


def combined_link(host):
    expected = {
        "lando_ordinary_process", "lando_raw_missing_v1",
        "lando_begin", "lando_begin_app", "lando_read", "lando_stable", "lando_finish", "lando_discard",
        "lando_admit", "lando_directory", "lando_tooling", "lando_generation_status", "lando_source",
    }
    for flags in ([], ["-DLANDO_NO_HANDLES"]):
        for name in ("observe", "raw_observation", "lookup"):
            subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", *flags,
                            "-c", name + ".c", "-o", name + ".o"], cwd=host, check=True)
        subprocess.run(["cc", "-r", "observe.o", "raw_observation.o", "lookup.o",
                        "-o", "combined.o"], cwd=host, check=True)
        symbols = subprocess.check_output(["nm", "-g", "--defined-only", "combined.o"],
                                          cwd=host, text=True).splitlines()
        names = [line.split()[-1] for line in symbols]
        assert expected <= set(names) and len(names) == len(set(names)), names
    print("Combined C link and unique symbols passed in both handle modes")


def admission_control(work, host):
    source = work / "admission.c"
    source.write_text("""#define _GNU_SOURCE
#include <errno.h>
#include <linux/capability.h>
#include <stdarg.h>
#include <stdint.h>
#include <sys/syscall.h>

uint64_t lando_admit(void);

static int scenario;
long __wrap_syscall(long number, ...) {
    if (number != SYS_capget || scenario == 3) {
        errno = ENOSYS;
        return -1;
    }
    va_list args;
    va_start(args, number);
    (void)va_arg(args, struct __user_cap_header_struct *);
    struct __user_cap_data_struct *caps =
        va_arg(args, struct __user_cap_data_struct *);
    va_end(args);
    if (scenario != 0) caps[scenario - 1].permitted = 1;
    return 0;
}

int main(void) {
    if (lando_admit() != 1) return 1;
    for (scenario = 1; scenario <= 3; scenario++) {
        if (lando_admit() != 0) return 2;
    }
    return 0;
}
""")
    binary = work / "admission"
    subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", host,
                    source, host / "lookup.c", host / "raw_observation.c", "-Wl,--wrap=syscall", "-o", binary], check=True)
    subprocess.run([binary], env={}, check=True, timeout=5)
    print("Admission accepted empty permitted capabilities and refused both nonempty words and capget failure")


def receipt_control(work):
    host = work / "discovery"
    source = work / "receipt.c"
    source.write_text("""#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

uint64_t lando_source(const uint8_t *, size_t, uint8_t *, size_t);

int main(void) {
    char cwd[4096];
    static uint8_t out[1048616];
    if (!getcwd(cwd, sizeof(cwd)) ||
        lando_source((const uint8_t *)cwd, strlen(cwd), out, sizeof(out)) <= 40) return 1;
    return fwrite(out + 8, 1, 32, stdout) == 32 ? 0 : 2;
}
""")
    binary = work / "receipt"
    subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", host,
                    source, host / "lookup.c", host / "raw_observation.c", "-o", binary], check=True)
    app = work / "receipt app"
    app.mkdir()
    landofile = app / ".lando.yml"
    authored = APP[".lando.yml"]
    landofile.write_bytes(authored)
    stamp = landofile.stat()
    first = subprocess.check_output([binary], cwd=app, env={}, timeout=5)
    landofile.rename(app / "original.yml")
    landofile.write_bytes(authored)
    os.utime(landofile, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
    assert landofile.read_bytes() == authored and landofile.stat().st_mtime_ns == stamp.st_mtime_ns
    second = subprocess.check_output([binary], cwd=app, env={}, timeout=5)
    assert len(first) == len(second) == 32 and first != second
    print("Source identity changed after replacement with identical bytes and mtime")


def fixture_record(app, env, cache, task="lint"):
    # Independent static-3 encoding. No native refresh, CLI publication,
    # source tree cache, module import or Bun projection prepares the input.
    deps = dict(files=[".lando/scripts", ".lando/plugins", "package.json", ".yarnrc.yml"],
                environment=[], profile="static-3")
    state = [str(app), str(cache), env["LANDO_USER_DATA_ROOT"], encode(deps),
             env["LANDO_USER_CONF_ROOT"], env["LANDO_SYSTEM_PLUGIN_ROOT"] + "/plugins"]
    source = app / ".lando.yml"
    state += ["-"] * 6 + [f"{source.stat().st_mtime_ns}:{digest(source.read_text())}"] + ["-"] * 11
    observed = digest(encode(state))

    def entry(name, summary="", tail="all"):
        target = dict(inputs=[], formats=["text", "json", "yaml"], services=True, more=True,
                      document="", tail=tail, positional=False, owned=[])
        return dict(name=name, summary=summary, ready=True, target=target)

    tasks = [entry(task, tail="none"), entry("npm", "Run npm inside the web service."),
             entry("npx", "Run npx inside the web service."),
             entry("psql", "Open the PostgreSQL client for this service.")]
    aliases = dict(enabled=True, excludes=[], custom=[])
    manifest = dict(name="demo", services=["db", "web"], tasks=tasks, aliases=aliases, dependencies=deps)
    proof = digest(VERSION + "\0" + observed + "\0" + encode(manifest))
    return encode(dict(version=VERSION, root=str(app), observed=observed, proof=proof, manifest=manifest)).encode()


def seed(path, data, mode=0o600):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, mode), "wb") as stream:
        stream.write(data)


def query(binary, root, cwd, env, command, expected):
    before = snapshot(root)
    reply = subprocess.run([binary, *shlex.split(command)], cwd=cwd, env=env, input=b"",
                           capture_output=True, timeout=8)
    assert before == snapshot(root)
    assert (reply.returncode, reply.stdout, reply.stderr) == (0, expected, b""), (reply, expected)


def exercise(work, binary):
    cases = [c for c in slice_cases({"templates": []}) if c.name.startswith("cache/") and len(c.index_tasks) == 1]
    total = 0
    for case in cases:
        root = work / case.name
        root.mkdir(parents=True)
        env = environment(root)
        (root / ".lando.stop").touch()
        app = root / "synthetic app"
        cwd = app / "nested" if case.nested else app
        cwd.mkdir(parents=True)
        (app / ".lando.yml").write_bytes(APP[".lando.yml"])
        cache = Path(env["LANDO_USER_CACHE_ROOT"])
        bucket = Path("apps") / ("tooling-" + digest(str(app))[:12]) / "commands.v1.json"
        for i, (command, _) in enumerate(case.steps):
            if i in case.index_tasks:
                seed(cache / bucket, fixture_record(app, env, cache))
                continue
            if i in case.edits:
                path, data = case.edits[i]
                (app / path).write_bytes(data)
            if i == case.corrupt_before:
                (cache / bucket).write_bytes(b"{}")
            query(binary, root, cwd, env, command, case.replies[i])
            total += 1
    assert len(cases) == 6 and total == 24
    print("24 exact Tab replies in six cases, six refresh steps excluded")


def controls(work, binary):
    root = work / "ordinary invocation"
    root.mkdir()
    (root / ".lando.stop").touch()
    env = environment(root)
    app = root / "different project"
    app.mkdir()
    source = app / ".lando.yml"
    source.write_bytes(APP[".lando.yml"])
    home = Path(env["HOME"])
    leaf = Path("apps") / ("tooling-" + digest(str(app))[:12]) / "commands.v1.json"
    empty = b"lando-completion 1 none\n"

    def probe(settings, hit=False, cwd=app):
        query(binary, root, cwd, settings, "__internal:complete 1 bash 1 lando lin",
              empty + (b"lint\n" if hit else b""))

    # Root resolution must work with no LANDO_USER_CACHE_ROOT override.
    base = {k: v for k, v in env.items() if k != "LANDO_USER_CACHE_ROOT"}
    xdg = home / "xdg cache"
    for cache, settings in [(home / ".cache/lando", base), (xdg / "lando", dict(base, XDG_CACHE_HOME=str(xdg)))]:
        seed(cache / leaf, fixture_record(app, settings, cache))
        probe(settings, True)

    cache = Path(env["LANDO_USER_CACHE_ROOT"])
    path = cache / leaf
    body = fixture_record(app, env, cache)
    seed(path, body)
    probe(env, True)
    probe(dict(env, LANDO_CONFIG__USER_CACHE_ROOT=str(cache)), True)
    probe(dict(env, LANDO_CONFIG__USER_CACHE_ROOT=str(xdg)))
    probe(dict(env, LANDO_UNKNOWN_PLUGIN="yes"))
    probe(dict(env, LANDO_CONFIG__TELEMETRY__ENABLED="invalid"))
    probe(dict(env, LANDO_USER_CACHE_ROOT=str(cache / ".." / "cache")))
    probe(dict(env, LANDO_USER_CACHE_ROOT="relative"))
    other = root / "second project"
    other.mkdir()
    (other / ".lando.yml").write_bytes(source.read_bytes())
    probe(env, cwd=other)
    for key in ("LANDO_USER_CONF_ROOT", "LANDO_USER_DATA_ROOT", "LANDO_SYSTEM_PLUGIN_ROOT"):
        directory = Path(env[key])
        directory.mkdir()
        probe(env)
        directory.rmdir()

    link = home / "redirect"
    link.symlink_to(cache)
    probe(dict(env, LANDO_USER_CACHE_ROOT=str(link)))
    moved = cache / "held"
    path.parent.rename(moved)
    path.parent.symlink_to(moved)
    probe(env)
    path.parent.unlink()
    moved.rename(path.parent)
    saved = path.with_suffix(".saved")
    path.rename(saved)
    path.symlink_to(saved)
    probe(env)
    path.unlink()
    os.link(saved, path)
    probe(env)
    path.unlink()
    os.mkfifo(path)
    probe(env)
    path.unlink()
    for data in (b"x" * 1048577, body[:-1], body + b" ", b"\xff",
                 fixture_record(app, env, cache, task="lintforged")):
        seed(path, data)
        probe(env)
        path.unlink()
    # Require exact 0600 even under private umask.
    seed(path, body, 0o400)
    probe(env)
    path.unlink()
    seed(path, body)
    path.chmod(0o644)
    assert S_IMODE(path.stat().st_mode) == 0o644
    probe(env)
    print("Actual 0644 cache record refused")
    path.unlink()
    saved.rename(path)
    probe(env, True)
    nested = app / "nested"
    nested.mkdir()
    probe(env, True, cwd=nested)
    for name in (".lando.stop", ".lando.local.yml", ".lando.yml"):
        blocker = nested / name
        blocker.write_bytes(APP[".lando.yml"])
        probe(env, cwd=nested)
        blocker.unlink()
    deep = nested / "deeper"
    deep.mkdir()
    probe(env, cwd=deep)
    original = source.with_suffix(".saved")
    source.rename(original)
    source.symlink_to(original)
    probe(env)
    source.unlink()
    os.link(original, source)
    probe(env)
    source.unlink()
    os.mkfifo(source)
    probe(env)
    source.unlink()
    source.write_bytes(b"x" * 1048577)
    probe(env)
    source.unlink()
    original.rename(source)
    probe(env, True, cwd=nested)
    print("Source symlink, hardlink, FIFO, size bound, nested stop, shadow and depth refusals passed")
    before = snapshot(root)
    assert subprocess.run([binary, "app:cache:refresh", "--format=json"], cwd=app, env=env,
                          capture_output=True, timeout=5).returncode == 2
    assert snapshot(root) == before
    print("Root selection, alias conflict, installation, forged proof, symlink, hardlink, FIFO and bounds passed")


def ordinary_linux():
    if sys.platform != "linux" or not os.getuid() or os.getuid() != os.geteuid():
        return False
    if not os.getgid() or os.getgid() != os.getegid():
        return False
    with open("/proc/self/status", encoding="ascii") as status:
        for line in status:
            if line.startswith("CapPrm:"):
                return int(line.split()[1], 16) == 0
    return False


if __name__ == "__main__":
    if not __debug__ or not ordinary_linux():
        raise SystemExit("Requires ordinary non-root Linux without permitted capabilities and with assertions")
    with TemporaryDirectory(dir="/tmp") as tmp:
        work = Path(tmp)
        binary = build(work)
        receipt_control(work)
        exercise(work, binary)
        controls(work, binary)
