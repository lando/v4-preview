"""Compile a separate, capability-free caller against the staged SDK."""
from pathlib import Path
import subprocess


def check_owner(root, env):
    owner = root / "owner"
    owner.mkdir()
    (root / "workspace.blood").write_text('Workspace { toolchain: "0.0.26", members: ["sdk", "owner"] }')
    (owner / "package.blood").write_text(
        'Package { name: "owner", caps: [], deps: [Dep { name: "sdk", caps: [] }] }')
    template = Path(__file__).with_name("owner.blood.in").read_text()
    source = owner / "main.blood"
    source.write_text(template)
    binary = root / "linear"
    subprocess.run(["blood", "--frozen", "build", "owner.main", "--release", "-o", binary],
                   cwd=root, check=True, timeout=120)
    subprocess.run([binary], cwd=root, env=env, check=True, timeout=10)
    # Change exactly one use of a live session per compile. The last column
    # selects the offending expression when the error is in a helper or later use.
    cases = [
        ("clone", "not_copyable", "let duplicate = session.clone()", "", ""),
        ("reuse", "use_after_move", "let _ = sdk.cancel_and_close(move session)", "",
         "if (try wrong_id(mut session)).is_ok()"),
        ("drop", "linear_not_consumed", 'if init.invocationId == "1" { return 0 }', "", ""),
        ("discard_close", "linear_not_consumed", "return discard(move session)", """
priv fn discard(move s: sdk.CommandSession) -> u8 {
    let _ = sdk.close_commands(move s)
    0
}
""", "let _ = sdk.close_commands(move s)"),
        ("propagate", "linear_not_consumed",
         'if init.invocationId == "1" { let _ = try leak(move session); return 1 }', """
priv fn leak(move s: sdk.CommandSession) fails { sdk.Refusal } {
    let _ = wrong_id(mut s)?
    let _ = sdk.cancel_and_close(move s)
}
""", "let _ = wrong_id(mut s)?"),
        ("duplicate", "use_after_move", "both(move session, move session)", """
priv fn both(move a: sdk.CommandSession, move b: sdk.CommandSession) {
    let _ = sdk.cancel_and_close(move a)
    let _ = sdk.cancel_and_close(move b)
}
""", ""),
        ("borrow_twice", "aliased_call_arguments", "overlap(mut session, mut session)", """
priv fn overlap(mut a: sdk.CommandSession, mut b: sdk.CommandSession) {
    let _ = try wrong_id(mut a)
    let _ = try wrong_id(mut b)
}
""", ""),
        ("consume_borrow", "mut_place_empty", "consume(mut session)", """
priv fn consume(mut s: sdk.CommandSession) {
    let _ = sdk.cancel_and_close(move s)
}
""", "let _ = sdk.cancel_and_close(move s)"),
        ("mutate_read", "cannot_mutate_immutable_borrow", "read(session)", """
priv fn read(s: sdk.CommandSession) {
    let _ = try wrong_id(mut s)
}
""", "let _ = try wrong_id(mut s)"),
    ]
    for case, diagnostic, line, helper, target in cases:
        program = template.replace("// NEGATIVE", line) + helper
        source.write_text(program)
        number = program.count("\n", 0, program.index(target or line)) + 1
        proc = subprocess.run(["blood", "--frozen", "check"], cwd=root, timeout=60,
                              text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        failures = [s for s in proc.stdout.splitlines() if " rejected " in s]
        if (proc.returncode != 1 or len(failures) != 1 or f"rejected {diagnostic}:" not in failures[0]
                or f"at owner/main.blood:{number}:" not in failures[0]):
            raise AssertionError((case, number, proc.returncode, proc.stdout[:500]))
        print(case, diagnostic, flush=True)
    source.write_text(template)
    print(f"1 compiled ownership control and {len(cases)} compiler refusals passed")
