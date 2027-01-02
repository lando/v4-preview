import { describe, expect, test } from "bun:test";
import { ExecutionPolicyError, ToolingStepConditionError } from "@lando/sdk/errors";
import type { EventStep } from "@lando/sdk/schema";
import { Cause, Deferred, Effect, Exit, Fiber, Option } from "effect";

import { compileAuthoredEventStepProgram as compileEventStepProgram } from "../../src/tooling/authored-step-compiler.ts";
import type { ResolvedToolingStepLeaf, ToolingStepRunners } from "../../src/tooling/step-runner.ts";
import { runToolingStepProgram } from "../../src/tooling/step-runner.ts";

class LeafFailure {
  readonly _tag = "LeafFailure";
  constructor(readonly command: string) {}
}

interface Harness {
  readonly seen: Array<{
    readonly kind: string;
    readonly command: string;
    readonly item: unknown | undefined;
    readonly key: string | number | undefined;
    readonly env: Readonly<Record<string, unknown>> | undefined;
  }>;
  readonly presented: string[];
  readonly runners: ToolingStepRunners<LeafFailure, string>;
}

const dataCommand = (entry: Harness["seen"][number] | undefined, ...values: string[]) => {
  expect(entry).toBeDefined();
  const env = entry?.env ?? {};
  for (const value of values) {
    const binding = Object.entries(env).find(([, candidate]) => candidate === value);
    expect(binding).toBeDefined();
    expect(entry?.command).toContain(binding?.[0] ?? "<missing>");
  }
};

const commandOf = (leaf: ResolvedToolingStepLeaf): string => {
  switch (leaf.kind) {
    case "cmd":
      return leaf.command;
    case "task":
      return leaf.task;
    case "command":
      return leaf.command;
  }
};

const harness = (failures: ReadonlySet<string> = new Set()): Harness => {
  const seen: Harness["seen"] = [];
  const presented: string[] = [];
  const run = Effect.fnUntraced(function* (
    leaf: ResolvedToolingStepLeaf,
    context: Parameters<ToolingStepRunners<LeafFailure, string>["runCmd"]>[1],
  ) {
    const command = commandOf(leaf);
    seen.push({
      kind: leaf.kind,
      command,
      item: context.item,
      key: context.key,
      env: leaf.kind === "cmd" ? leaf.env : undefined,
    });
    if (failures.has(command)) return yield* Effect.fail(new LeafFailure(command));
    return command;
  });
  return {
    seen,
    presented,
    runners: {
      runCmd: run,
      runTask: run,
      runCommand: run,
      present: ({ result }) => Effect.sync(() => presented.push(result)),
    },
  };
};

const run = async (
  steps: ReadonlyArray<EventStep>,
  tools: Harness,
  vars: Readonly<Record<string, unknown>> = {},
) => {
  const program = await Effect.runPromise(compileEventStepProgram(steps));
  return Effect.runPromiseExit(
    runToolingStepProgram(program, { event: { name: "pre-start" }, vars }, tools.runners),
  );
};

describe("runToolingStepProgram conditions and leaves", () => {
  test("evaluates true and false conditions and reports non-boolean expressions", async () => {
    // Given
    const tools = harness();

    // When
    const exit = await run(
      [
        { cmd: "literal", if: true },
        { cmd: "skipped", if: false },
        { cmd: "expression", if: "{{ vars.enabled }}" },
        { cmd: "invalid", if: "{{ vars.label }}" },
      ],
      tools,
      { enabled: true, label: "yes" },
    );

    // Then
    expect(tools.seen.map(({ command }) => command)).toEqual(["literal", "expression"]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(ToolingStepConditionError);
    }
  });

  test("maps failed condition expression evaluation to ToolingStepConditionError", async () => {
    // Given
    const tools = harness();

    // When
    const exit = await run(
      [{ cmd: "unreachable", if: '{{ vars.missing | required("condition required") }}' }],
      tools,
    );

    // Then
    expect(tools.seen).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(ToolingStepConditionError);
    }
  });

  test("resolves event item and key scopes and routes every leaf through its injected runner", async () => {
    // Given
    const tools = harness();

    // When
    const exit = await run(
      [
        { cmd: "event={{ event.name }}" },
        { for: { var: "records" }, cmd: "cmd={{ key }}:{{ item }}" },
        { task: "task-{{ vars.suffix }}" },
        { lando: "info-{{ vars.suffix }}" },
      ],
      tools,
      { records: { z: "last", a: "first" }, suffix: "x" },
    );

    // Then
    expect(exit._tag).toBe("Success");
    expect(tools.seen).toHaveLength(5);
    expect(tools.seen[0]).toMatchObject({ kind: "cmd", item: undefined, key: undefined });
    dataCommand(tools.seen[0], "pre-start");
    expect(tools.seen[1]).toMatchObject({ kind: "cmd", item: "first", key: "a" });
    dataCommand(tools.seen[1], "a", "first");
    expect(tools.seen[2]).toMatchObject({ kind: "cmd", item: "last", key: "z" });
    dataCommand(tools.seen[2], "z", "last");
    expect(tools.seen[3]).toMatchObject({
      kind: "task",
      command: "task-x",
      item: undefined,
      key: undefined,
      env: undefined,
    });
    expect(tools.seen[4]).toMatchObject({
      kind: "command",
      command: "info-x",
      item: undefined,
      key: undefined,
      env: undefined,
    });
  });

  test("preserves bare shell variables while resolving expressions and braced parameters", async () => {
    // Given
    const tools = harness();

    // When
    const exit = await run(
      [{ cmd: "echo $CONTAINER_VAR {{ vars.suffix }} ${HOST_VALUE:-fallback} $${ESCAPED}" }],
      tools,
      { suffix: "done" },
    );

    // Then
    expect(exit._tag).toBe("Success");
    expect(tools.seen).toHaveLength(1);
    const [entry] = tools.seen;
    dataCommand(entry, "done");
    expect(entry?.command).toContain("$CONTAINER_VAR");
    expect(entry?.command).toContain("${ESCAPED}");
    expect(entry?.command).not.toContain("'done'");
  });

  test("overlays evaluated task vars at highest precedence while preserving event and loop scope", async () => {
    // Given
    const observed: Array<Readonly<Record<string, unknown>>> = [];
    const tools = harness();
    const runners: ToolingStepRunners<LeafFailure, string> = {
      ...tools.runners,
      runTask: (leaf, context) =>
        Effect.sync(() => {
          observed.push({
            vars: leaf.vars,
            contextVars: context.vars,
            event: context.event,
            item: context.item,
            key: context.key,
          });
          return leaf.task;
        }),
    };
    const program = await Effect.runPromise(
      compileEventStepProgram([
        { for: ["loop"], task: "task", vars: { inherited: "override", copy: "{{ vars.base }}" } },
      ]),
    );

    // When
    const exit = await Effect.runPromiseExit(
      runToolingStepProgram(
        program,
        { event: { name: "pre-start" }, vars: { inherited: "caller", base: 42 } },
        runners,
      ),
    );

    // Then
    expect(exit._tag).toBe("Success");
    expect(observed).toEqual([
      {
        vars: { inherited: "override", base: 42, copy: 42 },
        contextVars: { inherited: "override", base: 42, copy: 42 },
        event: { name: "pre-start" },
        item: "loop",
        key: 0,
      },
    ]);
  });

  test("resolves canonical command arguments as a scalar named record", async () => {
    // Given
    const observed: Array<Readonly<Record<string, unknown>>> = [];
    const tools = harness();
    const runners: ToolingStepRunners<LeafFailure, string> = {
      ...tools.runners,
      runCommand: (leaf) =>
        Effect.sync(() => {
          observed.push(leaf.args);
          return leaf.command;
        }),
    };
    const program = await Effect.runPromise(
      compileEventStepProgram([
        {
          lando: "info",
          args: { target: "{{ vars.target }}", retries: 2, enabled: true },
        },
      ]),
    );

    // When
    const exit = await Effect.runPromiseExit(
      runToolingStepProgram(program, { vars: { target: "appserver" } }, runners),
    );

    // Then
    expect(exit._tag).toBe("Success");
    expect(observed).toEqual([{ target: "appserver", retries: 2, enabled: true }]);
  });

  test("resolves repeatable command inputs element-wise while preserving array shape", async () => {
    // Given
    const observed: Array<{
      readonly flags: Readonly<Record<string, unknown>>;
      readonly args: Readonly<Record<string, unknown>>;
    }> = [];
    const tools = harness();
    const runners: ToolingStepRunners<LeafFailure, string> = {
      ...tools.runners,
      runCommand: (leaf) =>
        Effect.sync(() => {
          observed.push({ flags: leaf.flags, args: leaf.args });
          return leaf.command;
        }),
    };
    const program = await Effect.runPromise(
      compileEventStepProgram([
        {
          lando: "info",
          flags: {
            tag: ["alpha", "{{ vars.tag }}"],
            retries: [1, 2],
            enabled: [true, false],
          },
          args: {
            services: ["{{ vars.service }}", "database"],
            attempts: [3, 4],
            selected: [false, true],
          },
        },
      ]),
    );

    // When
    const exit = await Effect.runPromiseExit(
      runToolingStepProgram(program, { vars: { tag: "beta", service: "appserver" } }, runners),
    );

    // Then
    expect(exit._tag).toBe("Success");
    expect(observed).toEqual([
      {
        flags: { tag: ["alpha", "beta"], retries: [1, 2], enabled: [true, false] },
        args: { services: ["appserver", "database"], attempts: [3, 4], selected: [false, true] },
      },
    ]);
  });

  test("expands lists and matrices deterministically and treats an empty axis as zero iterations", async () => {
    // Given
    const tools = harness();

    // When
    const exit = await run(
      [
        { for: ["b", "a"], cmd: "list={{ key }}:{{ item }}" },
        {
          for: { matrix: { os: ["linux", "mac"], arch: ["x64", "arm64"] } },
          cmd: "matrix={{ item.os }}-{{ item.arch }}",
        },
        { for: { matrix: { os: ["linux"], arch: [] } }, cmd: "never" },
      ],
      tools,
    );

    // Then
    expect(exit._tag).toBe("Success");
    expect(tools.seen).toHaveLength(6);
    const expected = [
      ["0", "b"],
      ["1", "a"],
      ["linux", "x64"],
      ["linux", "arm64"],
      ["mac", "x64"],
      ["mac", "arm64"],
    ] as const;
    for (const [index, values] of expected.entries()) dataCommand(tools.seen[index], ...values);
  });

  test("ignoreError continues and silent skips presentation without skipping execution", async () => {
    // Given
    const tools = harness(new Set(["ignored"]));

    // When
    const exit = await run(
      [{ lando: "ignored", ignoreError: true }, { cmd: "quiet", silent: true }, { cmd: "shown" }],
      tools,
    );

    // Then
    expect(exit._tag).toBe("Success");
    expect(tools.seen.map(({ command }) => command)).toEqual(["ignored", "quiet", "shown"]);
    expect(tools.presented).toEqual(["shown"]);
  });
});

describe("runToolingStepProgram deferred finalization", () => {
  test.each(["body", "second"])(
    "refusal in %s stops authored defers and preserves earlier failures",
    async (at) => {
      const denied = new ExecutionPolicyError({ message: "Denied.", remediation: "Check policy." });
      const program = await Effect.runPromise(
        compileEventStepProgram([
          { defer: "first" },
          { defer: "second" },
          { cmd: "body", ignoreError: at === "body" },
        ]),
      );
      const calls: string[] = [];
      const runners: ToolingStepRunners<LeafFailure | ExecutionPolicyError, string> = {
        ...harness().runners,
        runCmd: (leaf) =>
          Effect.suspend(() => {
            calls.push(leaf.command);
            return Effect.fail(leaf.command === at ? denied : new LeafFailure(leaf.command));
          }),
      };
      const exit = await Effect.runPromiseExit(
        runToolingStepProgram(program, { event: { name: "pre-start" } }, runners),
      );
      if (!Exit.isFailure(exit)) throw new Error("Expected refusal");
      const failures = exit.cause.reasons.flatMap((reason) =>
        Cause.isFailReason(reason) ? [reason.error] : [],
      );
      expect(failures.at(-1)).toBe(denied);
      if (at === "second") expect(failures[0]).toBeInstanceOf(LeafFailure);
      expect(calls).toEqual(at === "body" ? ["body"] : ["body", "second"]);
    },
  );

  test("runs registered finalizers LIFO after success", async () => {
    // Given
    const tools = harness();

    // When
    const exit = await run(
      [{ defer: "skipped", if: false }, { defer: "first" }, { defer: "second", if: true }, "body"],
      tools,
    );

    // Then
    expect(exit._tag).toBe("Success");
    expect(tools.seen.map(({ command }) => command)).toEqual(["body", "second", "first"]);
  });

  test("attempts all finalizers and keeps the main typed failure primary", async () => {
    // Given
    const tools = harness(new Set(["body", "second", "first"]));

    // When
    const exit = await run([{ defer: "first" }, { defer: "second" }, "body"], tools);

    // Then
    expect(tools.seen.map(({ command }) => command)).toEqual(["body", "second", "first"]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(LeafFailure);
      if (error instanceof LeafFailure) expect(error.command).toBe("body");
    }
  });

  test("uses the first LIFO deferred failure as primary when the body succeeds", async () => {
    // Given
    const tools = harness(new Set(["second", "first"]));

    // When
    const exit = await run([{ defer: "first" }, { defer: "second" }, "body"], tools);

    // Then
    expect(tools.seen.map(({ command }) => command)).toEqual(["body", "second", "first"]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(LeafFailure);
      if (error instanceof LeafFailure) expect(error.command).toBe("second");
    }
  });

  test("preserves a main defect while attempting all finalizers", async () => {
    // Given
    const tools = harness();
    const runners: ToolingStepRunners<LeafFailure, string> = {
      ...tools.runners,
      runCmd: (leaf, context) =>
        leaf.command === "defect" ? Effect.die("boom") : tools.runners.runCmd(leaf, context),
    };
    const program = await Effect.runPromise(compileEventStepProgram([{ defer: "cleanup" }, "defect"]));

    // When
    const exit = await Effect.runPromiseExit(runToolingStepProgram(program, {}, runners));

    // Then
    expect(tools.seen.map(({ command }) => command)).toEqual(["cleanup"]);
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
  });

  test("preserves interruption and runs finalizers without sleeps", async () => {
    // Given
    const entered = await Effect.runPromise(Deferred.make<void>());
    const tools = harness();
    const runners: ToolingStepRunners<LeafFailure, string> = {
      ...tools.runners,
      runCmd: (leaf, context) =>
        leaf.command === "wait"
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
          : tools.runners.runCmd(leaf, context),
    };
    const program = await Effect.runPromise(compileEventStepProgram([{ defer: "cleanup" }, "wait"]));
    const fiber = Effect.runFork(runToolingStepProgram(program, {}, runners));
    await Effect.runPromise(Deferred.await(entered));

    // When
    const exit = await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));

    // Then
    expect(tools.seen.map(({ command }) => command)).toEqual(["cleanup"]);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  });
});
