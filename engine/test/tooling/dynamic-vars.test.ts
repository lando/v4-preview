import { expect, test } from "bun:test";
import { authoredInvocationSites } from "@lando/landofile/compiled-sites";
import type { EnvironmentValue } from "@lando/sdk/schema";
import { PortablePath, type ToolingTaskShape } from "@lando/sdk/schema";
import { $, spawn } from "bun";
import { Cause, Effect, Exit } from "effect";
import { resolveToolingTaskShape } from "../../src/tooling/step-runner.ts";

const resolve = (task: ToolingTaskShape, value: string, vars: Record<string, unknown> = {}) =>
  Effect.runPromise(
    resolveToolingTaskShape(task, { vars }, authoredInvocationSites(task, "test"), {
      name: "t",
      evaluate: () => Effect.succeed(value),
    }),
  );
const stringEnv = (record: Readonly<Record<string, EnvironmentValue>> | undefined) => {
  const env: Record<string, string> = {};
  for (const [name, binding] of Object.entries(record ?? {})) {
    if (typeof binding !== "string") throw new Error(`unexpected binding descriptor ${name}`);
    env[name] = binding;
  }
  return env;
};
const runBoth = async (command: string, env: Record<string, string>) => {
  const fullEnv = { ...process.env, ...env };
  const bun = await $`${{ raw: command }}`.env(fullEnv).quiet();
  const posix = spawn(["sh", "-c", command], { env: fullEnv, stdout: "pipe", stderr: "pipe" });
  const output = await new Response(posix.stdout).text();
  expect(await posix.exited).toBe(0);
  return [bun.text(), output];
};

test("dynamic vars are evaluated once in declaration order and bound as data", async () => {
  const task = {
    cmd: "printf '<%s>' {{ vars.A }} {{ vars.A }} {{ vars.B }}",
    vars: { A: { sh: "one" }, B: { sh: "two" } },
  };
  const seen: string[] = [];
  const resolved = await Effect.runPromise(
    resolveToolingTaskShape(task, {}, authoredInvocationSites(task, "test"), {
      name: "t",
      evaluate: ({ command }) =>
        Effect.sync(() => {
          seen.push(command);
          return command;
        }),
    }),
  );
  expect(seen).toEqual(["one", "two"]);
  expect(resolved.task.cmd).not.toContain("one");
  const env = stringEnv(resolved.bindings.commands.get("cmd"));
  expect(env).toEqual({
    LANDO_BOUND_VALUE_0: "one",
    LANDO_BOUND_VALUE_1: "one",
    LANDO_BOUND_VALUE_2: "two",
  });
  if (typeof resolved.task.cmd !== "string") throw new Error("expected command text");
  expect(await runBoth(resolved.task.cmd, env)).toEqual(["<one><one><two>", "<one><one><two>"]);
  expect(resolved.task.vars).toEqual({ A: "one", B: "two" });
});

test.each(["", false, 0])("caller var %j suppresses shell evaluation", async (value) => {
  const task = { cmd: "printf '%s' {{ vars.V }}", vars: { V: { sh: "never" } } };
  const resolved = await Effect.runPromise(
    resolveToolingTaskShape(task, { vars: { V: value } }, authoredInvocationSites(task, "test"), {
      name: "t",
      evaluate: () => Effect.die("caller override must suppress execution"),
    }),
  );
  expect(resolved.task.vars?.V).toBe(value);
  if (typeof resolved.task.cmd !== "string") throw new Error("expected command text");
  const env = stringEnv(resolved.bindings.commands.get("cmd"));
  expect(await runBoth(resolved.task.cmd, env)).toEqual([String(value), String(value)]);
});

test.each([
  { vars: { A: "{{ vars.B }}", B: { sh: "never" } } },
  { service: "{{ vars.B }}", vars: { B: { sh: "never" } } },
  { user: "{{ vars['B'] }}", vars: { B: { sh: "never" } } },
  { dir: PortablePath.make("{{ vars[vars.selector] }}"), vars: { B: { sh: "never" }, selector: "B" } },
  { vars: { A: { sh: "echo {{ vars }}" }, B: { sh: "never" } } },
])("rejects dependent definitions before evaluation: %j", async (fields) => {
  const task = { cmd: "echo", ...fields };
  const result = await Effect.runPromise(
    Effect.result(
      resolveToolingTaskShape(task, {}, authoredInvocationSites(task, "test"), {
        name: "t",
        evaluate: () => Effect.die("reference checking must precede execution"),
      }),
    ),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ToolingCompileError", tool: "t", message: expect.stringMatching(/^tooling\.t\./) },
  });
});

const commands = [
  "printf '%s' {{ vars.V }}",
  "printf '%s' \"{{ vars.V }}\"",
  "printf '%s' '{{ vars.V }}'",
  "printf '%s' \"$(printf '%s' {{ vars.V }})\"",
  "printf '%s' \"$(printf '%s' '{{ vars.V }}')\"",
  "printf '%s' \"$(printf '%s' \"{{ vars.V }}\")\"",
];
const values = [
  "",
  "plain",
  "a'b\"c\\d",
  "a$(echo PWNED)b; `id` $HOME",
  "line one\nline two",
  "{{ x }}",
  "a'\n$(id)\"\\",
];

for (const cmd of commands) {
  test.each(values)(`binds data in Bun Shell and POSIX sh: ${cmd} (%j)`, async (value) => {
    const task = { cmd, vars: { V: { sh: "compute" } } };
    const resolved = await resolve(task, value);
    if (typeof resolved.task.cmd !== "string") throw new Error("expected shell command");
    expect(await runBoth(resolved.task.cmd, stringEnv(resolved.bindings.commands.get("cmd")))).toEqual([
      value,
      value,
    ]);
  });
}

test.each([
  "echo `echo {{ vars.V }}`",
  "cat <<EOF\n{{ vars.V }}\nEOF",
  "cat <<E'O'F\nE'O'F\n{{ vars.V }}\nEOF",
  "cat <<E\\OF\nE\\OF\n{{ vars.V }}\nEOF",
  "echo $((1 + {{ vars.V }}))",
  "echo $${X:-{{ vars.V }}}",
  'echo $${X:-"}"{{ vars.V }}}',
  'echo $(("))" + {{ vars.V }}))',
  "echo $'{{ vars.V }}'",
  'echo "$(case x in x) echo {{ vars.V }};; esac)"',
])("refuses unsafe shell context %s", async (cmd) => {
  const task = { cmd, vars: { V: { sh: "compute" } } };
  const result = await Effect.runPromise(
    Effect.result(
      resolveToolingTaskShape(task, {}, authoredInvocationSites(task, "test"), {
        name: "t",
        evaluate: () => Effect.succeed("value"),
      }),
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingCompileError" } });
});

test("static vars remain macros and argv and env receive dynamic data unchanged", async () => {
  const task = {
    cmd: ["printf", "{{ vars.V }}", "{{ vars.STATIC }}"],
    env: { VALUE: "{{ vars.V }}" },
    vars: { V: { sh: "compute" }, STATIC: "$(echo macro)" },
  };
  const resolved = await resolve(task, "a'$(echo data)");
  expect(resolved.task.cmd).toEqual(["printf", "a'$(echo data)", "$(echo macro)"]);
  expect(resolved.task.env).toEqual({ VALUE: "a'$(echo data)" });
});

test("fails closed when no dynamic evaluator is supplied", async () => {
  const task = { cmd: "echo", vars: { V: { sh: "compute" } } };
  const result = await Effect.runPromise(
    Effect.result(resolveToolingTaskShape(task, {}, authoredInvocationSites(task, "test"))),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingCompileError" } });
});

test("dynamic evaluator interruption stays interruption", async () => {
  const task = { cmd: "echo", vars: { V: { sh: "compute" } } };
  const exit = await Effect.runPromiseExit(
    resolveToolingTaskShape(task, {}, authoredInvocationSites(task, "test"), {
      name: "t",
      evaluate: () => Effect.interrupt,
    }),
  );
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
});

test("resolves a step service from a dynamic var before binding its command", async () => {
  const task = {
    vars: { TARGET: { sh: "select-target" }, VALUE: { sh: "print-value" } },
    cmds: [{ service: "{{ vars.TARGET }}", cmd: "printf '[%s]' {{ vars.VALUE }}" }],
  };
  const seen: string[] = [];
  const resolved = await Effect.runPromise(
    resolveToolingTaskShape(task, {}, authoredInvocationSites(task, "test"), {
      name: "t",
      evaluate: ({ name }) =>
        Effect.sync(() => {
          seen.push(name);
          return name === "TARGET" ? "web" : "a b";
        }),
    }),
  );
  expect(seen).toEqual(["TARGET", "VALUE"]);
  const step = resolved.task.cmds?.[0];
  if (typeof step !== "object" || step === null) throw new Error("expected command step");
  expect(step.service).toBe("web");
  const env = stringEnv(resolved.bindings.commands.get("cmds.0"));
  expect(env).toEqual({ LANDO_BOUND_VALUE_0: "a b" });
  expect(step.cmd).not.toContain("a b");
  expect(await runBoth(step.cmd, env)).toEqual(["[a b]", "[a b]"]);
});

test("a dynamic service chooses the step dialect only after the dynamic vars run", async () => {
  const posixOnly = "printf '[%s][%s]' x\\ #c {{ vars.VALUE }}";
  const bunOnly = "printf '[%s]' x;#c {{ vars.VALUE }}";
  const resolveDynamic = async (target: string, command: string) => {
    const seen: string[] = [];
    const task = {
      vars: { TARGET: { sh: "select-target" }, VALUE: { sh: "print-value" } },
      cmds: [{ service: "{{ vars.TARGET }}", cmd: command }],
    };
    const result = await Effect.runPromise(
      Effect.result(
        resolveToolingTaskShape(task, {}, authoredInvocationSites(task, "test"), {
          name: "t",
          evaluate: ({ name }) =>
            Effect.sync(() => {
              seen.push(name);
              return name === "TARGET" ? target : "safe";
            }),
        }),
      ),
    );
    return { result, seen };
  };

  const hostRefused = await resolveDynamic(":host", posixOnly);
  expect(hostRefused.seen).toEqual(["TARGET", "VALUE"]);
  expect(hostRefused.result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ToolingCompileError",
      message: expect.stringContaining("cmds.0.cmd"),
      remediation: expect.stringContaining("cmds.0.cmd"),
    },
  });

  const hostBound = await resolveDynamic(":host", bunOnly);
  expect(hostBound.seen).toEqual(["TARGET", "VALUE"]);
  expect(hostBound.result).toMatchObject({ _tag: "Success" });
  if (hostBound.result._tag === "Success") {
    const step = hostBound.result.success.task.cmds?.[0];
    if (typeof step !== "object" || step === null) throw new Error("expected command step");
    expect(step.service).toBe(":host");
    expect(stringEnv(hostBound.result.success.bindings.commands.get("cmds.0"))).toEqual({
      LANDO_BOUND_VALUE_0: "safe",
    });
    expect(step.cmd).toContain("LANDO_BOUND_VALUE_0");
  }

  const containerRefused = await resolveDynamic("web", bunOnly);
  expect(containerRefused.seen).toEqual(["TARGET", "VALUE"]);
  expect(containerRefused.result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ToolingCompileError", message: expect.stringContaining("cmds.0.cmd") },
  });
});

test("a task service reading a dynamic var is still refused before evaluation", async () => {
  const task = {
    service: "{{ vars.TARGET }}",
    vars: { TARGET: { sh: "select-target" } },
    cmd: "echo",
  };
  const seen: string[] = [];
  const result = await Effect.runPromise(
    Effect.result(
      resolveToolingTaskShape(task, {}, authoredInvocationSites(task, "test"), {
        name: "t",
        evaluate: ({ name }) =>
          Effect.sync(() => {
            seen.push(name);
            return "web";
          }),
      }),
    ),
  );
  expect(seen).toEqual([]);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ToolingCompileError",
      message: expect.stringContaining("tooling.t.service"),
    },
  });
});
