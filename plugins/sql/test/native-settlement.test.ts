import { afterEach, expect, test } from "bun:test";
import { dataHelperImage, makeProviderDataPlane } from "@lando/container-runtime/data-plane";
import { finishInterruptedPublication } from "@lando/container-runtime/interrupted-publication";
import { seededEngine } from "@lando/container-runtime/testing/seeded-engine";
import { classifyVolumeArchiveCommand } from "@lando/container-runtime/volume-archive";
import { failureOutcomeFromCause, identityRedactor } from "@lando/sdk/command-result";
import { AbsolutePath, AppId, ProviderId, planAppIdentity } from "@lando/sdk/schema";
import { TestRuntimeProvider, makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect, Exit } from "effect";
import { type SqlCommandDeps, executeDbCommand } from "../src/run.ts";
import { cleanupSqlTestDeps } from "./support/fakes.ts";
import { makeRetentionTestDeps } from "./support/retention-store.ts";

afterEach(cleanupSqlTestDeps);

test.each(["publish", "dispose"] as const)(
  "a replacement engine reporting no volume cannot settle a native SQL restore at %s",
  async (phase) => {
    const store = "sql-app_database_data";
    const { engine: original } = seededEngine(makeExecutableAppPlanFixture(), []);
    const { engine: replacement } = seededEngine(makeExecutableAppPlanFixture(), []);
    let live = original;
    const plane = makeProviderDataPlane({
      providerId: "lando",
      endpointNamespace: `/test/${crypto.randomUUID()}.sock`,
      capabilities: { volumeSnapshot: "native" },
      redactor: identityRedactor,
      pullHelperImage: () => Effect.succeed(dataHelperImage),
      api: {
        info: Effect.sync(() => ({
          host: { hostname: live === original ? "original" : "replacement" },
          store: { graphRoot: "/storage" },
        })),
        request: (input) => Effect.suspend(() => live.request(input)),
        stream: (input) => live.stream(input),
      },
    });
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      capabilities: { ...TestRuntimeProvider.capabilities, volumeSnapshot: "native", artifactPull: true },
      locateVolume: plane.locateVolume,
      listVolumes: plane.listVolumes,
      snapshotVolume: plane.snapshotVolume,
      restoreVolume: plane.restoreVolume,
      volumeHolders: plane.volumeHolders,
      run: plane.run,
      pullArtifact: () => Effect.succeed({ ...dataHelperImage, providerId: ProviderId.make("lando") }),
    } as const;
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
      remediation: expect.stringMatching(/do not repeat.*graphRoot.*lando start/iu),
    });
    expect(harness.lifecycle()).toEqual(["suspend"]);
    const notices = harness.events().flatMap((event) => (event._tag === "message.info" ? [event.body] : []));
    expect(notices.join(" ")).not.toMatch(/volume was removed|empty database/u);
    const interrupted = await record();
    expect(interrupted).toMatchObject({ operation: "restore-native", snapshotId: point.id });
    expect(await settle()).toMatchObject({ kind: "refused", reason: "engine-unverified" });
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
