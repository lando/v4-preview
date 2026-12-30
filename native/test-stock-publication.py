"""Test native publication, or run as /suite/compare.py for exact parity.

Stage templates/fixture/disk/cases.py as /suite/cases.py and templates/reference_fixture.py
as /suite/reference_fixture.py. Stage the compiled candidates as native and
reference. The existing supervisor supplies the private PID and network
namespaces, read-only root and suite, and fresh writable /tmp.
"""
from concurrent.futures import ThreadPoolExecutor
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import stat
import sys
from uuid import UUID

RECIPES = ("toolbox", "fastapi", "jekyll", "node-ts")
REFERENCE_SHA256 = "e0bde354fc99aef18d69cd13cdb9fef0667f5e5bb04671074132e9fcb7bc772c"
ROOT = Path(__file__).resolve().parent


def invoke(fixture, binary, cwd, args, status):
    proc = fixture.run(binary, cwd, args)
    assert proc.returncode == status and not proc.stderr, (binary, args, proc)
    wire = json.loads(proc.stdout)
    assert wire["ok"] == (status == 0)
    return proc.stdout, wire


def identity(path):
    info = path.lstat()
    return info.st_ino, info.st_mode, info.st_ctime_ns


def snapshot(cwd):
    files = {}
    for path in cwd.rglob("*"):
        info = path.lstat()
        assert stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode), path
        files[path.relative_to(cwd).as_posix()] = (
            stat.S_IMODE(info.st_mode),
            path.read_bytes() if stat.S_ISREG(info.st_mode) else None,
        )
    return files


def init_case(recipe, explicit, binaries):
    fixture = Fixture()
    with fixture as folder:
        base = Path(folder)
        app = base / ("synthetic project" if explicit else "demo-" + recipe)
        name = "chosen-name" if explicit else app.name
        args = (["apps:init", ".", "--recipe", recipe, "--name", name, "-y", "--format", "json"]
                if explicit else ["init", f"--recipe={recipe}", "--yes", "-j"])
        rows = []
        for binary in binaries:
            app.mkdir(mode=0o700)
            out, wire = invoke(fixture, binary, app, args, 0)
            result = wire["result"]
            assert wire["command"] == "apps:init"
            assert result["appName"] == name and result["answers"] == {"name": name}
            assert result["skippedScaffold"] == []
            token = result["receipt"]["id"]
            assert UUID(token).version == 4 and str(UUID(token)) == token
            assert out.count(token.encode()) == 1
            body = result["preview"]["landofile"].encode()
            assert result["receipt"]["written"] == [".lando.yml"]
            assert f"  id: {recipe}\n".encode() in body
            if recipe == "node-ts":
                assert b'{{ default(env.LANDO_NODE_VERSION, "lts") }}' in body
                assert b'{{ default(env.LOG_LEVEL, "info") }}' in body
            published = snapshot(app)
            assert published == {".lando.yml": (0o644, body)}
            assert result["receipt"]["created"] == [
                {"path": ".lando.yml", "digest": sha256(body).hexdigest(), "mode": 0o644},
            ]
            before = identity(app / ".lando.yml")
            repeat, error = invoke(fixture, binary, app, args, 1)
            assert error["error"]["_tag"] == "InitTargetExistsError"
            assert identity(app / ".lando.yml") == before and snapshot(app) == published
            rows.append((out.replace(token.encode(), b"<UUIDv4>"), repeat, published))
            app.rename(base / ("output-" + binary.name))
        assert all(row == rows[0] for row in rows[1:]), (recipe, args, rows)


def create_case(destination, options, machine_name, binaries):
    fixture = Fixture()
    with fixture as folder:
        base = Path(folder)
        parent = base / "workspace"
        args = [*options, "--yes", "--format=json"]
        args = ["apps:create", "drupal-module", destination, *args]
        rows = []
        for binary in binaries:
            parent.mkdir(mode=0o700)
            plan, approved = invoke(fixture, binary, parent, args + ["--dry-run"], 0)
            assert approved["result"]["approval"] == {"requirement": "exempt", "trustReasons": [], "items": []}
            assert snapshot(parent) == {}
            made, receipt = invoke(fixture, binary, parent, args, 0)
            assert receipt["result"]["answers"] == {"project": machine_name}
            assert receipt["result"]["consent"] == "exempt" and receipt["result"]["started"] is False
            child = parent / destination
            leaf = child / (machine_name + ".info.yml")
            created = snapshot(parent)
            assert set(created) == {destination, leaf.relative_to(parent).as_posix()}
            assert created[destination] == (0o755, None)
            body = f"name: '{machine_name}'\ntype: module\ncore_version_requirement: ^11 || ^12\n".encode()
            assert created[leaf.relative_to(parent).as_posix()] == (0o644, body)
            assert receipt["result"]["files"] == [{
                "path": leaf.name, "action": "render", "mode": "0644", "replaced": False,
                "existed": False, "digest": sha256(body).hexdigest(), "byteLength": len(body),
            }]
            before = identity(child), identity(leaf)
            _, conflict = invoke(fixture, binary, parent, args, 1)
            assert conflict["error"]["_tag"] == "TemplateTargetError"
            assert (identity(child), identity(leaf)) == before and snapshot(parent) == created
            rows.append((plan, made, created))
            parent.rename(base / ("output-" + binary.name))
        assert all(row == rows[0] for row in rows[1:]), (args, rows)


def named_fastapi_case(native: Path) -> None:
    answer = json.loads((ROOT / "acceptance/oracle/init-fastapi-child.json").read_bytes())
    expected = answer["stdout"]
    body = json.loads(expected)["result"]["preview"]["landofile"].encode()
    receipts: set[str] = set()
    for _ in range(2):
        fixture = Fixture()
        with fixture as folder:
            app = Path(folder) / "project"
            app.mkdir()
            args = ["init", "child", "--recipe=fastapi", "--yes", "--format=json"]
            proc = fixture.run(native, app, args)
            assert (proc.returncode, proc.stderr) == (answer["code"], answer["stderr"].encode()), proc
            receipt_id = json.loads(proc.stdout)["result"]["receipt"]["id"]
            assert UUID(receipt_id).version == 4 and str(UUID(receipt_id)) == receipt_id
            assert receipt_id not in receipts
            receipts.add(receipt_id)
            actual = proc.stdout.decode().replace(receipt_id, "<UUIDv4>", 1).replace(str(app), "<PROJECT>", 1)
            assert actual == expected
            assert snapshot(app) == {
                "child": (answer["modes"]["child"], None),
                "child/.lando.yml": (answer["modes"]["child/.lando.yml"], body),
            }


def native_controls(native):
    fixture = Fixture()
    with fixture as folder:
        root = Path(folder)
        app = root / "project"
        app.mkdir()
        init = ["init", ".", "--recipe=fastapi", "--yes", "--format=json"]
        create = ["create", "drupal-module", "sample-module", "--yes", "--format=json"]
        for leaf in (".lando.yml", ".lando.ts", ".lando.local.yml", "keep.txt"):
            path = app / leaf
            path.write_bytes(b"keep\n")
            before = identity(path)
            if leaf in (".lando.yml", ".lando.ts"):
                _, denied = invoke(fixture, native, app, init, 1)
                assert denied["error"]["_tag"] == "InitTargetExistsError"
            else:
                invoke(fixture, native, app, init, 0)
                (app / ".lando.yml").unlink()
            assert identity(path) == before and snapshot(app) == {leaf: (0o644, b"keep\n")}
            path.unlink()
        app.chmod(0o775)
        invoke(fixture, native, app, create, 1)
        assert snapshot(app) == {}
        app.chmod(0o700)
        (app / "sample-module").symlink_to(root / "nonexistent")
        before = identity(app / "sample-module")
        invoke(fixture, native, app, create, 1)
        assert identity(app / "sample-module") == before and not (root / "nonexistent").exists()
        (app / "sample-module").unlink()
        for args in (
            create + ["--add"], create + ["--trust"], create + ["--start"],
            create[:2] + ["../sample-module"] + create[3:],
            init + ["--recipe=./fastapi"],
        ):
            invoke(fixture, native, app, args, 2)
            assert snapshot(app) == {}
        invoke(fixture, native, app, create + ["--project=../escape"], 1)
        assert snapshot(app) == {}
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(lambda _: fixture.run(native, app, create), range(2)))
        assert sorted(result.returncode for result in outcomes) == [0, 1]
        assert sorted(snapshot(app)) == ["sample-module", "sample-module/sample_module.info.yml"]


if __name__ == "__main__":
    oracle = sys.argv[1:] == []
    if oracle:
        sys.path.insert(0, "/suite")
        from cases import preflight

        preflight()
        reference = Path("/suite/reference")
        with reference.open("rb") as executable:
            assert file_digest(executable, "sha256").hexdigest() == REFERENCE_SHA256
        native = Path("/suite/native")
        binaries = (reference, native)
    elif sys.argv[1:] == ["--native"]:
        sys.path.insert(0, str(ROOT / "templates"))
        native = ROOT / "dist/lando"
        binaries = (native,)
        recipes = {row["id"]: row for row in json.loads((ROOT / "recipe_catalog.json").read_bytes())}
        for recipe in RECIPES:
            assert recipes[recipe]["prompts"] == recipes[recipe]["files"] == []
        os.umask(0o022)
    else:
        raise SystemExit("Use --native for the local Linux fixture gate")
    from reference_fixture import Fixture

    for recipe in RECIPES:
        for explicit in (False, True):
            init_case(recipe, explicit, binaries)
    create_case("sample-module", [], "sample_module", binaries)
    create_case("renamed-module", ["--project=custom_machine"], "custom_machine", binaries)
    create_case("split-module", ["--project", "split_machine"], "split_machine", binaries)
    native_controls(native)
    if oracle:
        assert not os.listdir("/tmp")
    else:
        named_fastapi_case(native)
    scope = "exact compiled comparisons" if oracle else "native fixtures"
    print(f"8 stock init/repeat and 3 Drupal create/dry-run {scope} plus refusal and collision controls passed")
