"""Runs only as PID 1 inside the private reference namespace."""
from hashlib import sha256
import json
import os
from pathlib import Path
import stat
import sys


def require(value, reason):
    if not value:
        raise RuntimeError(reason)


def preflight():
    require(os.getpid() == 1 and os.getcwd() == "/suite", "private PID required")
    require(set(os.listdir("/")) == {"usr", "lib", "lib64", "proc", "dev", "tmp", "suite"}, "mounts")
    for mount in ("/", "/suite", "/lib/x86_64-linux-gnu"):
        require(os.statvfs(mount).f_flag & os.ST_RDONLY, "read-only mount")
    require(not os.listdir("/tmp") and os.stat("/tmp").st_dev != os.stat("/").st_dev, "fresh tmp")
    require([s.split(":")[0].strip() for s in Path("/proc/net/dev").read_text().splitlines()[2:]] == ["lo"],
            "network interface")
    require(len(Path("/proc/net/route").read_text().splitlines()) <= 1, "route")
    require(int(Path("/proc/self/status").read_text().split("CapEff:")[1].splitlines()[0], 16) == 0,
            "effective capabilities")
    os.umask(0o022)


def same(left, right):
    # JSON booleans must not compare equal to integer 0 or 1.
    return json.dumps(left, sort_keys=True) == json.dumps(right, sort_keys=True)


def snapshot(work, fragment):
    identity = {}

    result = {}
    for path in (work, *work.rglob("*")):
        name = str(path.relative_to(work))
        info = path.lstat()
        identity[name] = (info.st_dev, info.st_ino, info.st_uid, info.st_mode,
                          info.st_mtime_ns, info.st_ctime_ns)
        if name in (".", ".lando"):
            require(stat.S_ISDIR(info.st_mode), "unexpected fragment directory")
            continue
        require(name in (".lando.yml", fragment) and stat.S_ISREG(info.st_mode)
                and info.st_nlink == 1 and info.st_size <= 1024, ("unexpected output", name))
        data = path.read_bytes()
        result[name] = dict(path=name, kind="file", mode=f"{stat.S_IMODE(info.st_mode):04o}",
                            digest=sha256(data).hexdigest(), content=data.decode("ascii"))
    return result, identity


def invoke(fixture, work, args, request=None):
    if request is None:
        proc = fixture.run("/suite/reference", work, args)
    else:
        payload = json.dumps(request, separators=(",", ":")).encode()
        proc = fixture.run("/suite/preview", work, [], payload)
    require(proc.returncode == 0 and not proc.stderr, ("command failed", proc.returncode))
    envelope = json.loads(proc.stdout)
    require(envelope["ok"] is True, "failed result")
    if request is None:
        require(envelope["command"] == "apps:create" and envelope["apiVersion"] == "v4", "route")
    else:
        require(envelope["applyEnabled"] is False, "preview scope")
    return envelope


def run_case(fixture, name, present, web, seed):
    work = fixture.root / "shop"
    work.mkdir()
    fragment = f".lando/{name}.yml"
    root = ".lando.yml"
    (work / root).write_bytes(seed[root]["content"].encode() if present & 2 else web)
    (work / root).chmod(0o600)
    if present & 1:
        (work / ".lando").mkdir(mode=0o700)
        (work / fragment).write_bytes(seed[fragment]["content"].encode())
    before, initial = snapshot(work, fragment)
    args = ["create", name, "--add", "--no-interactive", "--format=json"]
    plan = invoke(fixture, work, [*args, "--dry-run"])["result"]
    require(snapshot(work, fragment) == (before, initial), "dry run wrote files")
    require(plan["status"] == "planned" and plan["mode"] == "add" and plan["template"]["id"] == name
            and plan["source"] == {"kind": "bundled"}
            and plan["approval"] == dict(requirement="exempt", trustReasons=[], items=[])
            and all(step["kind"] in ("lando", "message") for step in plan["steps"]), "unexpected plan")
    expected = [path for bit, path in ((1, fragment), (2, root)) if not present & bit]
    require([row["path"] for row in plan["files"]] == expected, "unexpected target list")
    request = dict(template=name, project="shop", instance=name, service="", files=list(before.values()))
    preview = invoke(fixture, work, [], request)
    require(snapshot(work, fragment) == (before, initial), "preview wrote files")
    for key in ("project", "destination"):
        require(plan[key] == str(work), "unexpected reference path")
        plan[key] = work.name
    require(same(preview["result"], plan), "plan mismatch")
    conditions = []
    for path in (fragment, root):
        old = before.get(path, dict(path=path, kind="missing", mode="", digest=""))
        conditions.append({k: v for k, v in old.items() if k != "content"})
    require(preview["preconditions"] == conditions, "snapshot preconditions")
    created = invoke(fixture, work, args)["result"]
    after, final = snapshot(work, fragment)
    require(created["consent"] == "exempt" and created["started"] is False, "unexpected consent or start")
    require(created["project"] == created["destination"] == str(work), "unexpected create path")
    for path in plan["unchanged"]:
        require(initial[path] == final[path] and before[path] == after[path], "unchanged leaf replaced")
    receipts = [{k: v for k, v in row.items() if k != "added"} for row in plan["files"]]
    require(created["status"] == "created" and same(created["files"], receipts), "create receipt mismatch")
    for key in ("mode", "template", "instance", "source", "answers", "unchanged"):
        require(created[key] == plan[key], ("created metadata", key))
    require(set(after) == {root, fragment}, "missing files")
    require(after[root]["mode"] == "0600" and after[fragment]["mode"] == "0644", "mode mismatch")
    for write, receipt in zip(preview["writes"], receipts, strict=True):
        actual = after[receipt["path"]]
        require(write == dict(path=actual["path"], content=actual["content"]), "different file bytes")
        require(actual["mode"] == receipt["mode"] and actual["digest"] == receipt["digest"]
                and len(actual["content"]) == receipt["byteLength"], "disk receipt mismatch")
    if present == 3:
        require(initial == final, "no-op touched project")
    if seed:
        require(after == seed, "repair mismatch")
    return after, dict(template=name, present=present, files=plan["files"])


def main():
    preflight()
    sys.path.insert(0, "/suite")
    from reference_fixture import Fixture, POLICY
    require(POLICY == {"PATH": "/usr/bin:/bin", "LANDO_PROVIDER": "disabled",
                       "LANDO_CONFIG__TELEMETRY__ENABLED": "false"}, "child policy")
    web = sys.stdin.buffer.read(1024)
    require(web == b"name: shop\nservices:\n  web:\n    type: node:22\n", "unexpected fixture")
    reports = []
    for name in ("redis", "mailpit"):
        seed = {}
        for present in range(4):
            fixture = Fixture()
            with fixture:
                seed, report = run_case(fixture, name, present, web, seed)
                reports.append(report)
    require(not os.listdir("/tmp"), "leftover fixture")
    print(json.dumps(reports))


if __name__ == "__main__":
    main()
