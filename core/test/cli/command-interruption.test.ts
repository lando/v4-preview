import { expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import {
  annotateFailureContext,
  annotateFailureRole,
  internalErrorRemediation,
  storagePruneRetryRemediation,
  storageResetStartRemediation,
} from "@lando/sdk/command-result";
import { Cause, Effect, Layer, Schema } from "effect";
import { formatBugReport } from "../../src/cli/bug-report";
import {
  CommandInterruptedError,
  commandFailureOutcome,
  commandInterruptionExitCode,
} from "../../src/cli/command-interruption";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary";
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
