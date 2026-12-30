"""Compare compiled machine create descriptions to the bundled describe route."""
import json
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
BINARY = ROOT / "dist/lando"
IDS = ("drupal-module", "hugo", "mailpit", "mean", "node-postgres", "plugin", "rails", "redis")


def main():
    with tempfile.TemporaryDirectory(prefix="create describe ") as tmp:
        root = Path(tmp).resolve()
        sentinel = root / "keep"
        sentinel.write_bytes(b"unchanged\n")

        def snapshot():
            return {p.relative_to(root): (st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
                    for p in [root, *root.rglob("*")] for st in [p.lstat()]}

        before = snapshot()

        def run(*args):
            result = subprocess.run([BINARY, *args], cwd=root, env={"NO_COLOR": "1"},
                                    stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
            assert snapshot() == before, args
            return result

        for template in IDS:
            original = run("meta:templates:describe", template, "--format=json")
            assert original.returncode == 0 and not original.stderr, original
            assert json.loads(original.stdout)["result"]["template"]["id"] == template
            assert b'"command":"meta:templates:describe"' in original.stdout
            expected = original.stdout.replace(b'"command":"meta:templates:describe"',
                                               b'"command":"apps:create"', 1)
            for command in ("create", "apps:create"):
                for fmt in (("--format=json",), ("--format", "json")):
                    result = run(command, template, "--describe", *fmt)
                    assert (result.returncode, result.stdout, result.stderr) == (0, expected, b""), result

        for args in (
            ("create", "./hugo", "--describe", "--format=json"),
            ("create", "index:unknown", "--describe", "--format=json"),
            ("create", "hugo", "--describe", "--format=json", "--trust"),
            ("create", "hugo", "--describe", "--format=json", "--dry-run"),
            ("create", "hugo", "--describe", "--format=json", "--index-url=https://example.invalid/"),
            ("create", "hugo", "target", "--describe", "--format=json"),
        ):
            assert run(*args).returncode != 0, args
    print("32 byte-exact bundled create descriptions and 6 untouched refusal fixtures passed")


if __name__ == "__main__":
    main()
