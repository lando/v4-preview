"""Compile external callers against the staged UI package, including rejected uses."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HEADER = """namespace caller
pub fn main() -> u8 needs { std.sys.Stdio } {
"""
COMMITTER = HEADER + "    let terminal = ui.committer()\n"
STREAM = HEADER + """
    let s = try { ui.stream(.Some(15), .Some(ui.redactor(["synthetic-value"])))? }
            catch { _ => return 90 }
    s.append("synthe")
"""
STREAM_NEGATIVE = [
    ("not_copyable", "let copy = s.clone()\n    copy.discard()\n    s.discard()"),
    ("linear_not_consumed", "s.append(\"more\")"),
    ("privacy_violation", "let ui.Stream { pending, expected, registry, overflow } = s"),
    ("use_after_move", "let _ = try s.finish()\n    s.discard()"),
    ("use_after_move", 's.discard()\n    s.append("more")'),
    ("live_view", "let other = s\n    s.discard()\n    other.discard()"),
]

POSITIVE = """
    s.append("tic-value")
    let .Ok(result) = try s.finish() else { return 91 }
    if result != "[redacted]" { return 92 }
    let terminal = ui.committer()
    let silent = ui.committer()
    let _ = silent.attempt([], 0)
    let zero = silent.commit([ui.line(.Stdout, "unexpected")], 97)
    let writes: Vec<ui.Write> = [
        ui.line(.Stdout, "first"),
        .Bytes { channel: .Stderr, data: [0, 255] },
        ui.line(.Stdout, "last"),
    ]
    let first = terminal.attempt(writes, 23)
    let again = terminal.attempt([ui.line(.Stderr, "duplicate")], 98)
    let final = terminal.commit([ui.line(.Stdout, "fallback")], 99)
    if zero == 0 && first == again && again == final { final } else { 100 }
"""
NEGATIVE = {
    "privacy_violation": "let ui.Committer { status: _ } = terminal\n    0",
    "linear_not_consumed": "terminal.attempt([], 0)",
    "not_copyable": """let duplicate = terminal.clone()
    let _ = duplicate.commit([], 0)
    terminal.commit([], 0)""",
    "use_after_move": """let _ = terminal.commit([], 0)
    terminal.commit([], 0)""",
}


def exercise(binary):
    def run(stdout, stderr, expected):
        p = subprocess.run([binary], env={}, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr, timeout=5)
        if (p.returncode, p.stdout, p.stderr) != expected:
            raise SystemExit(f"Unexpected delivery: {p}")

    run(subprocess.PIPE, subprocess.PIPE, (23, b"first\nlast\n", bytes([0, 255])))
    run(subprocess.PIPE, subprocess.STDOUT, (23, b"first\n\x00\xfflast\n", None))
    read, write = os.pipe()
    os.close(read)
    with os.fdopen(write, "wb") as broken:
        run(broken, subprocess.PIPE, (141, None, b""))
        run(subprocess.PIPE, broken, (141, b"first\n", None))
    # A read-only descriptor makes the second write fail with EBADF.
    with open(os.devnull, "rb") as readonly:
        run(subprocess.PIPE, readonly, (1, b"first\n", None))


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    (root / "ui").mkdir()
    for source in Path(__file__).resolve().parents[1].glob("*.blood"):
        shutil.copyfile(source, root / "ui" / source.name)
    (root / "workspace.blood").write_text('Workspace { toolchain: "0.0.26", members: ["ui", "caller"] }')
    caller = root / "caller"
    caller.mkdir()
    (caller / "package.blood").write_text(
        'Package { name: "caller", entry: "caller.main", caps: [.Stdio, .Env], '
        'deps: [Dep { name: "ui", caps: [.Stdio, .Env] }] }')
    source = caller / "main.blood"
    source.write_text(STREAM + POSITIVE + "}\n")
    subprocess.run(["blood", "build", "caller.main", "--release", "--offline", "-o", "positive"],
                   cwd=root, check=True)
    exercise(root / "positive")
    rejected = [(COMMITTER, reason, body) for reason, body in NEGATIVE.items()]
    rejected.extend((STREAM, reason, body + "\n    0") for reason, body in STREAM_NEGATIVE)
    for header, reason, body in rejected:
        source.write_text(header + "    " + body + "\n}\n")
        check = subprocess.run(["blood", "check", "--offline"], cwd=root, capture_output=True, text=True)
        if not check.returncode or f"rejected {reason}:" not in check.stderr + check.stdout:
            raise SystemExit(f"Expected {reason}: {check.stdout}{check.stderr}")
    print(f"Passed split redaction, 5 delivery and {len(rejected)} ownership rejection cases")
