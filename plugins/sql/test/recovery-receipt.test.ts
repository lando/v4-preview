import { afterEach, expect, test } from "bun:test";
import {
  DataTransferError,
  ProviderUnavailableError,
  SqlCommandFailedError,
  SqlRecoveryOperationError,
} from "@lando/sdk/errors";
import { Cause, Effect, Exit, Option, Schema } from "effect";
import { executeDbCommand } from "../src/execute.ts";
import { FakeRestoreError, cleanupSqlTestDeps } from "./support/fakes.ts";
import { makeRetentionTestDeps } from "./support/retention-store.ts";

afterEach(cleanupSqlTestDeps);

test("does not fabricate command evidence for a malformed wire failure", async () => {
  const fixture = await makeRetentionTestDeps();
  const deps = {
    ...fixture.deps,
    prepareServiceTransfer: fixture.harness.prepareWithDelivery(() =>
      Effect.fail({ _tag: "DataTransferError", message: "failed", exitCode: "invalid" }),
    ),
  };

  const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "import", file: "dump.sql" }));

  if (!Exit.isFailure(exit)) throw new Error("expected malformed failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(error).toBeInstanceOf(SqlRecoveryOperationError);
  expect(error).toMatchObject({ recoverySnapshotId: fixture.captured[0] });
  expect(error).not.toHaveProperty("exitCode");
  expect(fixture.captured).toHaveLength(1);
});

test.each(["transfer", "resume"] as const)(
  "normalizes wire-encoded %s failures before attaching recovery context",
  async (phase) => {
    const fixture = await makeRetentionTestDeps();
    const providerCause = new ProviderUnavailableError({
      providerId: "test",
      operation: "exec",
      message: "Runtime unavailable.",
      remediation: "Start the runtime.",
    });
    const failure =
      phase === "transfer"
        ? new DataTransferError({
            message: "Load failed.",
            operation: "exec",
            exitCode: 3,
            stderrTail: "denied\n",
            remediation: "Fix database load permissions, then retry import.",
            cause: providerCause,
          })
        : new SqlCommandFailedError({
            message: "Readiness failed.",
            service: "database",
            command: ["mysql"],
            exitCode: 7,
            stderrTail: "unavailable\n",
            remediation: "Repair database access.",
            cause: providerCause,
          });
    const wire = Schema.encodeUnknownSync(Schema.Union([DataTransferError, SqlCommandFailedError]))(failure);
    const deps =
      phase === "transfer"
        ? {
            ...fixture.deps,
            prepareServiceTransfer: fixture.harness.prepareWithDelivery(() => Effect.fail(wire)),
          }
        : { ...fixture.deps, resume: () => Effect.fail(wire) };

    const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "import", file: "dump.sql" }));

    if (!Exit.isFailure(exit)) throw new Error("expected command failure");
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(phase === "transfer" ? DataTransferError : SqlCommandFailedError);
    expect(error).toMatchObject({
      _tag: failure._tag,
      cause: providerCause,
      exitCode: failure.exitCode,
      stderrTail: failure.stderrTail,
      recoverySnapshotId: fixture.captured[0],
    });
    expect(fixture.captured).toHaveLength(1);
    expect(fixture.removed).toEqual([]);
  },
);

test("keeps the provider failure behind a transfer failure as its cause", async () => {
  const fixture = await makeRetentionTestDeps();
  const providerFailure = new ProviderUnavailableError({
    providerId: "lando",
    operation: "runStream",
    message: "The Lando runtime is not reachable.",
    remediation: "Run lando setup, then retry.",
  });
  const failure = new DataTransferError({
    message: "Provider runStream failed during data transfer.",
    operation: "runStream",
    cause: providerFailure,
    remediation: providerFailure.remediation,
  });
  const deps = {
    ...fixture.deps,
    prepareServiceTransfer: fixture.harness.prepareWithDelivery(() => Effect.fail(failure)),
  };

  const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "import", file: "dump.sql" }));

  if (!Exit.isFailure(exit)) throw new Error("expected transfer failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(error).toBeInstanceOf(DataTransferError);
  expect(fixture.captured).toHaveLength(1);
  expect(error).toMatchObject({ cause: providerFailure, recoverySnapshotId: fixture.captured[0] });
});

test.each(["import", "reset", "restore", "snapshot"] as const)(
  "%s preserves diagnostics and the captured snapshot when post-capture readiness fails",
  async (action) => {
    const fixture = await makeRetentionTestDeps();
    const source = action === "restore" ? await Effect.runPromise(fixture.snapshot("manual")) : undefined;
    const failure = new SqlCommandFailedError({
      message: "Database readiness failed.",
      service: "database",
      command: ["mysql"],
      exitCode: 17,
      stderrTail: "connection denied for [redacted]\n",
      remediation: "Repair database access before retrying.",
    });
    const deps = {
      ...fixture.deps,
      resume: (...args: Parameters<typeof fixture.deps.resume>) =>
        fixture.deps.resume(...args).pipe(Effect.andThen(Effect.fail(failure))),
    };

    const exit = await Effect.runPromiseExit(
      executeDbCommand(deps, {
        action,
        file: "dump.sql",
        ...(source === undefined ? {} : { snapshotId: source.id }),
      }),
    );

    if (!Exit.isFailure(exit)) throw new Error("expected post-capture failure");
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(SqlCommandFailedError);
    expect(error).toMatchObject({
      exitCode: 17,
      stderrTail: "connection denied for [redacted]\n",
      recoverySnapshotId: fixture.captured[0],
    });
    expect(fixture.captured).toHaveLength(1);
    const catalog = await Effect.runPromise(fixture.mover.listSnapshots({}));
    expect(catalog.some((snapshot) => snapshot.id === fixture.captured[0])).toBe(true);
    expect(fixture.removed).toEqual([]);
    expect(fixture.harness.transfers()).toEqual([]);
  },
);

test("a manual snapshot remains discoverable with provider remediation when resume fails", async () => {
  const fixture = await makeRetentionTestDeps();
  const providerCause = new ProviderUnavailableError({
    providerId: "test",
    operation: "resume",
    message: "Runtime unavailable.",
    remediation: "Start the runtime.",
  });
  const deps = { ...fixture.deps, resume: () => Effect.fail(providerCause) };

  const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "snapshot" }));

  if (!Exit.isFailure(exit)) throw new Error("expected resume failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(error).toBeInstanceOf(SqlRecoveryOperationError);
  const encoded = Schema.encodeUnknownSync(SqlRecoveryOperationError)(error);
  const decoded = Schema.decodeUnknownSync(SqlRecoveryOperationError)(encoded);
  expect(decoded).toMatchObject({ operation: "snapshot", recoverySnapshotId: fixture.captured[0] });
  expect(decoded.remediation).toContain(providerCause.remediation);
  expect(decoded.remediation).toContain(fixture.captured[0] ?? "missing snapshot");
  expect(fixture.captured).toHaveLength(1);
  const catalog = await Effect.runPromise(fixture.mover.listSnapshots({}));
  expect(catalog.some((snapshot) => snapshot.id === fixture.captured[0])).toBe(true);
  expect(fixture.removed).toEqual([]);
});

test("interruption after capture stays interruption and retains the saved snapshot", async () => {
  const fixture = await makeRetentionTestDeps();
  const deps = { ...fixture.deps, resume: () => Effect.interrupt };

  const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "reset" }));

  if (!Exit.isFailure(exit)) throw new Error("expected interruption");
  expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(fixture.captured).toHaveLength(1);
  const catalog = await Effect.runPromise(fixture.mover.listSnapshots({}));
  expect(catalog.some((snapshot) => snapshot.id === fixture.captured[0])).toBe(true);
  expect(fixture.removed).toEqual([]);
});

test("capture failure does not manufacture a recovery receipt", async () => {
  const fixture = await makeRetentionTestDeps();
  const deps = { ...fixture.deps, snapshot: () => Effect.fail(new FakeRestoreError()) };

  const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "reset" }));

  if (!Exit.isFailure(exit)) throw new Error("expected capture failure");
  const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(failure).toBeInstanceOf(FakeRestoreError);
  expect(failure).not.toHaveProperty("recoverySnapshotId");
  expect(fixture.captured).toEqual([]);
  expect(fixture.removed).toEqual([]);
});
