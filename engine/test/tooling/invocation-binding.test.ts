import { expect, test } from "bun:test";
import { authoredInvocationSites } from "@lando/landofile/compiled-sites";
import type { ExpressionContext } from "@lando/sdk/expressions";
import type { EnvironmentValue, ToolingTaskShape } from "@lando/sdk/schema";
import { $, spawn } from "bun";
import { Effect } from "effect";
import { resolveLeaf, resolveToolingTaskShape } from "../../src/tooling/step-runner.ts";

interface ShellResult {
  readonly exitCode: number;
  readonly stdout: string;
}

const program = `${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' --`;
const resolve = (cmd: string, context: ExpressionContext, vars: ToolingTaskShape["vars"] = {}) => {
  const task = { cmd, vars };
  return Effect.runPromise(
    resolveToolingTaskShape(task, context, authoredInvocationSites(task, "binding.yml")),
  );
};
const stringEnv = (
  record: Readonly<Record<string, EnvironmentValue>> | undefined,
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(record ?? {})) {
    if (typeof value !== "string") throw new Error(`unexpected binding descriptor ${name}`);
    env[name] = value;
  }
  return env;
};
const runBoth = async (
  command: string,
  env: Record<string, string>,
): Promise<readonly [ShellResult, ShellResult]> => {
  const fullEnv = { ...process.env, ...env };
  const bun = await $`${{ raw: command }}`.env(fullEnv).quiet().nothrow();
  const posix = spawn(["sh", "-c", command], { env: fullEnv, stdout: "pipe", stderr: "pipe" });
  const output = await new Response(posix.stdout).text();
  const exitCode = await posix.exited;
  return [
    { exitCode: bun.exitCode, stdout: bun.stdout.toString() },
    { exitCode, stdout: output },
  ] as const;
};
const argv = async (command: string, env: Record<string, string>) => {
  const [bun, posix] = await runBoth(command, env);
  expect(posix.exitCode).toBe(0);
  expect(bun.exitCode).toBe(0);
  return [JSON.parse(bun.stdout), JSON.parse(posix.stdout)];
};

test("renders numeric invocation argv and environment as decimal text", async () => {
  const task = {
    cmd: [
      "echo",
      "{{ number(flags.small) }}",
      "{{ number(flags.big) }}",
      "{{ number(flags.zero) }}",
      "{{ number(flags.half) }}",
    ],
    env: {
      SMALL: "{{ number(flags.small) }}",
      BIG: "{{ number(flags.big) }}",
      ZERO: "{{ number(flags.zero) }}",
      HALF: "{{ number(flags.half) }}",
    },
  };
  const { task: resolved } = await Effect.runPromise(
    resolveToolingTaskShape(
      task,
      { flags: { small: "0.0000001", big: "1000000000000000000000", zero: "-0", half: "1.5" } },
      authoredInvocationSites(task, "binding.yml"),
    ),
  );
  expect(resolved.cmd).toEqual(["echo", "0.0000001", "1000000000000000000000", "0", "1.5"]);
  expect(resolved.env).toEqual({ SMALL: "0.0000001", BIG: "1000000000000000000000", ZERO: "0", HALF: "1.5" });
});

test.each([
  ["{{ true ? args.word : flags.name }}", { _tag: "ToolingInputError", field: "args.word" }],
  ["{{ eq(event.notSet, flags.name) }}", { _tag: "ConfigExpressionError", missingValue: "event.notSet" }],
  [
    "{{ eq(default(flags[vars.key], 'fallback'), event.notSet) }}",
    { _tag: "ConfigExpressionError", missingValue: "event.notSet" },
  ],
])("classifies the missing read in %s, not an unrelated omitted input", async (source, expected) => {
  await expect(resolve(`echo ${source}`, { vars: { key: "hidden-input" } })).rejects.toMatchObject(expected);
});

test.each([
  ["args.files[0]", "args.files", {}],
  ['args["files"][0]', "args.files", { args: {} }],
  ["flags.opts.name", "flags.opts", { flags: {} }],
  ["flags[vars.key]", "flags", { flags: {} }],
])("reports an omitted invocation input in %s", async (source, field, inputs) => {
  const key = "private-input-canary";
  await expect(resolve(`echo {{ ${source} }}`, { ...inputs, vars: { key } })).rejects.toMatchObject({
    _tag: "ToolingInputError",
    field,
    message: expect.not.stringContaining(key),
    remediation: expect.stringContaining("Pass the input"),
  });
});

test("does not report a supplied input as omitted when a deeper index is unavailable", async () => {
  await expect(resolve("echo {{ args.files[3] }}", { args: { files: "a" } })).rejects.toMatchObject({
    _tag: "ConfigExpressionError",
  });
});

test.each(["{{ flags.value }}", '"{{ flags.value }}"', "'{{ flags.value }}'"])(
  "binds input as exactly one argv in %s",
  async (site) => {
    const value = "safe; echo INJECTED $(id) `id` a'b\"c\\d\n# & | Unicode Ω";
    const { task, bindings } = await resolve(`${program} ${site}`, { flags: { value } });
    expect(typeof task.cmd).toBe("string");
    if (typeof task.cmd === "string")
      expect(await argv(task.cmd, stringEnv(bindings.commands.get("cmd")))).toEqual([[value], [value]]);
  },
);

test("binds a numeric shell interpolation as decimal text", async () => {
  const { task, bindings } = await resolve(`${program} {{ number(flags.value) }}`, {
    flags: { value: "1e-7" },
  });
  if (typeof task.cmd !== "string") throw new Error("expected command text");
  expect(await argv(task.cmd, stringEnv(bindings.commands.get("cmd")))).toEqual([
    ["0.0000001"],
    ["0.0000001"],
  ]);
});

test("caller overrides and transitive literal vars retain data provenance", async () => {
  const value = "safe; echo INJECTED";
  const { task, bindings } = await resolve(
    `${program} {{ vars.C }}`,
    { vars: { A: value } },
    {
      A: "authored",
      B: "{{ default(vars.A, 'fallback') }}",
      C: "{{ vars.B }}",
    },
  );
  if (typeof task.cmd !== "string") throw new Error("expected command text");
  expect(await argv(task.cmd, stringEnv(bindings.commands.get("cmd")))).toEqual([[value], [value]]);
});

test("refuses an authored dollar macro before data inside double quotes", async () => {
  const task = { cmd: `${program} "{{ vars.PREFIX }}{{ flags.value }}"`, vars: { PREFIX: "pre$" } };
  const result = await Effect.runPromise(
    Effect.result(
      resolveToolingTaskShape(
        task,
        { flags: { value: "(echo INJECTED)" } },
        authoredInvocationSites(task, "binding.yml"),
      ),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingCompileError" } });
});

test.each([
  { site: "'{{ vars.PREFIX }}{{ flags.value }}'", prefix: "pre$" },
  { site: '"{{ vars.PREFIX }}{{ flags.value }}"', prefix: "pre\\$" },
])(
  "preserves a literal dollar before bound data when shell quoting makes it inert: $site",
  async ({ site, prefix }) => {
    const { task, bindings } = await resolve(
      `${program} ${site}`,
      { flags: { value: "(echo INJECTED)" } },
      { PREFIX: prefix },
    );
    if (typeof task.cmd !== "string") throw new Error("expected command text");
    expect(await argv(task.cmd, stringEnv(bindings.commands.get("cmd")))).toEqual([
      ["pre$(echo INJECTED)"],
      ["pre$(echo INJECTED)"],
    ]);
  },
);

test.each([
  { site: "{{ flags.value }}", expected: [] },
  { site: '"{{ flags.value }}"', expected: [""] },
  { site: "pre{{ flags.value }}post", expected: ["prepost"] },
])("empty input preserves word rules: $site", async ({ site, expected }) => {
  const { task, bindings } = await resolve(`${program} ${site}`, { flags: { value: "" } });
  if (typeof task.cmd !== "string") throw new Error("expected command text");
  expect(await argv(task.cmd, stringEnv(bindings.commands.get("cmd")))).toEqual([expected, expected]);
});

test.each([
  "$'{{ flags.value }}'",
  '$"{{ flags.value }}"',
  "echo {{ vars.DOLLAR }}{{ flags.value }}",
  'echo "{{ raw }}"',
  "{{ raw }}",
  "echo pre{{ raw }}",
  "echo > {{ raw }}",
  "echo `{{ flags.value }}`",
  "cat <<EOF\n{{ flags.value }}\nEOF",
  "echo $((1 + {{ flags.value }}))",
  "echo $[1 + {{ flags.value }}]",
  "((1 + {{ flags.value }}))",
  "[[ {{ flags.value }} == x ]]",
])("refuses unsafe placement %s", async (cmd) => {
  const task = { cmd, vars: { DOLLAR: "$" } };
  const result = await Effect.runPromise(
    Effect.result(
      resolveToolingTaskShape(
        task,
        { flags: { value: "x" }, raw: ["x"] },
        authoredInvocationSites(task, "binding.yml"),
      ),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingCompileError" } });
});

test("raw tail preserves element count including empty values", async () => {
  const raw = ["", "a b", "safe; echo INJECTED", "'\"$()`\\\n"];
  const { task, bindings } = await resolve(`${program} {{ raw }}`, { raw });
  if (typeof task.cmd !== "string") throw new Error("expected command text");
  expect(await argv(task.cmd, stringEnv(bindings.commands.get("cmd")))).toEqual([raw, raw]);
});

test("template comments do not change raw word boundaries", async () => {
  const raw = ["a b", ""];
  const { task, bindings } = await resolve(`${program} {{ raw }}{{# hidden #}}`, { raw });
  if (typeof task.cmd !== "string") throw new Error("expected command text");
  expect(await argv(task.cmd, stringEnv(bindings.commands.get("cmd")))).toEqual([raw, raw]);
});

test("right trimming cannot attach authored suffix text to raw arguments", async () => {
  const task = { cmd: "echo {{ raw -}} tail" };
  const result = await Effect.runPromise(
    Effect.result(
      resolveToolingTaskShape(task, { raw: ["value"] }, authoredInvocationSites(task, "binding.yml")),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingCompileError" } });
});

test.each([{ raw: [] }, { raw: ["", "a b", "safe; echo INJECTED"] }])(
  "argv-form raw splices exactly its elements: %j",
  async ({ raw }) => {
    const task = {
      cmd: [process.execPath, "-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", "{{ raw }}"],
    };
    const resolved = await Effect.runPromise(
      resolveToolingTaskShape(task, { raw }, authoredInvocationSites(task, "binding.yml")),
    ).then((resolved) => resolved.task);
    if (!Array.isArray(resolved.cmd)) throw new Error("expected argv");
    const child = spawn(resolved.cmd, { stdout: "pipe", stderr: "pipe" });
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual(raw);
    expect(await child.exited).toBe(0);
  },
);

test("an empty raw executable is refused before dynamic evaluation", async () => {
  const task = { cmd: ["{{ raw }}"], vars: { V: { sh: "must-not-run" } } };
  const result = await Effect.runPromise(
    Effect.result(
      resolveToolingTaskShape(task, { raw: [] }, authoredInvocationSites(task, "binding.yml"), {
        name: "probe",
        evaluate: () => Effect.die("preflight must prevent execution"),
      }),
    ),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ToolingCompileError", message: expect.stringContaining("nonempty executable") },
  });
});

test.each([
  { site: "command position", cmd: "{{ flags.value }}; printf done" },
  { site: "redirection operand", cmd: "echo ok > {{ flags.value }}; printf done" },
])("empty values stay words in $site", async ({ cmd }) => {
  const { task, bindings } = await resolve(cmd, { flags: { value: "" } });
  if (typeof task.cmd !== "string") throw new Error("expected command text");
  const [bun, posix] = await runBoth(task.cmd, stringEnv(bindings.commands.get("cmd")));
  expect(bun.exitCode).toBe(0);
  expect(posix.exitCode).toBe(0);
  expect(bun.stdout).toBe("done");
  expect(posix.stdout).toBe("done");
});

test("boolean interpolations use lowercase and task identity is data", async () => {
  const { task, bindings } = await resolve(`${program} {{ flags.enabled }} {{ task.name }}`, {
    flags: { enabled: false },
    task: { name: "safe; echo INJECTED", subnamespace: "", commandNamespace: "app", canonicalId: "app:test" },
  });
  if (typeof task.cmd !== "string") throw new Error("expected command text");
  expect(await argv(task.cmd, stringEnv(bindings.commands.get("cmd")))).toEqual([
    ["false", "safe; echo INJECTED"],
    ["false", "safe; echo INJECTED"],
  ]);
});

test("event command leaves bind event payload as data", async () => {
  const command = `${program} {{ event.value }}`;
  const value = "safe; echo INJECTED";
  const resolved = await Effect.runPromise(
    resolveLeaf(
      {
        kind: "cmd",
        command,
        authoredIndex: 0,
        silent: false,
        ignoreError: false,
        invocationSites: authoredInvocationSites({ command }, "events.yml"),
      },
      { event: { value } },
    ),
  );
  if (resolved.leaf.kind !== "cmd") throw new Error("expected command leaf");
  expect(await argv(resolved.leaf.command, stringEnv(resolved.leaf.env))).toEqual([[value], [value]]);
});

test("event cmd leaf chooses its dialect from the resolved service template", async () => {
  const command = "printf '%s' x;#c {{ event.v }}";
  const leaf = {
    kind: "cmd" as const,
    command,
    service: "{{ event.target }}",
    authoredIndex: 0,
    silent: false,
    ignoreError: false,
    invocationSites: authoredInvocationSites({ command, service: "{{ event.target }}" }, "events.yml"),
  };
  const resolved = await Effect.runPromise(resolveLeaf(leaf, { event: { target: ":host", v: "safe" } }));
  if (resolved.leaf.kind !== "cmd") throw new Error("expected command leaf");
  expect(resolved.leaf.service).toBe(":host");
  expect(stringEnv(resolved.leaf.env)).toEqual({ LANDO_BOUND_VALUE_0: "safe" });
  expect(resolved.leaf.command).toContain("LANDO_BOUND_VALUE_0");
  const refused = await Effect.runPromise(
    Effect.result(resolveLeaf(leaf, { event: { target: "web", v: "safe" } })),
  );
  expect(refused).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingCompileError" } });
});

test("tooling task and cmds step choose their dialect from resolved service templates", async () => {
  const taskCmd = "printf '%s' x;#c {{ flags.v }}";
  const baseFlags = { target: { default: ":host" }, v: { default: "safe" } };
  const task = { service: "{{ flags.target }}", flags: baseFlags, cmd: taskCmd };
  const taskResolved = await Effect.runPromise(
    resolveToolingTaskShape(
      task,
      { flags: { target: ":host", v: "safe" } },
      authoredInvocationSites(task, "binding.yml"),
    ),
  );
  expect(taskResolved.task.service).toBe(":host");
  expect(taskResolved.bindings.commands.get("cmd")).toEqual({ LANDO_BOUND_VALUE_0: "safe" });
  expect(taskResolved.task.cmd).toContain("LANDO_BOUND_VALUE_0");
  const taskRefused = await Effect.runPromise(
    Effect.result(
      resolveToolingTaskShape(
        task,
        { flags: { target: "web", v: "safe" } },
        authoredInvocationSites(task, "binding.yml"),
      ),
    ),
  );
  expect(taskRefused).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ToolingCompileError" },
  });

  const stepTask = {
    service: "web",
    flags: baseFlags,
    cmds: [{ service: "{{ flags.target }}", cmd: taskCmd }],
  };
  const stepResolved = await Effect.runPromise(
    resolveToolingTaskShape(
      stepTask,
      { flags: { target: ":host", v: "safe" } },
      authoredInvocationSites(stepTask, "binding.yml"),
    ),
  );
  const step = stepResolved.task.cmds?.[0];
  if (typeof step !== "object" || step === null) throw new Error("expected command step");
  expect(step.service).toBe(":host");
  expect(stepResolved.bindings.commands.get("cmds.0")).toEqual({ LANDO_BOUND_VALUE_0: "safe" });
  expect(step.cmd).toContain("LANDO_BOUND_VALUE_0");
  const stepRefused = await Effect.runPromise(
    Effect.result(
      resolveToolingTaskShape(
        stepTask,
        { flags: { target: "web", v: "safe" } },
        authoredInvocationSites(stepTask, "binding.yml"),
      ),
    ),
  );
  expect(stepRefused).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ToolingCompileError" },
  });
});

test("hostile NUL-free values preserve argv under both shells (seed 2209)", async () => {
  const alphabet = ["'", '"', "$()", "`", "\n", ";", "&", "|", "#", "\\", " ", "Ω", "🦀", "abc"];
  let seed = 2209;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let sample = 0; sample < 40; sample += 1) {
    const value = Array.from({ length: 1 + (next() % 20) }, () => alphabet[next() % alphabet.length]).join(
      "",
    );
    for (const site of ["{{ flags.value }}", '"{{ flags.value }}"', "'{{ flags.value }}'"]) {
      const { task, bindings } = await resolve(`${program} ${site}`, { flags: { value } });
      if (typeof task.cmd !== "string") throw new Error("expected command text");
      expect(await argv(task.cmd, stringEnv(bindings.commands.get("cmd")))).toEqual([[value], [value]]);
    }
  }
}, 20000);
