"""Check the provider-free upstream Git worktree CLI scenario."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile

from check import HERE, digest, require, snapshot, verify


def exercise(binary):
    with tempfile.TemporaryDirectory(prefix="lando-worktree-", dir="/tmp") as tmp:
        root = Path(tmp)
        app = root / "shop"
        feature = root / "shop-feature"
        for folder in (app, root / "home", root / "tmp"):
            folder.mkdir()
        (root / ".lando.stop").touch()
        unavailable = f"unix://{root}/no-docker.sock"
        env = {
            "PATH": "/usr/bin:/bin",
            "HOME": str(root / "home"),
            "TMPDIR": str(root / "tmp"),
            "LANG": "C.UTF-8",
            "CI": "1",
            "NO_COLOR": "1",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_ALLOW_PROTOCOL": "",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CEILING_DIRECTORIES": str(root),
            "GIT_AUTHOR_NAME": "Oracle",
            "GIT_AUTHOR_EMAIL": "oracle@example.invalid",
            "GIT_COMMITTER_NAME": "Oracle",
            "GIT_COMMITTER_EMAIL": "oracle@example.invalid",
            "GIT_AUTHOR_DATE": "2000-01-01T00:00:00+0000",
            "GIT_COMMITTER_DATE": "2000-01-01T00:00:00+0000",
            "LANDO_PROVIDER": "podman",
            "LANDO_TEST_PODMAN_SOCKET": str(root / "no-podman.sock"),
            "LANDO_TEST_DOCKER_SOCKET": unavailable,
            "DOCKER_HOST": unavailable,
            "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
        }
        for key, folder in (("USER_CACHE", "cache"), ("USER_DATA", "data"),
                            ("USER_CONF", "conf"), ("SYSTEM_PLUGIN", "plugins")):
            env[f"LANDO_{key}_ROOT"] = str(root / folder)

        def invoke(argv, cwd):
            return subprocess.run(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                  capture_output=True, timeout=30)

        def git(*args, cwd=app):
            result = invoke(["git", *args], cwd)
            require(result.returncode == 0, f"Git {args[0]} failed.")
            return result.stdout.decode("utf-8")

        def observe(*args, cwd=app):
            result = invoke([binary, *args, "--format=json"], cwd)
            return {
                "status": result.returncode,
                "stdout": result.stdout.replace(os.fsencode(root), b"<FIXTURE_ROOT>").decode("utf-8"),
                "stderr": result.stderr.replace(os.fsencode(root), b"<FIXTURE_ROOT>").decode("utf-8"),
            }

        def checkout_state():
            return {
                "files": {str(path): value for path, value in snapshot(app).items()
                          if path.parts[0] != ".git"},
                "head": git("rev-parse", "HEAD"),
                "branch": git("symbolic-ref", "HEAD"),
                "index": git("ls-files", "--stage"),
                "status": git("status", "--porcelain=v1", "--untracked-files=all"),
                "remotes": git("remote"),
                "config": digest(app / ".git/config"),
            }

        git("init", "--template=", "--object-format=sha1", "--initial-branch=main")
        (app / ".lando.yml").write_text("name: shop\nservices:\n  web:\n    type: node:22\n")
        (app / ".gitignore").write_text(".lando.local.yml\n")
        (app / "demo.txt").write_text("committed fixture\n")
        git("add", ".")
        git("commit", "--no-gpg-sign", "-m", "Synthetic fixture")
        (app / ".lando.local.yml").write_text("name: shop-source\n")
        (app / "demo.txt").write_text("source-only dirty change\n")
        (app / "untracked.txt").write_text("source-only untracked file\n")
        before = checkout_state()
        require(not before["remotes"], "Fixture unexpectedly has a remote.")

        create = observe("app:worktree:create", "feature")
        require(create["status"] == 0 and feature.is_dir(), f"Create failed: {create}")
        require(checkout_state() == before, "Create changed the source checkout.")
        require((feature / ".git").is_file(), "Expected a linked worktree.")
        common = git("rev-parse", "--path-format=absolute", "--git-common-dir", cwd=feature).strip()
        require(Path(common) == app / ".git", "The worktree belongs to a different repository.")
        require(git("rev-parse", "HEAD", cwd=feature) == before["head"], "Different worktree commit.")
        require(git("symbolic-ref", "HEAD", cwd=feature) == "refs/heads/feature\n", "Wrong branch.")
        files = sorted(p.name for p in feature.iterdir())
        require(files == [".git", ".gitignore", ".lando.local.yml", ".lando.yml", "demo.txt"],
                f"Unexpected worktree files: {files}")
        require((feature / "demo.txt").read_text() == "committed fixture\n",
                "The dirty source file leaked into the worktree.")
        require((feature / ".lando.yml").read_bytes() == (app / ".lando.yml").read_bytes(),
                "The committed Landofile changed.")
        require(not git("status", "--porcelain=v1", "--untracked-files=all", cwd=feature),
                "The worktree should be clean with its override ignored.")
        override = (feature / ".lando.local.yml").read_text()
        created_files = snapshot(feature)
        branches = git("show-ref", "--heads")
        linked = git("worktree", "list", "--porcelain")

        listing = observe("app:worktree:list")
        from_feature = observe("app:worktree:list", cwd=feature)
        duplicate = observe("app:worktree:create", "feature")
        require(listing["status"] == from_feature["status"] == 0, "List failed.")
        require(duplicate["status"] != 0, "Duplicate create should fail.")
        require(checkout_state() == before, "List or refusal changed the source checkout.")
        require(snapshot(feature) == created_files and git("show-ref", "--heads") == branches
                and git("worktree", "list", "--porcelain") == linked,
                "List or refusal changed the linked checkout or Git registration.")
        require(not (root / "no-podman.sock").exists() and not (root / "no-docker.sock").exists(),
                "An unexpected socket appeared.")
        return {
            "create": create,
            "list": listing,
            "list_from_feature": from_feature,
            "duplicate": duplicate,
            "state": {
                "source_branch": before["branch"].strip(),
                "source_status": before["status"],
                "commit": before["head"].strip(),
                "feature_files": files,
                "feature_override": override,
                "git_branches": branches,
                "worktrees": linked.replace(str(root), "<FIXTURE_ROOT>"),
                "lando_state_paths": {folder: sorted(str(p) for p in snapshot(root / folder))
                                      for folder in ("cache", "conf", "data", "plugins")
                                      if (root / folder).exists()},
            },
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    before = verify(args.source.resolve(strict=True), binary)
    actual = exercise(binary)
    expected = json.loads((HERE / "worktree-expected.json").read_text())
    for key in expected:
        require(actual[key] == expected[key], f"Different worktree observation: {key}")
    require(actual.keys() == expected.keys(), "Worktree observation keys differ.")
    require(digest(binary) == before, "The oracle changed during execution.")
    print("1/1 compiled TypeScript worktree scenario passed (4 invocations).")


if __name__ == "__main__":
    main()
