import { describe, expect, test } from "bun:test";
import { CommandWarnings } from "@lando/engine/services/command-warnings";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import {
  DATABASE_NEXT_STEP_CONTEXT_KEY,
  type ProjectedFailure,
  annotateFailureContext,
  annotateFailureRole,
  internalErrorRemediation,
  mapFailures,
  storagePruneRetryRemediation,
  storageResetStartRemediation,
} from "@lando/sdk/command-result";
import type { Redactor } from "@lando/sdk/secrets";
import { Cause, Effect, Exit, Layer, Schema } from "effect";
import { openLandoRuntime } from "../../src/app/runtime";
import { formatBugReport } from "../../src/cli/bug-report";
import {
  CommandInterruptedError,
  commandFailureOutcome,
  commandInterruptionExitCode,
} from "../../src/cli/command-interruption";
import { appShellSpec, execSpec, sshSpec } from "../../src/cli/command-specs/app-exec";
import { startSpec } from "../../src/cli/command-specs/app-lifecycle";
import { appsScratchRunSpec } from "../../src/cli/command-specs/apps-scratch";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary";
import { compiledCommandOptionsFromSpec } from "../../src/cli/run-built-in-command";
import { commitTerminalFailure } from "./terminal-failure-fixture";

for (const reason of ["SIGINT", "SIGTERM", "SIGHUP", { secret: "private-abort-reason" }] as const)
  for (const format of ["json", "text"] as const)
    test(`pure interruption renders ordinary ${format} cancellation (${String(reason)})`, async () => {
      const controller = new AbortController();
      const io = createBufferedRendererIO();
      const codes: number[] = [];
      await runWithRendererHandling(
        Effect.sync(() => controller.abort(reason)).pipe(Effect.andThen(Effect.never)),
        {
          runtime: Layer.empty,
          command: "app:exec",
          signal: controller.signal,
          resultSchema: Schema.Unknown,
          rendererMode: "plain",
          resultFormat: format,
          io,
          setExitCode: (code) => codes.push(code),
          formatError: (failure, redactor) =>
            formatBugReport({
              ...failure,
              redactor,
              context: { commandId: "app:exec" },
              rendererMode: "plain",
            }),
        },
      );
      expect(codes).toEqual([
        reason === "SIGINT" ? 130 : reason === "SIGTERM" ? 143 : reason === "SIGHUP" ? 129 : 1,
      ]);
      const output = io.stdout() + io.stderr();
      expect(output).toContain("Command interrupted.");
      expect(output).not.toMatch(
        /LandoInternalError|All fibers interrupted|--debug|private-abort-reason|reporting this failure/,
      );
      if (format === "json") {
        expect(JSON.parse(io.stdout())).toMatchObject({
          ok: false,
          error: { _tag: "CommandInterruptedError" },
        });
        expect(JSON.parse(io.stdout()).result).toBeUndefined();
        expect(JSON.parse(io.stdout()).error.signal).toBe(typeof reason === "string" ? reason : undefined);
      }
    });

test("mixed typed failure, interruption and cleanup defect retain primary and roles with an aborted signal", async () => {
  const controller = new AbortController();
  const primary = { _tag: "InputError", message: "refused", remediation: "Repair input." };
  const cause = Cause.combine(
    Cause.combine(Cause.fail(primary), Cause.interrupt()),
    annotateFailureRole(Cause.die(new Error("cleanup broke")), "cleanup"),
  );
  controller.abort("SIGTERM");
  const projected = commandFailureOutcome(cause, controller.signal);
  expect(projected.error).toBe(primary);
  expect(projected.additionalErrors).toMatchObject([
    { role: "cleanup", error: { _tag: "LandoInternalError", message: "cleanup broke" } },
  ]);
  const io = createBufferedRendererIO();
  const codes: number[] = [];
  await commitTerminalFailure(
    cause,
    {
      runtime: Layer.empty,
      rendererMode: "plain",
      resultFormat: "json",
      io,
      signal: controller.signal,
      setExitCode: (code) => codes.push(code),
      formatError: () => "unused",
    },
    createStandaloneRedactor("secrets"),
  );
  expect(codes).toEqual([1]);
  expect(JSON.parse(io.stdout()).error).toMatchObject({
    _tag: "InputError",
    additionalErrors: [{ _tag: "LandoInternalError", role: "cleanup" }],
  });
});

test("terminal fallback shares typed interruption and safe signal projection", async () => {
  const controller = new AbortController();
  controller.abort("SIGTERM");
  const io = createBufferedRendererIO();
  const codes: number[] = [];
  await commitTerminalFailure(
    Cause.interrupt(),
    {
      runtime: Layer.empty,
      rendererMode: "plain",
      resultFormat: "json",
      io,
      signal: controller.signal,
      setExitCode: (code) => codes.push(code),
      formatError: () => "unused",
    },
    createStandaloneRedactor("secrets"),
  );
  expect(codes).toEqual([143]);
  expect(JSON.parse(io.stdout())).toMatchObject({
    ok: false,
    error: { _tag: "CommandInterruptedError", signal: "SIGTERM" },
  });
});

test("unaborted signals do not provide a conventional interruption code", () => {
  expect(commandInterruptionExitCode(new AbortController().signal)).toBe(1);
});

const interruptAfter = (controller: AbortController, reason: string) =>
  Effect.sync(() => controller.abort(reason)).pipe(Effect.andThen(Effect.never));

const failureOptions = (
  io: ReturnType<typeof createBufferedRendererIO>,
  controller: AbortController,
  codes: number[],
  format: "text" | "json" = "text",
) => ({
  runtime: Layer.empty,
  command: "app:exec",
  signal: controller.signal,
  resultSchema: Schema.Unknown,
  rendererMode: "plain" as const,
  resultFormat: format,
  io,
  setExitCode: (code: number) => codes.push(code),
  formatError: (failure: ProjectedFailure, redactor: Redactor) =>
    formatBugReport({
      ...failure,
      redactor,
      context: { commandId: "app:exec" },
      rendererMode: "plain",
    }),
});

const mappedFailureDuringAbort = (controller: AbortController) => {
  const cause = Cause.combine(
    Cause.fail({ _tag: "InputError", message: "refused" }),
    annotateFailureRole(Cause.die(new Error("cleanup broke")), "cleanup"),
  );
  const operation = Effect.uninterruptible(
    Effect.gen(function* () {
      yield* Effect.yieldNow;
      controller.abort("SIGINT");
      return yield* Effect.failCause(cause);
    }),
  );
  return mapFailures(operation, (error) => ({ ...error, remediation: "Repair input." }));
};

test("SIGINT during failure mapping preserves recovery guidance and cleanup roles", async () => {
  const controller = new AbortController();
  const io = createBufferedRendererIO();
  const codes: number[] = [];
  await runWithRendererHandling(
    mappedFailureDuringAbort(controller),
    failureOptions(io, controller, codes, "json"),
  );
  expect(codes).toEqual([1]);
  expect(JSON.parse(io.stdout()).error).toMatchObject({
    _tag: "InputError",
    remediation: "Repair input.",
    additionalErrors: [{ _tag: "LandoInternalError", role: "cleanup" }],
  });
});

test("a retained runtime keeps the mapped failure and the active interrupt", async () => {
  const controller = new AbortController();
  const program = Effect.gen(function* () {
    const runtime = yield* openLandoRuntime({ bootstrap: "minimal", telemetry: false });
    return yield* runtime.run(mappedFailureDuringAbort(controller));
  });
  const exit = await Effect.runPromiseExit(Effect.scoped(program), { signal: controller.signal });
  if (!Exit.isFailure(exit)) throw new Error("Expected failure");
  expect(exit.cause.reasons.some(Cause.isInterruptReason)).toBe(true);
  expect(commandFailureOutcome(exit.cause, controller.signal).error).toMatchObject({
    _tag: "InputError",
    remediation: "Repair input.",
  });
});

describe("quiet interruption of a command that runs the user's process", () => {
  test("a deliberate Ctrl+C prints only the fresh line the prompt needs", async () => {
    // Given a command that opted in and a terminal that already echoed `^C`.
    const controller = new AbortController();
    const io = createBufferedRendererIO({ isTTY: true });
    const codes: number[] = [];
    // When the host SIGINT interrupts it.
    await runWithRendererHandling(interruptAfter(controller, "SIGINT"), {
      ...failureOptions(io, controller, codes),
      quietInterruption: true,
    });
    // Then nothing but the fresh line is written, and the shell still learns it was interrupted.
    expect({ stdout: io.stdout(), stderr: io.stderr(), codes }).toEqual({
      stdout: "",
      stderr: "\n",
      codes: [130],
    });
  });

  test("a redirected stream gets no line of its own", async () => {
    const controller = new AbortController();
    const io = createBufferedRendererIO();
    const codes: number[] = [];
    await runWithRendererHandling(interruptAfter(controller, "SIGINT"), {
      ...failureOptions(io, controller, codes),
      quietInterruption: true,
    });
    expect({ stdout: io.stdout(), stderr: io.stderr(), codes }).toEqual({
      stdout: "",
      stderr: "",
      codes: [130],
    });
  });

  test("SIGTERM keeps the ordinary report", async () => {
    const controller = new AbortController();
    const io = createBufferedRendererIO({ isTTY: true });
    const codes: number[] = [];
    await runWithRendererHandling(interruptAfter(controller, "SIGTERM"), {
      ...failureOptions(io, controller, codes),
      quietInterruption: true,
    });
    expect(io.stderr()).toContain("Command interrupted.");
    expect(codes).toEqual([143]);
  });

  test("a cleanup failure after the Ctrl+C keeps the report", async () => {
    const controller = new AbortController();
    const io = createBufferedRendererIO({ isTTY: true });
    const codes: number[] = [];
    const operation = interruptAfter(controller, "SIGINT").pipe(
      Effect.ensuring(Effect.die(new Error("cleanup broke"))),
    );
    await runWithRendererHandling(operation, {
      ...failureOptions(io, controller, codes),
      quietInterruption: true,
    });
    expect(io.stderr()).toContain("cleanup broke");
    expect(io.stderr()).not.toBe("\n");
    expect(codes).toEqual([1]);
  });

  test("a failure notice recorded during the interrupt keeps the report", async () => {
    const controller = new AbortController();
    const io = createBufferedRendererIO({ isTTY: true });
    const codes: number[] = [];
    const operation = Effect.flatMap(CommandWarnings, (warnings) =>
      warnings === undefined
        ? Effect.die("The boundary must provide a warning collector.")
        : warnings
            .addFailureNotice("The interrupted start left its services in place.")
            .pipe(Effect.andThen(interruptAfter(controller, "SIGINT"))),
    );
    await runWithRendererHandling(operation, {
      ...failureOptions(io, controller, codes),
      quietInterruption: true,
    });
    expect(io.stderr()).toContain("The interrupted start left its services in place.");
    expect(codes).toEqual([130]);
  });

  test("machine output still carries the tagged interruption", async () => {
    const controller = new AbortController();
    const io = createBufferedRendererIO({ isTTY: true });
    const codes: number[] = [];
    await runWithRendererHandling(interruptAfter(controller, "SIGINT"), {
      ...failureOptions(io, controller, codes, "json"),
      quietInterruption: true,
    });
    expect(JSON.parse(io.stdout())).toMatchObject({
      ok: false,
      error: { _tag: "CommandInterruptedError", signal: "SIGINT" },
    });
    expect(codes).toEqual([130]);
  });

  test("without the opt-in the interruption still reports", async () => {
    const controller = new AbortController();
    const io = createBufferedRendererIO({ isTTY: true });
    const codes: number[] = [];
    await runWithRendererHandling(interruptAfter(controller, "SIGINT"), {
      ...failureOptions(io, controller, codes),
      command: "app:start",
    });
    expect(io.stderr()).toContain("Command interrupted.");
    expect(codes).toEqual([130]);
  });

  test("the fallback document is quiet too", async () => {
    const controller = new AbortController();
    controller.abort("SIGINT");
    const io = createBufferedRendererIO({ isTTY: true });
    const codes: number[] = [];
    await commitTerminalFailure(
      Cause.interrupt(),
      {
        runtime: Layer.empty,
        rendererMode: "plain",
        resultFormat: "text",
        io,
        signal: controller.signal,
        quietInterruption: true,
        setExitCode: (code) => codes.push(code),
        formatError: () => "unused",
      },
      createStandaloneRedactor("secrets"),
    );
    expect({ stdout: io.stdout(), stderr: io.stderr(), codes }).toEqual({
      stdout: "",
      stderr: "\n",
      codes: [130],
    });
  });
});

describe("quiet interruption opt-in", () => {
  const input = (flags: Readonly<Record<string, unknown>> = {}) => ({ flags, args: {}, argv: [] });

  test("every command that runs the user's own process opts in", () => {
    for (const spec of [execSpec, sshSpec, appsScratchRunSpec])
      expect(compiledCommandOptionsFromSpec(spec, input()).quietInterruption).toBe(true);
  });

  test("a host shell keeps the report and a service shell opts in", () => {
    expect(compiledCommandOptionsFromSpec(appShellSpec, input({ service: "web" })).quietInterruption).toBe(
      true,
    );
    expect(compiledCommandOptionsFromSpec(appShellSpec, input()).quietInterruption).toBe(false);
  });

  test("a command that runs no user process keeps the report", () => {
    expect(compiledCommandOptionsFromSpec(startSpec, input()).quietInterruption).toBe(false);
  });
});

for (const signal of ["SIGINT", "SIGTERM"] as const)
  test(`suppressed ${signal} interruption finalizes without output or an exit-code write`, async () => {
    const controller = new AbortController();
    const io = createBufferedRendererIO();
    const codes: number[] = [];
    let finalized = false;
    const operation = Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          finalized = true;
        }),
      );
      controller.abort(signal);
      yield* Effect.never;
    }).pipe(Effect.scoped);
    await runWithRendererHandling(operation, {
      runtime: Layer.empty,
      rendererMode: "plain",
      resultFormat: "json",
      signal: controller.signal,
      suppressInterruptionDiagnostics: true,
      io,
      setExitCode: (code) => codes.push(code),
      formatError: () => "unused",
    });
    expect(finalized).toBe(true);
    expect({ stdout: io.stdout(), stderr: io.stderr(), codes }).toEqual({
      stdout: "",
      stderr: "",
      codes: [],
    });
  });

for (const order of ["boundary-first", "provider-first"] as const)
  test(`same-tick ${order} cancellation preserves a genuine failure and cleanup role`, async () => {
    const controller = new AbortController();
    const primary = { _tag: "InputError", message: "refused", remediation: "Repair input." };
    const cleanup = annotateFailureRole(Cause.die(new Error("cleanup broke")), "cleanup");
    const io = createBufferedRendererIO();
    const codes: number[] = [];
    const operation = Effect.uninterruptible(
      Effect.gen(function* () {
        if (order === "boundary-first") controller.abort("SIGINT");
        return yield* Effect.fail(primary);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (order === "provider-first") controller.abort("SIGINT");
          }).pipe(Effect.andThen(Effect.failCause(cleanup))),
        ),
      ),
    );
    await runWithRendererHandling(operation, {
      runtime: Layer.empty,
      rendererMode: "plain",
      resultFormat: "json",
      signal: controller.signal,
      io,
      failureExitCode: (error) => (error === primary ? 23 : undefined),
      setExitCode: (code) => codes.push(code),
      formatError: () => "unused",
    });
    expect(codes).toEqual([23]);
    expect(JSON.parse(io.stdout()).error).toMatchObject({
      _tag: "InputError",
      additionalErrors: [{ _tag: "LandoInternalError", role: "cleanup" }],
    });
  });

test("an interruption after storage work advises lando start instead of repeating the reset", () => {
  // Given an interrupted reset that recorded a delete attempt.
  const cause = annotateFailureContext(Cause.interrupt(), {
    storageDeleted: [],
    storageCreated: [],
    storageDeleteUnconfirmed: ["db-data"],
  });
  // When the interruption is projected for output.
  const projected = commandFailureOutcome(cause, new AbortController().signal);
  // Then the interruption keeps its tag and its advice never repeats the reset.
  expect(projected.error).toBeInstanceOf(CommandInterruptedError);
  expect((projected.error as CommandInterruptedError).remediation).toBe(storageResetStartRemediation);
  // And an interruption with no storage work keeps the ordinary advice.
  const plain = commandFailureOutcome(Cause.interrupt());
  expect((plain.error as CommandInterruptedError).remediation).toBe("Run the command again when ready.");
});

test("an interruption after prune deleted a volume advises rerunning prune", () => {
  // Given an interrupted prune that deleted one volume and dispatched the delete of another.
  const cause = annotateFailureContext(Cause.interrupt(), {
    storagePruned: ["old-data"],
    storagePruneUnconfirmed: ["older-data"],
  });
  // When the interruption is projected for output.
  const projected = commandFailureOutcome(cause, new AbortController().signal);
  // Then its advice is prune's own recovery, not the reset's.
  expect(projected.error).toBeInstanceOf(CommandInterruptedError);
  expect((projected.error as CommandInterruptedError).remediation).toBe(storagePruneRetryRemediation);
});

test.each([
  { storageDeleted: ["db-data"] },
  { storageDeleteUnconfirmed: ["db-data"] },
  { storageCreated: ["db-data"] },
  { storageDeleted: [], storageDeleteUnconfirmed: [], storageCreated: [] },
])("a rebuild defect reports safe recovery for recorded storage work: %j", async (context) => {
  const io = createBufferedRendererIO();
  const operation = Effect.sync(() => {
    throw new Error("post-rebuild subscriber failed");
  }).pipe(Effect.catchCause((cause) => Effect.failCause(annotateFailureContext(cause, context))));

  await runWithRendererHandling(operation, {
    runtime: Layer.empty,
    command: "app:rebuild",
    rendererMode: "plain",
    resultFormat: "json",
    io,
    setExitCode: () => {},
    formatError: () => "unused",
  });

  const { error } = JSON.parse(io.stdout());
  expect(error).toMatchObject({
    _tag: "LandoInternalError",
    message: "post-rebuild subscriber failed",
    context,
  });
  if (Object.values(context).some((stores) => stores.length > 0)) {
    expect(error.remediation).toContain(storageResetStartRemediation);
    expect(error.remediation).toContain("`lando start --debug --trace`");
    expect(error.remediation).toContain("https://github.com/lando/v4-preview/issues");
    expect(error.remediation).not.toContain("Rerun the command");
  } else {
    expect(error.remediation).toBe(internalErrorRemediation);
  }
});

test("a cancel after a database restore names its next step instead of running it again", () => {
  const cause = annotateFailureContext(Cause.interrupt(), {
    [DATABASE_NEXT_STEP_CONTEXT_KEY]: "Run `lando start` to start the database.",
  });
  expect(commandFailureOutcome(cause).error).toMatchObject({
    _tag: "CommandInterruptedError",
    remediation: "Run `lando start` to start the database.",
  });
});
