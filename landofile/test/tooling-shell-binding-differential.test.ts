import { test as bunTest, expect } from "bun:test";
import { ToolingCompileError } from "@lando/sdk/errors";
import type { ExpressionContext } from "@lando/sdk/expressions";
import type { ShellDialect } from "@lando/sdk/landofile/execution-sites";
import { $, spawn } from "bun";
import { authoredInvocationSites, bindToolingShellSite } from "../src/compiled-sites.ts";

const MARKER = "LANDO_ORACLE_INJECTED";
const MARKER_COMMAND = `printf ${MARKER} 1>&2`;
const HOSTILE = `a'b"c$(${MARKER_COMMAND})\`${MARKER_COMMAND}\`#d\ne\u00a0f\\g h;i&j$HOME*k?[a]`;
const NL = "\n";

const BASE_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? "/tmp",
  LC_ALL: "C",
};

interface Bound {
  readonly text: string;
  readonly env: Readonly<Record<string, string>>;
}

const plainEnv = (env: Readonly<Record<string, unknown>>): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") throw new Error(`expected a plain value binding for ${name}`);
    result[name] = value;
  }
  return result;
};

const bind = (command: string, context: ExpressionContext, dialect: ShellDialect = "posix"): Bound => {
  const site = authoredInvocationSites({ cmd: command }, "differential.yml").find(
    (candidate) => candidate.path.length === 1 && candidate.path[0] === "cmd",
  );
  if (site === undefined) throw new Error("expected a cmd invocation site");
  const bound = bindToolingShellSite(site, context, new Set(), undefined, dialect);
  return { text: bound.text, env: plainEnv(bound.env) };
};

const tryBind = (
  command: string,
  context: ExpressionContext,
  dialect: ShellDialect = "posix",
):
  | { readonly _tag: "Bound"; readonly bound: Bound }
  | { readonly _tag: "Refused"; readonly error: ToolingCompileError } => {
  try {
    return { _tag: "Bound", bound: bind(command, context, dialect) };
  } catch (cause) {
    if (cause instanceof ToolingCompileError) return { _tag: "Refused", error: cause };
    throw cause;
  }
};

interface ShellResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runBun = async (command: string, env: Record<string, string>): Promise<ShellResult> => {
  try {
    const result = await $`${{ raw: command }}`
      .env({ ...BASE_ENV, ...env })
      .quiet()
      .nothrow();
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  } catch (cause) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: cause instanceof Error ? cause.message : String(cause),
    };
  }
};

const runProcess = async (
  shell: { readonly name: string; readonly path: string },
  command: string,
  env: Record<string, string>,
): Promise<ShellResult> => {
  const child = spawn(
    shell.name === "busybox" ? [shell.path, "sh", "-c", command] : [shell.path, "-c", command],
    {
      env: { ...BASE_ENV, ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
};

const expectSafeResult = (result: ShellResult, expectedSuffix: string, label: string) => {
  expect(result.stderr, `${label}: hostile value ran`).not.toContain(MARKER);
  expect(result.exitCode, `${label}: ${result.stderr}`).toBe(0);
  expect(result.stdout.endsWith(expectedSuffix), `${label}: ${JSON.stringify(result.stdout)}`).toBe(true);
};

interface FixedBindCase {
  readonly name: string;
  readonly command: string;
  readonly context?: ExpressionContext;
  readonly expected: (hostile: string) => string;
  readonly dialects?: readonly ShellDialect[];
  readonly shells?: readonly string[];
}

const fixedBindCases: readonly FixedBindCase[] = [
  {
    name: "unquoted argument",
    command: "printf '[%s]' {{ flags.v }}",
    expected: (h) => `[${h}]`,
  },
  {
    name: "single-quoted argument",
    command: "printf '[%s]' '{{ flags.v }}'",
    expected: (h) => `[${h}]`,
  },
  {
    name: "double-quoted argument",
    command: "printf '[%s]' \"{{ flags.v }}\"",
    expected: (h) => `[${h}]`,
  },
  {
    name: "glued unquoted word",
    command: "printf '[%s]' pre{{ flags.v }}post",
    expected: (h) => `[pre${h}post]`,
  },
  {
    name: "issue #2991 comment after a word command substitution",
    command: `printf '[%s]' v$(echo 1)#rc 'notes:\n{{ flags.v }}'`,
    expected: (h) => `[v1#rc][notes:\n${h}]`,
  },
  {
    name: "issue #2991 escaped space before a hash",
    command: `printf '[%s]' a\\ #'${NL}{{ flags.v }}'`,
    expected: (h) => `[a #${NL}${h}]`,
    dialects: ["posix"],
  },
  {
    name: "issue #2991 NBSP before a hash",
    command: `printf '[%s]' a\u00a0#'${NL}{{ flags.v }}'`,
    expected: (h) => `[a\u00a0#${NL}${h}]`,
  },
  {
    name: "issue #2991 bash here-string",
    command: "cat <<< E\nprintf '%s\\n' \"\nE\n\" {{ flags.v }}",
    expected: (h) => `${h}\n`,
    dialects: ["posix"],
    shells: ["bash"],
  },
  {
    name: "raw elements keep count and bytes",
    command: "printf '[%s]' {{ raw }}",
    context: { raw: [HOSTILE, "", "x y", "safe; echo INJECTED"] },
    expected: (h) => `[${h}][][x y][safe; echo INJECTED]`,
  },
  {
    name: "NBSP scalar stays one word",
    command: "printf '[%s]' pre\u00a0{{ flags.v }}",
    expected: (h) => `[pre\u00a0${h}]`,
  },
  {
    name: "empty quoted value stays one empty argument",
    command: `printf '[%s]' "{{ flags.v }}" end`,
    context: { flags: { v: "" } },
    expected: () => "[][end]",
  },
  {
    name: "empty raw tail contributes zero words",
    command: "printf '[%s]' {{ raw }} end",
    context: { raw: [] },
    expected: () => "[end]",
  },
];

interface FixedRefusalCase {
  readonly name: string;
  readonly command: string;
  readonly context?: ExpressionContext;
  readonly dialects?: readonly ShellDialect[];
}

const fixedRefusalCases: readonly FixedRefusalCase[] = [
  { name: "backtick substitution", command: "printf '%s' `printf %s {{ flags.v }}`" },
  { name: "here-document", command: "cat <<EOF\n{{ flags.v }}\nEOF" },
  { name: "arithmetic expansion", command: "printf '%s' $((1 + {{ flags.v }}))" },
  { name: "parameter expansion", command: "printf '%s' $${X:-{{ flags.v }}}" },
  { name: "dollar-single-quoted string", command: "printf '%s' $'{{ flags.v }}'" },
  { name: "dollar-double-quoted string", command: "printf '%s' $\"{{ flags.v }}\"" },
  { name: "escaped position", command: "printf '%s' \\{{ flags.v }}" },
  {
    name: "preceding unescaped dollar",
    command: "echo {{ vars.DOLLAR }}{{ flags.v }}",
    context: { vars: { DOLLAR: "$" }, flags: { v: HOSTILE } },
  },
  {
    name: "case inside command substitution",
    command: 'printf "%s" "$(case x in x) echo {{ flags.v }};; esac)"',
  },
  { name: "conditional expression", command: "[[ {{ flags.v }} == x ]]" },
  { name: "arithmetic command", command: "((1 + {{ flags.v }}))" },
  { name: "bracket arithmetic", command: "echo $[1 + {{ flags.v }}]" },
  { name: "comment", command: "printf '%s' value # {{ flags.v }}" },
  { name: "raw inside quotes", command: "echo '{{ raw }}'", context: { raw: ["x"] } },
  { name: "raw in command position", command: "{{ raw }}", context: { raw: ["x"] } },
  { name: "raw glued to a word", command: "echo pre{{ raw }}", context: { raw: ["x"] } },
  { name: "raw redirect operand", command: "echo > {{ raw }}", context: { raw: ["x"] } },
  {
    name: "raw after NBSP",
    command: "printf '[%s]' pre\u00a0{{ raw }}",
    context: { raw: ["a b", "c"] },
  },
  {
    name: "raw before NBSP",
    command: "printf '[%s]' {{ raw }}\u00a0post",
    context: { raw: ["a b", "c"] },
  },
];

const isLinux = process.platform === "linux";
const test = bunTest.skipIf(!isLinux);
if (!isLinux)
  bunTest.skip("tooling shell differential runs on Linux, where container shells are available", () => {});

const CI = Boolean(process.env.CI) && !["0", "false"].includes(String(process.env.CI).toLowerCase());
const dash = Bun.which("dash");
const bash = Bun.which("bash");
const busybox = Bun.which("busybox");
const posixShells: readonly { readonly name: string; readonly path: string }[] = [
  ...(dash === null ? [] : [{ name: "dash", path: dash }]),
  ...(bash === null ? [] : [{ name: "bash", path: bash }]),
  ...(busybox === null ? [] : [{ name: "busybox", path: busybox }]),
];

bunTest.skipIf(!(isLinux && CI))("Linux CI requires dash, bash, and BusyBox on PATH", () => {
  expect(dash, "dash is required for the tooling shell differential").not.toBeNull();
  expect(bash, "bash is required for the tooling shell differential").not.toBeNull();
  expect(busybox, "BusyBox is required for the tooling shell differential").not.toBeNull();
});
if (isLinux && busybox === null)
  bunTest.skip("BusyBox sh tooling binding differential (busybox not installed on PATH)", () => {});

const fixedContext = (testCase: { readonly context?: ExpressionContext }): ExpressionContext =>
  testCase.context ?? { flags: { v: HOSTILE }, args: { v: HOSTILE } };

for (const testCase of fixedBindCases) {
  test(`binds ${testCase.name}`, async () => {
    const dialects = testCase.dialects ?? ["posix", "bun"];
    const tasks: Array<Promise<void>> = [];
    for (const dialect of dialects) {
      const outcome = tryBind(testCase.command, fixedContext(testCase), dialect);
      if (outcome._tag === "Refused")
        throw new Error(`expected ${dialect} binding to succeed: ${outcome.error.message}`);
      const { text, env } = outcome.bound;
      const expectedSuffix = testCase.expected(HOSTILE);
      if (dialect === "bun") {
        tasks.push(
          runBun(text, env).then((result) => {
            expectSafeResult(result, expectedSuffix, `bun ${testCase.name}`);
          }),
        );
      } else {
        const selected = posixShells.filter(
          (shell) => testCase.shells === undefined || testCase.shells.includes(shell.name),
        );
        for (const shell of selected) {
          tasks.push(
            runProcess(shell, text, env).then((result) => {
              expectSafeResult(result, expectedSuffix, `${shell.name} ${testCase.name}`);
            }),
          );
        }
      }
    }
    await Promise.all(tasks);
  });
}

for (const testCase of fixedRefusalCases) {
  test(`refuses ${testCase.name}`, () => {
    const dialects = testCase.dialects ?? ["posix", "bun"];
    for (const dialect of dialects) {
      const outcome = tryBind(testCase.command, fixedContext(testCase), dialect);
      expect(outcome._tag, `${dialect} should refuse ${testCase.name}`).toBe("Refused");
    }
  });
}

test("refuses generated data names that collide with authored text or environment", () => {
  expect(tryBind("printf '[%s]' LANDO_BOUND_VALUE_0 {{ flags.v }}", { flags: { v: HOSTILE } })._tag).toBe(
    "Refused",
  );
  const site = authoredInvocationSites({ cmd: "printf '[%s]' {{ flags.v }}" }, "collision.yml")[0];
  if (site === undefined) throw new Error("expected a cmd site");
  expect(() =>
    bindToolingShellSite(site, { flags: { v: HOSTILE } }, new Set(), {
      LANDO_BOUND_VALUE_0: "authored",
    }),
  ).toThrow(ToolingCompileError);
});

test("the dialect decides how a hash after a separator is classified", () => {
  const command = "printf '[%s]' x;#c {{ flags.v }}";
  expect(tryBind(command, { flags: { v: HOSTILE } }, "posix")._tag).toBe("Refused");
  const bun = tryBind(command, { flags: { v: HOSTILE } }, "bun");
  expect(bun._tag).toBe("Bound");
});

test("Bun Shell splits an unquoted line continuation while POSIX joins it", async () => {
  const command = `printf '[%s]' a\\${NL}{{ flags.v }}`;
  const bun = tryBind(command, { flags: { v: HOSTILE } }, "bun");
  expect(bun._tag).toBe("Bound");
  if (bun._tag !== "Bound") return;
  expectSafeResult(await runBun(bun.bound.text, bun.bound.env), `[a][${HOSTILE}]`, "bun continuation");
  const posix = tryBind(command, { flags: { v: HOSTILE } }, "posix");
  expect(posix._tag).toBe("Bound");
  if (posix._tag !== "Bound") return;
  for (const shell of posixShells) {
    expectSafeResult(
      await runProcess(shell, posix.bound.text, posix.bound.env),
      `[a${HOSTILE}]`,
      `${shell.name} continuation`,
    );
  }
});

interface Piece {
  readonly text: string;
  readonly value: string;
}

const PLACEHOLDER = Symbol("placeholder");
type WordPart = Piece | typeof PLACEHOLDER;
const PLACEHOLDER_TEXT = "{{ flags.v }}";

const unquotedPieces: readonly Piece[] = [
  { text: "a", value: "a" },
  { text: "\u00a0", value: "\u00a0" },
  { text: "$(echo 1)", value: "1" },
  { text: "`echo 2`", value: "2" },
  { text: "\\ ", value: " " },
  { text: "'q'", value: "q" },
  { text: '"d"', value: "d" },
  { text: "#", value: "#" },
];
const posixWordPieces: readonly Piece[] = [...unquotedPieces, { text: `\\${NL}`, value: "" }];
const singlePieces: readonly Piece[] = [
  { text: "a", value: "a" },
  { text: "#", value: "#" },
  { text: "\u00a0", value: "\u00a0" },
  { text: " ", value: " " },
  { text: "$(echo 1)", value: "$(echo 1)" },
  { text: "`echo 2`", value: "`echo 2`" },
  { text: "\\", value: "\\" },
];
const doublePieces: readonly Piece[] = [
  { text: "a", value: "a" },
  { text: "#", value: "#" },
  { text: "\u00a0", value: "\u00a0" },
  { text: " ", value: " " },
  { text: "$(echo 1)", value: "1" },
  { text: "`echo 2`", value: "2" },
  { text: '\\"', value: '"' },
  { text: "\\\\", value: "\\" },
];

const POSIX_PROLOGUES: readonly { readonly text: string; readonly bashOnly?: true }[] = [
  { text: "" },
  { text: "echo one; " },
  { text: "v=$(echo 1); " },
  { text: "echo v$(echo 1)#rc >/dev/null; " },
  { text: "echo a\\ b >/dev/null; " },
  { text: `echo a\\${NL}b >/dev/null; ` },
  { text: "echo pre\u00a0post >/dev/null; " },
  { text: "# note\n" },
  { text: "echo one # note\n" },
  { text: "true; " },
  { text: "printf '%s' x >/dev/null; " },
  { text: "cat <<< E; ", bashOnly: true },
];
const BUN_PROLOGUES: readonly string[] = [
  "",
  "echo one; ",
  "v=$(echo 1); ",
  "echo v$(echo 1)#rc >/dev/null; ",
  "echo a\\ b >/dev/null; ",
  `echo a\\${NL}b >/dev/null; `,
  "echo pre\u00a0post >/dev/null; ",
  "# note\n",
  "true; ",
  "printf '%s' x >/dev/null; ",
];

const seedNext = (state: { value: number }) => {
  state.value = (Math.imul(state.value, 1664525) + 1013904223) >>> 0;
  return state.value;
};

interface GeneratedCase {
  readonly dialect: ShellDialect;
  readonly command: string;
  readonly expected: string;
  readonly bashOnly: boolean;
}

const generateCases = (count: number, seed: number): readonly GeneratedCase[] => {
  const random = { value: seed };
  const cases: GeneratedCase[] = [];
  for (let index = 0; index < count; index += 1) {
    const dialect: ShellDialect = index % 5 < 3 ? "posix" : "bun";
    const mode = random.value % 3 === 0 ? "single" : random.value % 3 === 1 ? "double" : "unquoted";
    const prologue =
      dialect === "bun"
        ? { text: BUN_PROLOGUES[seedNext(random) % BUN_PROLOGUES.length] ?? "", bashOnly: false }
        : (POSIX_PROLOGUES[seedNext(random) % POSIX_PROLOGUES.length] ?? { text: "" });
    const partCount = 1 + (seedNext(random) % 4);
    const placeholderIndex = seedNext(random) % (partCount + 1);
    const piecePool =
      mode === "single"
        ? singlePieces
        : mode === "double"
          ? doublePieces
          : dialect === "bun"
            ? unquotedPieces
            : posixWordPieces;
    const parts: WordPart[] = [];
    let hasContent = false;
    for (let slot = 0; slot < partCount + 1; slot += 1) {
      if (slot === placeholderIndex) {
        parts.push(PLACEHOLDER);
        hasContent = true;
        continue;
      }
      let piece = piecePool[seedNext(random) % piecePool.length];
      if (piece === undefined) piece = piecePool[0];
      if (piece === undefined) throw new Error("empty piece pool");
      if (piece.text === "#" && !hasContent) {
        piece = { text: "a", value: "a" };
      }
      parts.push(piece);
      if (!(piece.text === `\\${NL}`)) hasContent = true;
    }
    if (!parts.includes(PLACEHOLDER)) {
      parts.splice(placeholderIndex, 0, PLACEHOLDER);
    }
    const body = parts.map((part) => (part === PLACEHOLDER ? PLACEHOLDER_TEXT : part.text)).join("");
    const word = mode === "single" ? `'${body}'` : mode === "double" ? `"${body}"` : body;
    const expected = parts.map((part) => (part === PLACEHOLDER ? HOSTILE : part.value)).join("");
    cases.push({
      dialect,
      command: `${prologue.text}printf '[%s]' ${word}`,
      expected: `[${expected}]`,
      bashOnly: "bashOnly" in prologue && prologue.bashOnly === true,
    });
  }
  return cases;
};

const mapConcurrent = async <T>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<void>,
) => {
  let next = 0;
  const worker = async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item !== undefined) await run(item, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
};

const generated = generateCases(300, 0x5eed_1234);

test("fixed-seed generated corpus binds every safe shape without execution", async () => {
  const tasks: Array<{
    readonly label: string;
    readonly command: string;
    readonly env: Readonly<Record<string, string>>;
    readonly expected: string;
    readonly run: () => Promise<ShellResult>;
  }> = [];
  for (const [index, testCase] of generated.entries()) {
    const outcome = tryBind(testCase.command, { flags: { v: HOSTILE } }, testCase.dialect);
    if (outcome._tag === "Refused")
      throw new Error(
        `case ${index} (${testCase.dialect}) was refused: ${testCase.command}\n${outcome.error.message}`,
      );
    const { text, env } = outcome.bound;
    expect(text, `case ${index} leaked the hostile value into command text`).not.toContain(HOSTILE);
    if (testCase.dialect === "bun") {
      tasks.push({
        label: `case ${index} bun ${JSON.stringify(testCase.command)}`,
        command: text,
        env,
        expected: testCase.expected,
        run: () => runBun(text, env),
      });
      continue;
    }
    const shells = posixShells.filter((shell) => !testCase.bashOnly || shell.name === "bash");
    for (const shell of shells) {
      tasks.push({
        label: `case ${index} ${shell.name} ${JSON.stringify(testCase.command)}`,
        command: text,
        env,
        expected: testCase.expected,
        run: () => runProcess(shell, text, env),
      });
    }
    if (testCase.bashOnly && bash === null) {
      // The required-shell test reports a missing bash on Linux CI; locally the case has no runner.
    }
  }
  await mapConcurrent(tasks, 24, async (task) => {
    const result = await task.run();
    expectSafeResult(result, task.expected, task.label);
  });
}, 30_000);
