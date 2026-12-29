"""Exercise missing installation roots beneath borrowed, pre-approved parents."""
import json
import os
import re
import runpy
import secrets
import select
import shutil
import subprocess
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path

HERE = Path(__file__).resolve().parent
fixture = runpy.run_path(str(HERE.parent / "fixture/compare.py"))
schema = fixture["schema"]
ROOTS = fixture["ROOTS"]
HTTP, HTTPS = fixture["HTTP"], fixture["HTTPS"]
JSON = ["config", "--format=json"]
VALIDATE = ["config", "validate", "--format=json"]


def build(work, approved, stack):
    app = work / "probe"
    app.mkdir()
    anchors, fds = [], []
    for leaf in approved:
        fd = os.open(leaf.parent, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW)
        stack.callback(os.close, fd)
        stat = os.fstat(fd)
        fds.append(fd)
        anchors.append(f"{{{fd}, {stat.st_dev}ULL, {stat.st_ino}ULL, "
                       f"{json.dumps(str(leaf.parent))}, {json.dumps(leaf.name)}}}")
    (app / "bindings.h").write_text("static const InstallationAnchor anchors[4] = {" + ", ".join(anchors) +
                                    f"}};\nstatic const uint64_t capture_id = {secrets.randbits(63) + 1}ULL;\n")
    for package, folder in [("installation", HERE.parent), ("ui", HERE.parents[1] / "ui")]:
        target = work / package
        target.mkdir()
        for source in folder.glob("*.blood"):
            shutil.copy(source, target)
    for name in ["absent.c", "absent.h", "fixture.c"]:
        shutil.copy(HERE / name, app)
    shutil.copy(HERE.parents[1] / "cli/names.c", app)
    for name in ("capture", "driver"):
        shutil.copy(HERE / (name + ".blood.in"), app / (name + ".blood"))
    (work / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["installation", "ui", "probe"] }')
    (app / "package.blood").write_text("""Package {
        name: "probe", entry: "probe.main", caps: [.Env, .Stdio]
        ffi: Ffi {
            symbols: ["lando_environment_names_v1", "probe_begin", "probe_finish"]
            common: Link { c_sources: ["names.c", "absent.c", "fixture.c"] }
        }
        deps: [Dep { name: "installation", caps: [] }, Dep { name: "ui", caps: [.Env, .Stdio] }]
    }""")
    subprocess.run(["blood", "lint"], check=True, cwd=work)
    subprocess.run(["blood", "build", "probe.main", "--release", "--offline", "-o", "observer"],
                   check=True, cwd=work)
    return tuple(fds)


def overlaps(work, env, fds):
    for binary, extra in [("overlap", []), ("unavailable", ["-DLANDO_NO_HANDLES"])]:
        subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", *extra, "-I", work / "probe",
                        HERE / "absent.c", HERE / "overlap.c", "-o", work / binary], check=True)
    paths = [env[name] for name in ROOTS]
    rejected = subprocess.run([work / "unavailable", *paths], env={}, pass_fds=fds,
                              capture_output=True, timeout=10)
    assert (rejected.returncode, rejected.stdout, rejected.stderr) == (3, b"", b"")
    leaf = Path(paths[1])
    for mode in ("stable", "appeared", "replaced"):
        with subprocess.Popen([work / "overlap", *paths], env={}, pass_fds=fds, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
            if not select.select([child.stdout], [], [], 10)[0]:
                child.kill()
                raise TimeoutError("No initial observation")
            assert child.stdout.readline() == b"ready\n"
            if mode == "appeared":
                leaf.mkdir()
            if mode == "replaced":
                saved = work / "saved"
                leaf.parent.rename(saved)
                leaf.parent.mkdir()
            out, err = child.communicate(b"x", timeout=10)
            assert not out and not err and child.returncode == (0 if mode == "stable" else 3), mode
            if mode == "appeared":
                leaf.rmdir()
            if mode == "replaced":
                leaf.parent.rmdir()
                saved.rename(leaf.parent)


def exercise(work, cases, split):
    with ExitStack() as stack:
        root = stack.enter_context(fixture["disposable"](split))
        # This host controls the loan, including the approved leaf names.
        # The process environment is a subsequent claim, never an authority.
        names = (["store/tree", "home/preferences", "buffers", "catalog/extensions"] if split else
                 ["storage", "settings", "cache space", "plugins"])
        approved = [root / name for name in names]
        env = fixture["environment"](str(root))
        for path in approved:
            path.parent.mkdir(exist_ok=True)
        fds = build(work, approved, stack)
        env.update(zip(ROOTS, map(str, approved), strict=True))
        if split:
            env["LANDO_CONFIG__TELEMETRY__ENABLED"] = "false"
        cwd = root / "project"
        cwd.mkdir()
        exact = checks = refused = 0

        def run(binary, args, variables, handles):
            before = schema["snapshot"](root)
            exe = work / "lando"
            (work / binary).rename(exe)
            try:
                p = subprocess.run([exe, *args], cwd=cwd, pass_fds=handles, env=variables, timeout=20,
                                   stdin=subprocess.DEVNULL, capture_output=True)
            finally:
                exe.rename(work / binary)
            assert before == schema["snapshot"](root), args
            assert b"OpaqueCanary" not in p.stdout + p.stderr, args
            return p.returncode, p.stdout, p.stderr

        def compare(args, extra, code, pattern=None):
            nonlocal exact, checks
            expected = run("reference", args, env | extra, ())
            actual = run("observer", args, env | extra, fds)
            assert expected[0] == code and not expected[2] and expected == actual, (args, code, actual[0])
            if pattern is not None:
                assert re.search(pattern, actual[1].decode()), args
                checks += 1
            exact += 1

        for args, extra, code, pattern in cases:
            if args[1] != "describe":
                compare(args, extra, code, pattern)
        assert (exact, checks) == (9, 6)
        for key in ["userConfRoot", "systemPluginRoot"]:
            compare(["config", "get", key, "--format=json"], {}, 0)
        compare(VALIDATE, {HTTP: "443"}, 1)
        for extra in [{HTTP: "8081"}, {HTTPS: "8444"}]:
            compare(JSON, extra, 0)

        def reject(args=JSON, extra=None, handles=fds, code=3, missing=None):
            nonlocal refused
            profile = env | (extra or {})
            if missing:
                del profile[missing]
            result = run("observer", args, profile, handles)
            assert result == (code, b"", b""), (args, result[0])
            refused += 1

        reject(handles=())
        for name in (*ROOTS, "LANDO_CONFIG__TELEMETRY__ENABLED"):
            reject(missing=name)
        for name in ROOTS:
            path = Path(env[name])
            reject(extra={name: str(path.parent / "unapproved")})
            reject(extra={name: ""})
            path.mkdir()
            reject()
            path.rmdir()
            path.symlink_to("missing")
            reject()
            path.unlink()
            path.symlink_to(cwd)
            reject()
            path.unlink()
        conf = Path(env["LANDO_USER_CONF_ROOT"])
        conf.mkdir()
        (conf / "config.yml").write_text("hidden: OpaqueCanary")
        reject(["config", "--source", "raw", "--format=json"])
        reject(VALIDATE, {HTTPS: "80"})
        (conf / "config.yml").unlink()
        conf.rmdir()
        for extra in [{"UNKNOWN": "OpaqueCanary"}, {"LANDO_CONFIG__TELEMETRY__ENABLED": "1"},
                      {"LANDO_CONFIG__UNRECOGNIZED": "OpaqueCanary"}, {HTTP: "443", HTTPS: "80"},
                      {HTTP: "0"}, {HTTP: "65536"}, {HTTPS: "080"}, {HTTPS: "OpaqueCanary"}]:
            reject(extra=extra)
        reject(VALIDATE, code=2)
        reject(["config", "get", "OpaqueCanary", "--format=json"], code=2)
        reject(["config", "set", "userCacheRoot", "x"], code=2)
        if split:
            # Substitute a valid handle for the wrong directory, then restore the loan.
            backup = os.dup(fds[1])
            try:
                os.dup2(fds[0], fds[1], inheritable=False)
                reject()
            finally:
                os.dup2(backup, fds[1], inheritable=False)
                os.close(backup)
            overlaps(work, env, fds)
            # A different directory at the same canonical path cannot replace a loan.
            original = conf.parent.rename(root / "old")
            conf.parent.mkdir()
            reject()
            conf.parent.rmdir()
            conf.parent.symlink_to(original)
            reject()
            conf.parent.unlink()
            original.rename(conf.parent)
        assert (exact, refused) == (14, 42 if split else 39)
        print("split" if split else "siblings", exact, "exact including 9 guide invocations and", checks,
              "assertions,", refused, "silent refusals", flush=True)


if __name__ == "__main__":
    source, reference = map(Path, sys.argv[1:])
    cases = list(schema["guide_cases"](source))
    for split in [False, True]:
        with tempfile.TemporaryDirectory(dir="/tmp") as folder:
            work = Path(folder)
            shutil.copy(reference, work / "reference")
            exercise(work, cases, split)
    print("Stable loan accepted, appearing leaf, replaced parent and unavailable backend refused")
