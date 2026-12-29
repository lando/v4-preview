import { afterEach, expect, test } from "bun:test";
import { finishInterruptedPublication } from "@lando/container-runtime/interrupted-publication";
import { nativeEngineProvider, seededEngine } from "@lando/container-runtime/testing/seeded-engine";
import { classifyVolumeArchiveCommand } from "@lando/container-runtime/volume-archive";
import { failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import { ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, planAppIdentity } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { newerStateVersionError } from "@lando/state-store";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Cause, Effect, Exit } from "effect";
import { type SqlCommandDeps, executeDbCommand } from "../src/run.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";
import { makeRetentionTestDeps } from "./support/retention-store.ts";

afterEach(cleanupSqlTestDeps);

test.each(["before restore", "after failure"])("SQL keeps merged settlement errors %s", async (when) => {
  const harness = makeSqlTestDeps({ password: "lando", initiallyRunning: true, restoreFails: true });
  const newer = newerStateVersionError({
    operation: "open",
    path: "/state/volume-initialization/db.json",
    storedVersion: 3,
    supportedVersion: 2,
  });
  const close = new StateStoreError({ reason: "io", operation: "close", remediation: "Repair the mount." });
  const failed = Effect.failCause(mergeFailure(Cause.fail(newer), Cause.fail(close), "cleanup"));
  const deps: SqlCommandDeps = {
    ...harness.deps,
    finishInterrupted: () =>
      when === "before restore" || harness.restores().length > 0 ? failed : Effect.succeed({ kind: "none" }),
  };
  const exit = await Effect.runPromiseExit(
    executeDbCommand(deps, { action: "restore", snapshotId: "recovery" }),
  );
  if (Exit.isSuccess(exit)) throw new TypeError("SQL ignored an unsettled volume");
  const failure = failureOutcomeFromCause(exit.cause);
  expect(failure.error).toMatchObject({ remediation: expect.stringContaining(newer.remediation) });
  if (when === "before restore") {
    expect(failure.error).toMatchObject({ _tag: "SqlRecoveryUnavailableError", cause: newer });
    expect(failure.additionalErrors).toMatchObject([
      { role: "cleanup", error: { cause: close, remediation: close.remediation } },
    ]);
    expect(harness.lifecycle()).toEqual(["lock"]);
  } else {
    expect(failure.error).toMatchObject({ cause: { _tag: "FakeRestoreError" } });
    expect(failure.additionalErrors).toEqual([
      { role: "cleanup", error: newer },
      { role: "cleanup", error: close },
    ]);
    expect(harness.lifecycle()).toEqual(["lock", "suspend", "snapshot", "restore"]);
  }
});

const interruptions = [
  ["publish", "replacement"],
  ["dispose", "replacement"],
  ["publish", "outage"],
  ["dispose", "outage"],
] as const;

test.each(interruptions)(
  "native SQL recovery retains the journal after %s on engine %s",
  async (phase, problem) => {
    const store = "sql-app_database_data";
    const { engine: original } = seededEngine(makeExecutableAppPlanFixture(), []);
    const { engine: replacement } = seededEngine(makeExecutableAppPlanFixture(), []);
    let live = original;
    const down = new ProviderUnavailableError({
      providerId: "lando",
      operation: "podman-api",
      message: "Runtime socket unavailable",
      remediation:
        "Run `lando doctor` to check the container runtime, then retry the command. Run `lando setup` if the runtime is not installed or healthy.",
    });
    const provider = nativeEngineProvider(
      () => live,
      Effect.suspend(() =>
        live !== original && problem === "outage"
          ? Effect.fail(down)
          : Effect.succeed({
              host: { hostname: live === original ? "original" : "replacement" },
              store: { graphRoot: "/storage" },
            }),
      ),
      `/test/${crypto.randomUUID()}.sock`,
    );
    const { harness, snapshot, mover, deps, stateStore } = await makeRetentionTestDeps(
      { password: "lando" },
      provider,
    );
    const root = AbsolutePath.make(harness.root);
    const plan = makeExecutableAppPlanFixture({
      id: AppId.make("sql-app"),
      root,
      identity: planAppIdentity({ root }),
      stores: [{ name: store, scope: "service", kind: "data" }],
    });
    original.assets.volumes.set(store, {
      Name: store,
      Labels: {
        "dev.lando.volume-owner": harness.root,
        "dev.lando.volume-instance": `volume-instance:${store}`,
      },
    });
    const point = await Effect.runPromise(snapshot("manual"));
    const ref = point.store;
    const { coordinationKey } = await Effect.runPromise(provider.locateVolume(ref));
    const finish = finishInterruptedPublication({ stateStore, provider, plan, ref, coordinationKey });
    const lock = { key: coordinationKey, name: store, mode: "exclusive" } as const;
    const settle = () => Effect.runPromise(withPhysicalVolumeLock(stateStore, lock, finish));
    const record = () => Effect.runPromise(readVolumePublication(stateStore, coordinationKey));
    original.observers.set("container.inspect", () => {
      const command = original.containers.history.at(-1)?.config.Cmd ?? [];
      if (phase === "publish" && classifyVolumeArchiveCommand(command).kind === "publish") {
        original.observers.delete("container.inspect");
        live = replacement;
      }
    });
    let commits = 0;
    const sql: SqlCommandDeps = {
      ...deps,
      providerId: provider.id,
      inspectVolume: () => provider.listVolumes(ref).pipe(Effect.map(([volume]) => volume)),
      withVolumeLock: (request, body) =>
        withPhysicalVolumeLock(stateStore, { ...request, mode: "exclusive" }, body),
      finishInterrupted: (volume) => finishInterruptedPublication({ stateStore, provider, plan, ...volume }),
      restore: (handle, target, options) =>
        Effect.scoped(
          mover.restore(handle, target, {
            ...options,
            onCommit: () => {
              commits++;
              options?.onCommit?.();
              if (phase === "dispose") live = replacement;
            },
          }),
        ),
    };

    const exit = await Effect.runPromiseExit(
      executeDbCommand(sql, { action: "restore", snapshotId: point.id }),
    );

    if (!Exit.isFailure(exit)) throw new Error("Expected the unconfirmed restore to fail");
    const { error } = failureOutcomeFromCause(exit.cause);
    expect(commits).toBe(phase === "publish" ? 0 : 1);
    expect(error).toMatchObject({
      _tag: "DataTransferError",
      cause: { details: phase === "publish" ? { phase, exitCode: 0 } : { phase } },
      remediation: expect.stringMatching(
        problem === "outage"
          ? /do not repeat.*lando doctor.*lando setup.*lando start/iu
          : /do not repeat.*graphRoot.*lando start/iu,
      ),
    });
    if (problem === "outage") {
      expect(error).toMatchObject({ cause: { cause: down } });
      expect(error).not.toMatchObject({ remediation: expect.stringMatching(/graphRoot|retry|try again/iu) });
    }
    expect(harness.lifecycle()).toEqual(["suspend"]);
    const notices = harness.events().flatMap((event) => (event._tag === "message.info" ? [event.body] : []));
    expect(notices.join(" ")).not.toMatch(/volume was removed|empty database/u);
    if (problem === "outage") expect(notices.join(" ")).not.toContain("graphRoot");
    const interrupted = await record();
    expect(interrupted).toMatchObject({ operation: "restore-native", snapshotId: point.id });
    expect(await settle()).toMatchObject(
      problem === "outage"
        ? { kind: "refused", cause: down }
        : { kind: "refused", reason: "engine-unverified" },
    );
    expect(await record()).toEqual(interrupted);
    expect(replacement.requests.filter(({ method }) => method !== "GET")).toEqual([]);

    live = original;
    original.containers.behavior = {
      stdout: new TextEncoder().encode("lando-volume-reconcile:finished-swap"),
    };
    expect(await settle()).toMatchObject({ kind: "reconciled", outcome: "finished-swap" });
    expect(await record()).toBeNull();
  },
);
