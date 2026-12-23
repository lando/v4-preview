import { afterEach, expect, test } from "bun:test";
import { SqlCommandFailedError } from "@lando/sdk/errors";
import { AbsolutePath, ServiceName } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Option, Stream } from "effect";

import { executeDbCommand } from "../src/execute.ts";
import { FakeRestoreError, cleanupSqlTestDeps, makeSqlTestDeps, sqlResult } from "./support/fakes.ts";

afterEach(cleanupSqlTestDeps);

test.each([true, false])("preserves version failure diagnostics (running=%s)", async (initiallyRunning) => {
  // Given: the version command fails with payload stdout and a password in stderr.
  const harness = makeSqlTestDeps({ password: "private-password", initiallyRunning });
  const deps = {
    ...harness.deps,
    exec: (...args: Parameters<typeof harness.deps.exec>) =>
      args[1].includes("SELECT VERSION()")
        ? sqlResult({
            exitCode: 7,
            stdout: "PRIVATE PAYLOAD",
            stderr: "version denied for private-password\n",
          })
        : harness.deps.exec(...args),
  };

  // When: snapshot capture needs the observed database version.
  const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "snapshot" }));

  // Then: actionable command diagnostics survive, and a resumed runtime is stopped again.
  if (!Exit.isFailure(exit)) throw new Error("expected version failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(error).toBeInstanceOf(SqlCommandFailedError);
  expect(error).toMatchObject({ exitCode: 7, stderrTail: "version denied for [redacted]\n" });
  expect(JSON.stringify(error)).not.toContain("PRIVATE PAYLOAD");
  expect(JSON.stringify(error)).not.toContain("private-password");
  expect(harness.lifecycle()).toEqual(initiallyRunning ? ["lock"] : ["lock", "resume", "suspend"]);
  expect(harness.snapshots()).toEqual([]);
});

test("rejects restore when a stopped target has no observed image identity", async () => {
  // Given: snapshot metadata exists but the target runtime cannot prove its image.
  const harness = makeSqlTestDeps({
    password: "test-password",
    initiallyRunning: false,
    omitImageIdentity: true,
  });
  // When: the user confirms restore.
  const result = await Effect.runPromiseExit(
    executeDbCommand(harness.deps, {
      action: "restore",
      snapshotId: "recovery",
    }),
  );
  // Then: source metadata cannot substitute for target observation before mutation.
  expect(Exit.isFailure(result)).toBe(true);
  expect(harness.lifecycle()).toEqual([]);
});

test("temporarily resumes the exact stopped runtime for observation and returns it to stopped", async () => {
  const harness = makeSqlTestDeps({ password: "test-password", initiallyRunning: false });

  const exit = await Effect.runPromiseExit(executeDbCommand(harness.deps, { action: "snapshot" }));

  expect(Exit.isSuccess(exit)).toBe(true);
  expect(harness.lifecycle()).toEqual(["lock", "resume", "suspend", "snapshot"]);
});

test("does not treat a missing container as a stopped runtime", async () => {
  const harness = makeSqlTestDeps({ password: "test-password", runtimeExists: false });

  const exit = await Effect.runPromiseExit(executeDbCommand(harness.deps, { action: "snapshot" }));

  expect(Exit.isFailure(exit)).toBe(true);
  expect(harness.lifecycle()).toEqual([]);
});

test("rejects a replaced container after the lock-held version query", async () => {
  const harness = makeSqlTestDeps({ password: "test-password" });
  let replaced = false;
  const deps = {
    ...harness.deps,
    exec: (service: string, command: ReadonlyArray<string>, env?: Readonly<Record<string, string>>) =>
      harness.deps.exec(service, command, env).pipe(
        Stream.tap(() =>
          Effect.sync(() => {
            if (command.includes("SELECT VERSION()")) replaced = true;
          }),
        ),
      ),
    inspect: (service: string) =>
      harness.deps.inspect(service).pipe(
        Effect.map((runtime) => ({
          ...runtime,
          containerId: replaced ? "container:replacement" : "container:database",
        })),
      ),
  };

  const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "snapshot" }));

  expect(Exit.isFailure(exit)).toBe(true);
  expect(harness.snapshots()).toEqual([]);
  expect(harness.lifecycle()).toEqual(["lock"]);
});

test("uses the inspected identity instead of an edited-plan name-based start", async () => {
  const harness = makeSqlTestDeps({
    password: "test-password",
    initiallyRunning: false,
    containerId: "container:immutable",
  });
  const resumed: Array<{ readonly containerId: string; readonly imageIdentity: string }> = [];
  const deps = {
    ...harness.deps,
    start: () => Effect.die("name-based start must not run"),
    resume: (_service: string, identity: { readonly containerId: string; readonly imageIdentity: string }) =>
      Effect.sync(() => {
        resumed.push({ containerId: identity.containerId, imageIdentity: identity.imageIdentity });
      }).pipe(Effect.andThen(harness.deps.resume(_service, identity))),
  };

  const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "snapshot" }));

  expect(Exit.isSuccess(exit)).toBe(true);
  expect(resumed).toEqual([{ containerId: "container:immutable", imageIdentity: "sha256:mysql-runtime" }]);
});

test("fails closed and returns to stopped when exact temporary resume fails", async () => {
  const harness = makeSqlTestDeps({ password: "test-password", initiallyRunning: false, startFails: true });

  const exit = await Effect.runPromiseExit(executeDbCommand(harness.deps, { action: "snapshot" }));

  expect(Exit.isFailure(exit)).toBe(true);
  expect(harness.lifecycle()).toEqual(["lock", "resume", "suspend"]);
  expect(harness.snapshots()).toEqual([]);
});

test("returns a running database to running when nonmutating snapshot capture fails", async () => {
  const harness = makeSqlTestDeps({ password: "test-password" });
  const deps = {
    ...harness.deps,
    snapshot: (...args: Parameters<typeof harness.deps.snapshot>) =>
      harness.deps.snapshot(...args).pipe(Effect.andThen(Effect.fail(new FakeRestoreError()))),
  };

  const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "snapshot" }));

  expect(Exit.isFailure(exit)).toBe(true);
  expect(harness.lifecycle()).toEqual(["lock", "suspend", "snapshot", "resume"]);
});

test("rejects a replaced volume when replacement occurs while waiting for its lock", async () => {
  // Given: another writer replaces the observed volume before the lock is acquired.
  const harness = makeSqlTestDeps({ password: "test-password" });
  let replaced = false;
  const deps = {
    ...harness.deps,
    inspectVolume: (service: string, store: string) =>
      harness.deps.inspectVolume(service, store).pipe(
        Effect.map((volume) =>
          volume?.identity === undefined
            ? volume
            : {
                ...volume,
                identity: { ...volume.identity, generation: replaced ? "replacement" : "original" },
              },
        ),
      ),
    withVolumeLock: <A, E>(
      _request: { readonly key: string; readonly name: string },
      body: Effect.Effect<A, E>,
    ) =>
      Effect.sync(() => {
        replaced = true;
      }).pipe(Effect.andThen(body)),
  };

  // When: reset acquires the old instance's lock.
  const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "reset" }));

  // Then: no recovery capture or mutation is allowed against the replacement.
  expect(Exit.isFailure(exit)).toBe(true);
  expect(replaced).toBe(true);
  expect(harness.lifecycle()).toEqual([]);
});

for (const mismatch of ["owner", "appRoot", "service"] as const) {
  test(`rejects physical restore when snapshot ${mismatch} differs`, async () => {
    // Given: a snapshot matches the volume, root, and runtime but not its owner or service.
    const harness = makeSqlTestDeps({ password: "test-password" });
    const deps = {
      ...harness.deps,
      listSnapshots: (filter: Parameters<typeof harness.deps.listSnapshots>[0]) =>
        harness.deps.listSnapshots(filter).pipe(
          Effect.map((snapshots) =>
            snapshots.map((snapshot) => ({
              ...snapshot,
              owner: {
                ...snapshot.owner,
                ownerKey: mismatch === "owner" ? "foreign-owner" : snapshot.owner.ownerKey,
                appRoot: mismatch === "appRoot" ? AbsolutePath.make("/foreign-root") : snapshot.owner.appRoot,
              },
              ...(snapshot.metadata === undefined
                ? {}
                : {
                    metadata: {
                      ...snapshot.metadata,
                      service: ServiceName.make(mismatch === "service" ? "foreign-service" : "database"),
                    },
                  }),
            })),
          ),
        ),
    };

    // When: the user confirms the physical restore.
    const exit = await Effect.runPromiseExit(
      executeDbCommand(deps, {
        action: "restore",
        snapshotId: "recovery",
      }),
    );

    // Then: incompatibility fails before quiescence or writes.
    expect(Exit.isFailure(exit)).toBe(true);
    expect(harness.snapshots()).toEqual([]);
    expect(harness.lifecycle()).toEqual(["lock"]);
  });
}

test("binds physical ownership to canonical appRoot when plan.root differs", async () => {
  // Given: a worktree path that is not the realpath-owned app root.
  const harness = makeSqlTestDeps({ password: "test-password" });
  const deps = {
    ...harness.deps,
    plan: { ...harness.deps.plan, root: "/unresolved/worktree" },
  };

  // When: a recovery snapshot is captured.
  const exit = await Effect.runPromiseExit(executeDbCommand(deps, { action: "snapshot" }));

  // Then: provenance matches the labeled owner root, not the unresolved plan path.
  expect(Exit.isSuccess(exit)).toBe(true);
  expect(String(harness.snapshots()[0]?.owner.appRoot)).toBe(String(harness.deps.plan.identity?.appRoot));
});
