import { describe, expect, test } from "bun:test";
import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import type { DestructivePolicy } from "@lando/sdk/schema";
import { CommandConfirmation, InteractionService, Renderer } from "@lando/sdk/services";
import { Cause, Context, Effect, Exit, Schema } from "effect";
import { builtInEntryForSpec } from "../../src/cli/built-in-command-registry.ts";
import { makeEventCommandExecutor } from "../../src/cli/event-command-executor.ts";
import { requireConfirmation } from "../../src/cli/require-confirmation.ts";
import { pluginOwnedCommandEffect } from "../../src/cli/run-plugin-owned-command.ts";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec.ts";
import { specFlagsOf } from "../../src/cli/spec/input-coercion.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";
import { makeTestInteractionService } from "../../src/testing/interaction.ts";

const write = () => Effect.void;
const renderer = Renderer.of({
  id: "test",
  capabilities: RENDERER_CAPABILITIES_NONE,
  message: { info: write, warn: write, error: write },
  output: { stdout: write, stderr: write, document: write },
});

type FixtureSpec = ExecutableCommandSpec<unknown, unknown, never>;

/** Command modules are loaded untyped; the host supplies the service at run time. */
const hostProvided = <A, E>(run: Effect.Effect<A, E, CommandConfirmation>) => run as Effect.Effect<A, E>;

/** A command that asks `questions` times and records what it got to delete. */
const fixture = (questions = 0, question = "Delete table users?") => {
  const deleted: unknown[] = [];
  const spec: FixtureSpec = {
    id: "fixture:wipe",
    summary: "Wipe the fixture.",
    namespace: "fixture",
    bootstrap: "minimal",
    flags: {
      yes: { type: "boolean", default: false },
      purge: { type: "boolean", default: false },
      token: { type: "string", sensitive: true },
    },
    resultSchema: Schema.Unknown,
    run: ({ flags }) =>
      hostProvided(
        Effect.gen(function* () {
          for (let index = 0; index < questions; index++) {
            const confirmation = yield* CommandConfirmation;
            yield* confirmation.require({ message: question, steps: ["drop users"] });
          }
          deleted.push(flags.yes);
        }),
      ),
  };
  return { spec, deleted };
};

/** The same command written so that merely calling `run` already deletes something. */
const eagerFixture = () => {
  const { spec, deleted } = fixture();
  const eager: FixtureSpec = {
    ...spec,
    run: (input) => {
      deleted.push("eager");
      return spec.run(input);
    },
  };
  return { spec, deleted, eager };
};

const runOnCli = async (
  spec: FixtureSpec,
  destructive: DestructivePolicy | undefined,
  options: {
    readonly argv?: ReadonlyArray<string>;
    readonly answer?: string;
    readonly env?: Record<string, string>;
    readonly rendererId?: string;
    readonly output?: Parameters<typeof pluginOwnedCommandEffect>[3];
  } = {},
) => {
  const interaction = makeTestInteractionService({ answers: { confirm: options.answer ?? "true" } });
  const exit = await Effect.runPromiseExit(
    CliInvocation.pipe(
      Effect.flatMap((invocation) =>
        pluginOwnedCommandEffect(
          { ...spec, ...(destructive === undefined ? {} : { destructive }) },
          options.argv ?? [],
          false,
          options.output,
        ).pipe(Effect.provideService(CliInvocation, { ...invocation, env: options.env ?? {} })),
      ),
      Effect.provideService(Renderer, { ...renderer, id: options.rendererId ?? renderer.id }),
      Effect.provideService(RedactionService, makeRedactionService()),
      Effect.provideService(
        InteractionService,
        InteractionService.of({ ...interaction.service, isInteractive: Effect.succeed(true) }),
      ),
    ),
  );
  return {
    error: Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined,
    questions: interaction.transcript().map(({ message }) => message),
  };
};

describe("a plugin command on the CLI", () => {
  test("always: asks once before it runs, and that answer covers the command's own questions", async () => {
    const { spec, deleted } = fixture(2);
    const { error, questions } = await runOnCli(spec, "always");
    expect(error).toBeUndefined();
    expect(questions).toEqual([expect.stringContaining("Wipe the fixture. Run fixture:wipe?")]);
    // The command still sees the flag as its caller sent it.
    expect(deleted).toEqual([false]);
  });

  test("always: a no stops the command before it starts", async () => {
    const { spec, deleted } = fixture();
    const { error } = await runOnCli(spec, "always", { answer: "false" });
    expect(error).toMatchObject({ reason: "declined", commandId: "fixture:wipe", flag: "yes" });
    expect(deleted).toEqual([]);
  });

  test("always: a refused command never evaluates its run, even one with a synchronous side effect", async () => {
    const { spec, deleted, eager } = eagerFixture();
    const { error } = await runOnCli(eager, "always", { env: { CI: "true" } });
    expect(error).toMatchObject({ reason: "non-interactive", commandId: spec.id });
    expect(deleted).toEqual([]);
    expect((await runOnCli(eager, "always", { argv: ["--yes"] })).error).toBeUndefined();
    expect(deleted).toEqual(["eager", true]);
  });

  test.each([
    { name: "an --yes run", policy: "when-needed", argv: ["--yes"] },
    { name: "a run approved up front", policy: "always", argv: [] },
    { name: "a run with a person present", policy: "when-needed", argv: [] },
  ] as const)(
    "a confirmation kept from $name approves nothing after the run ends",
    async ({ policy, argv }) => {
      let kept: CommandConfirmation["Service"] | undefined;
      const spec: FixtureSpec = {
        ...fixture().spec,
        run: () =>
          hostProvided(
            Effect.map(CommandConfirmation, (confirmation) => {
              kept = confirmation;
            }),
          ),
      };
      expect((await runOnCli(spec, policy, { argv })).error).toBeUndefined();
      if (kept === undefined) throw new Error("the command did not run");
      const late = await Effect.runPromise(
        kept.require({ message: "Delete table users?" }).pipe(
          Effect.provideService(ConfirmationPrompt, {
            canPresent: true,
            confirm: () => Effect.succeed("accepted" as const),
          }),
          Effect.flip,
        ),
      );
      expect(late).toMatchObject({
        _tag: "CommandConfirmationError",
        reason: "non-interactive",
        commandId: "fixture:wipe",
      });
    },
  );

  test("when-needed: a run that finds nothing to delete never asks", async () => {
    const { spec, deleted } = fixture(0);
    expect(await runOnCli(spec, "when-needed")).toEqual({ error: undefined, questions: [] });
    expect(deleted).toHaveLength(1);
  });

  test("when-needed: each question the command asks needs its own answer", async () => {
    const { spec } = fixture(2);
    const { questions } = await runOnCli(spec, "when-needed");
    expect(questions).toEqual(["Delete table users?", "Delete table users?"]);
  });

  test("--yes answers every question", async () => {
    const { spec, deleted } = fixture(2);
    for (const policy of ["always", "when-needed"] as const)
      expect(await runOnCli(spec, policy, { argv: ["--yes"] })).toEqual({ error: undefined, questions: [] });
    expect(deleted).toEqual([true, true]);
  });

  test.each([
    { name: "CI", options: { env: { CI: "true" } } },
    { name: "json results", options: { output: { resultFormat: "json" } } },
    { name: "the json renderer", options: { rendererId: "json", output: { rendererMode: "json" } } },
  ] as const)("fails without asking under $name, carrying the steps", async ({ options }) => {
    const { spec, deleted } = fixture(1);
    const { error, questions } = await runOnCli(spec, "when-needed", options);
    expect(error).toMatchObject({
      _tag: "CommandConfirmationError",
      reason: "non-interactive",
      steps: ["drop users"],
      remediation: expect.stringContaining("--yes"),
    });
    expect(questions).toEqual([]);
    expect(deleted).toEqual([]);
  });

  test("never asks through a stdin the command reads as data", async () => {
    const { spec, deleted } = fixture(1);
    const { error, questions } = await runOnCli(
      { ...spec, args: { file: { type: "string", stdio: "stdin" } } },
      "when-needed",
      { argv: ["-"], output: { stdinIsTTY: false } },
    );
    expect(error).toMatchObject({
      reason: "non-interactive",
      remediation: expect.stringContaining("Stdin carries the data"),
    });
    expect([questions, deleted]).toEqual([[], []]);
  });

  test("acknowledgeWith: only the named flag approves, never a prompt or --yes", async () => {
    const policy = { acknowledgeWith: "purge" };
    const refused = fixture(1);
    const { error, questions } = await runOnCli(refused.spec, policy, { argv: ["--yes"] });
    expect(error).toMatchObject({ flag: "purge", remediation: expect.stringContaining("--purge") });
    expect([questions, refused.deleted]).toEqual([[], []]);
    const approved = fixture(1);
    expect(await runOnCli(approved.spec, policy, { argv: ["--purge"] })).toEqual({
      error: undefined,
      questions: [],
    });
    expect(approved.deleted).toHaveLength(1);
  });

  test("a question cannot leak a secret, drive the terminal, or flood it", async () => {
    const { spec } = fixture(1, "Delete hunter2-secret?\u001b[2J\nAll of it.");
    const { questions } = await runOnCli(spec, "when-needed", { argv: ["--token", "hunter2-secret"] });
    expect(questions).toEqual(["Delete [redacted]?\\u001b[2J\nAll of it."]);
    const flooding = fixture(1, `Delete this?\n${"x".repeat(20_000)}`);
    const flooded = await runOnCli(flooding.spec, "when-needed", { argv: [] });
    expect(flooded.error).toMatchObject({
      reason: "non-interactive",
      message: expect.stringContaining("too long"),
    });
    expect([flooded.questions, flooding.deleted]).toEqual([[], []]);
  });

  test("a long list of steps says how many it leaves out", async () => {
    const { spec } = fixture();
    const steps = Array.from({ length: 60 }, (_, index) => `Drop table t${index}.`);
    const asking: FixtureSpec = {
      ...spec,
      run: () =>
        hostProvided(
          Effect.flatMap(CommandConfirmation, (confirmation) =>
            confirmation.require({ message: "Drop 60 tables?", steps }),
          ),
        ),
    };
    const { error } = await runOnCli(asking, "when-needed", { env: { CI: "true" } });
    expect(error).toMatchObject({ steps: [...steps.slice(0, 49), "and 11 more"] });
  });

  test("asking without a declared policy fails and names the manifest line to add", async () => {
    const { spec, deleted } = fixture(1);
    const { error } = await runOnCli(spec, undefined, { argv: ["--yes"] });
    expect(String(error)).toContain('"destructive": "when-needed"');
    expect(deleted).toEqual([]);
  });
});

describe("an event step", () => {
  const step = (flags: Record<string, unknown>, id = "fixture:wipe") => ({
    command: id,
    flags,
    args: {},
    argv: [],
    cwd: process.cwd(),
  });
  const alwaysEager = () => {
    const { eager, deleted } = eagerFixture();
    return { spec: eager, deleted };
  };
  /** The outer command has a client ready to accept anything. */
  const hostContext = (asked: string[]) =>
    Context.make(Context.Service<unknown>("test/runtime"), {}).pipe(
      Context.add(Renderer, renderer),
      Context.add(RedactionService, makeRedactionService()),
      Context.add(
        ConfirmationPrompt,
        ConfirmationPrompt.of({
          canPresent: true,
          confirm: ({ message }) =>
            Effect.sync(() => {
              asked.push(message);
              return "accepted" as const;
            }),
        }),
      ),
    );

  test.each(["always", "when-needed"] as const)(
    "%s: only the step's own yes approves, never the outer command's client",
    async (policy) => {
      const { spec, deleted } = policy === "always" ? alwaysEager() : fixture(1);
      const asked: string[] = [];
      const context = Context.add(hostContext(asked), PluginContributionGraph, {
        plugins: [],
        globalPlugins: [],
        certificateAuthorities: [],
        hostContext: Context.empty(),
        commands: [
          {
            id: spec.id,
            descriptor: {
              id: spec.id,
              summary: "Wipe the fixture.",
              destructive: policy === "always" ? true : policy,
            },
            pluginName: "fixture",
            source: "explicit",
            load: async () => spec,
          },
        ],
      });
      const executor = makeEventCommandExecutor(context, []);
      const refused = await Effect.runPromiseExit(executor.run(step({})));
      expect(Exit.isFailure(refused)).toBe(true);
      expect([asked, deleted]).toEqual([[], []]);
      await Effect.runPromise(executor.run(step({ yes: true })));
      expect([asked, deleted]).toEqual([[], policy === "always" ? ["eager", true] : [true]]);
    },
  );

  test("a nested built-in cannot reach the outer command's client either", async () => {
    let runs = 0;
    const spec: LandoCommandSpec = {
      id: "app:storage:reset",
      summary: "Reset storage.",
      namespace: "app",
      bootstrap: "minimal",
      destructive: "always",
      flags: { yes: { type: "boolean" } },
      resultSchema: Schema.Unknown,
      run: (input) =>
        requireConfirmation({
          commandId: "app:storage:reset",
          yes: specFlagsOf(input).yes === true,
          message: "Reset?",
        }).pipe(Effect.andThen(Effect.sync(() => ++runs))),
    };
    const asked: string[] = [];
    const executor = makeEventCommandExecutor(hostContext(asked), [builtInEntryForSpec(spec)]);
    const refused = await Effect.runPromiseExit(executor.run(step({}, spec.id)));
    expect(Exit.isFailure(refused)).toBe(true);
    expect([asked, runs]).toEqual([[], 0]);
    await Effect.runPromise(executor.run(step({ yes: true }, spec.id)));
    expect(runs).toBe(1);
  });
});
