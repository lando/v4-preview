import { expect } from "bun:test";
import { realpath } from "node:fs/promises";
import { PurgeEngineClaim, PurgeForgottenEngine } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { accepted, ids, liveIdentityTest, refused } from "./engine-identity-fixture.ts";
import { startIdentityProxy } from "./engine-identity-proxy.ts";

liveIdentityTest(
  "fresh Podman storage supports a first pre-start ephemeral hook",
  {
    id: "fresh-ephemeral",
    freshStore: {
      // As in the events-ephemeral-first-start guide fixture, the one-off service writes /data.
      events: `events:
  pre-start:
    - cmd: echo from-step | tee /data/from-step
      service: web
      ephemeral: true
  post-start:
    - cmd: 'test "$(cat /data/from-step)" = from-step'
      service: web
`,
    },
  },
  ({ scenario, proxy }) =>
    Effect.gen(function* () {
      expect(proxy.markerCreateRequests).toBe(0);
      yield* accepted(scenario, ["start"]);
      expect(proxy.markerCreateRequests).toBe(1);
      yield* accepted(scenario, ["info"]);
    }),
);

for (const dialect of ["libpod", "compat"] as const) {
  liveIdentityTest(
    `a Podman host rename still reaches the same storage (${dialect})`,
    { id: `rename-${dialect}`, dialect },
    ({ scenario, workspace, proxy }) =>
      Effect.gen(function* () {
        const before = ids(yield* workspace.observe);
        expect(before.containers).toHaveLength(1);
        proxy.reportHostname(`renamed-${crypto.randomUUID()}`);
        // Reconnect via the other spelling of the same socket. The old endpoint shortcut
        // would otherwise hide that it treats the hostname as storage evidence.
        yield* accepted(scenario, ["info"], workspace.proxyEnv(proxy.socketPath));
        expect(ids(yield* workspace.observe)).toEqual(before);
      }),
  );

  for (const storage of ["replacement", "missing"] as const) {
    liveIdentityTest(
      `a ${storage} Podman marker at the same endpoint refuses recorded app teardown (${dialect})`,
      { id: `${storage}-${dialect}`, dialect },
      ({ scenario, workspace, proxy, request }) =>
        Effect.gen(function* () {
          const before = ids(yield* workspace.observe);
          expect(before.containers).toHaveLength(1);
          expect(before.volumes.some((volume) => volume.endsWith("-data"))).toBe(true);
          proxy.reportStorage(storage);
          const error = yield* refused(scenario, ["destroy", "--yes"]);
          expect(error._tag).toBe("AppPlacementError");
          expect(ids(yield* workspace.observe)).toEqual(before);
          for (const id of before.containers) {
            const container = yield* request({
              method: "GET",
              path: `/containers/${encodeURIComponent(id)}/json`,
            }).pipe(Effect.timeout("30 seconds"));
            expect(container.status).toBe(200);
            expect(
              Schema.decodeUnknownSync(
                Schema.fromJsonString(Schema.Struct({ State: Schema.Struct({ Running: Schema.Boolean }) })),
              )(container.body).State.Running,
            ).toBe(true);
          }
          proxy.reportStorage("original");
          yield* accepted(scenario, ["info"]);
        }),
    );
  }
}

liveIdentityTest(
  "start, info, and destroy refuse a record from another engine before touching it",
  { id: "refuse" },
  ({ scenario, workspace, proxy: original }) =>
    Effect.gen(function* () {
      const before = ids(yield* workspace.observe);
      yield* Effect.acquireUseRelease(
        Effect.promise(() => startIdentityProxy(original.socketPath, "replacement")),
        (proxy) =>
          Effect.gen(function* () {
            for (const args of [["start"], ["info"], ["destroy", "--yes"]]) {
              const error = yield* refused(scenario, args, workspace.proxyEnv(proxy.socketPath));
              expect(error._tag).toBe("AppPlacementError");
              expect(error.message).toContain(workspace.endpoint);
              expect(error.message).toContain(proxy.socketPath);
            }
          }),
        (proxy) => Effect.promise(() => proxy[Symbol.asyncDispose]()),
      );
      expect(ids(yield* workspace.observe)).toEqual(before);
      yield* accepted(scenario, ["info"]);
    }),
);

liveIdentityTest(
  "a symlinked endpoint alias runs info and stops the app",
  { id: "alias" },
  ({ scenario, workspace, proxy }) =>
    Effect.gen(function* () {
      const before = ids(yield* workspace.observe);
      const direct = workspace.proxyEnv(proxy.socketPath);
      yield* accepted(scenario, ["info"], direct);
      yield* accepted(scenario, ["stop"], direct);
      expect(ids(yield* workspace.observe)).toEqual(before);
      yield* accepted(scenario, ["start"]);
    }),
);

liveIdentityTest(
  "poweroff skips an app recorded on another engine and completes",
  { id: "poweroff" },
  ({ scenario, name, workspace, proxy: original }) =>
    Effect.acquireUseRelease(
      Effect.promise(() => startIdentityProxy(original.socketPath, "replacement")),
      (proxy) =>
        Effect.gen(function* () {
          const before = ids(yield* workspace.observe);
          const envelope = yield* accepted(
            scenario,
            ["poweroff", "--yes"],
            workspace.proxyEnv(proxy.socketPath),
          );
          const result = Schema.decodeUnknownSync(
            Schema.Struct({
              apps: Schema.Array(
                Schema.Struct({
                  appId: Schema.String,
                  outcome: Schema.String,
                  reason: Schema.optionalKey(Schema.String),
                }),
              ),
            }),
          )(envelope.result);
          const ours = result.apps.find((entry) => entry.appId === name);
          expect(ours).toMatchObject({ outcome: "skipped" });
          expect(ours?.reason).toContain(workspace.endpoint);
          expect(ours?.reason).toContain(proxy.socketPath);
          expect(ids(yield* workspace.observe)).toEqual(before);
        }),
      (proxy) => Effect.promise(() => proxy[Symbol.asyncDispose]()),
    ),
);

liveIdentityTest(
  "an explicit provider destroy drops the record and a start on the real engine works again",
  { id: "explicit" },
  ({ scenario, proxy }) =>
    Effect.gen(function* () {
      proxy.reportStorage("replacement");
      yield* accepted(scenario, ["destroy", "--provider=podman", "--yes"]);
      proxy.reportStorage("original");
      yield* accepted(scenario, ["start"]);
    }),
);

liveIdentityTest(
  "purge lists retained inventory after destroy and needs an explicit engine waiver (#2862)",
  { id: "purge-inventory", cache: true },
  ({ scenario, proxy, cache }) =>
    Effect.gen(function* () {
      if (cache === undefined) throw new Error("Expected an isolated cache fixture");
      const appRoot = yield* Effect.promise(() => realpath(scenario.testDir));
      yield* accepted(scenario, ["destroy", "--yes"]);
      proxy.reportStorage("replacement");

      const plan = yield* accepted(scenario, ["uninstall", "--purge", "--dry-run"]);
      const { unverifiedEngines } = Schema.decodeUnknownSync(
        Schema.Struct({ unverifiedEngines: Schema.Array(PurgeEngineClaim) }),
      )(plan.result);
      expect(unverifiedEngines).toHaveLength(1);
      const [claim] = unverifiedEngines;
      if (claim === undefined) throw new Error("Expected a retained engine inventory claim");
      expect(claim).toMatchObject({ kind: "inventory", appRoots: [appRoot] });

      const denial = yield* refused(scenario, ["uninstall", "--purge", "--yes"]);
      expect(denial._tag).toBe("UninstallUnverifiedEnginesError");
      expect(denial.message).toContain(claim.id);
      const purge = yield* accepted(scenario, ["uninstall", "--purge", "--yes", "--forget-engine", claim.id]);
      const { forgottenEngines } = Schema.decodeUnknownSync(
        Schema.Struct({ forgottenEngines: Schema.Array(PurgeForgottenEngine) }),
      )(purge.result);
      expect(forgottenEngines).toHaveLength(1);
      expect(forgottenEngines[0]).toMatchObject({
        engine: claim.engine,
        endpoint: claim.endpoint,
        appRoots: [appRoot],
      });
      expect(forgottenEngines[0]?.resources).toContain(cache.name);
    }),
);

liveIdentityTest(
  "explicit provider destroy forgets foreign retained inventory without removing volumes (#2862)",
  { id: "forget-inventory", cache: true },
  ({ scenario, workspace, proxy, cache }) =>
    Effect.gen(function* () {
      if (cache === undefined) throw new Error("Expected an isolated cache fixture");
      const retainedCache = yield* cache.identity;
      yield* accepted(scenario, ["destroy", "--yes"]);
      expect(yield* cache.identity).toEqual(retainedCache);
      const before = ids(yield* workspace.observe);
      proxy.reportStorage("replacement");

      const denial = yield* refused(scenario, ["destroy", "--yes"]);
      expect(denial).toMatchObject({ details: { reason: "foreign-engine" } });
      expect(denial.remediation).toContain("lando destroy --provider=podman --keep-data --yes");
      const forget = yield* accepted(scenario, ["destroy", "--provider=podman", "--yes"]);
      const warnings = forget.warnings.filter(({ code }) => code === "LANDO_ENGINE_RECORDS_FORGOTTEN");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.context?.resources).toContain(cache.name);
      expect(ids(yield* workspace.observe)).toEqual(before);
      expect(yield* cache.identity).toEqual(retainedCache);
    }),
);

liveIdentityTest(
  "inventory-only foreign engine forget preserves a retained app data volume",
  { id: "forget-retained-data" },
  ({ scenario, workspace, proxy, request, name }) =>
    Effect.gen(function* () {
      yield* accepted(scenario, ["destroy", "--keep-data", "--yes"]);
      const retained = ids(yield* workspace.observe);
      const volume = `${name}-data`;
      expect(retained.containers).toEqual([]);
      expect(retained.volumes).toContain(volume);
      const inspect = request({ method: "GET", path: `/volumes/${encodeURIComponent(volume)}` }).pipe(
        Effect.timeout("30 seconds"),
      );
      const VolumeInstance = Schema.fromJsonString(
        Schema.Struct({
          Name: Schema.Literal(volume),
          Labels: Schema.Struct({ "dev.lando.volume-instance": Schema.NonEmptyString }),
        }),
      );
      const before = yield* inspect;
      expect(before.status).toBe(200);
      const instance = Schema.decodeUnknownSync(VolumeInstance)(before.body);

      proxy.reportStorage("replacement");
      const denial = yield* refused(scenario, ["destroy", "--yes"]);
      expect(denial).toMatchObject({ details: { reason: "foreign-engine" } });
      const forget = yield* accepted(scenario, ["destroy", "--provider=podman", "--yes"]);
      const warnings = forget.warnings.filter(({ code }) => code === "LANDO_ENGINE_RECORDS_FORGOTTEN");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.context?.resources).toContain(volume);
      const after = yield* inspect;
      expect(after.status, `Inspect retained volume ${volume}: ${after.body}`).toBe(200);
      expect(Schema.decodeUnknownSync(VolumeInstance)(after.body)).toEqual(instance);
    }),
);

liveIdentityTest(
  "a start that recreates a recorded data volume warns instead of upgrading its data",
  { id: "recreated" },
  ({ scenario, name, workspace, request }) =>
    Effect.gen(function* () {
      const before = yield* workspace.observe;
      for (const container of before.container) {
        const removed = yield* request({
          method: "DELETE",
          path: `/containers/${encodeURIComponent(container.id)}?force=true`,
        }).pipe(Effect.timeout("30 seconds"), Effect.orDie);
        expect(removed.status).toBeGreaterThanOrEqual(200);
        expect(removed.status).toBeLessThan(300);
      }
      const volume = before.volume.find(({ id }) => id.includes(`${name}-data`));
      if (volume === undefined) throw new Error(`No ${name}-data volume in ${JSON.stringify(before)}`);
      const removedVolume = yield* request({
        method: "DELETE",
        path: `/volumes/${encodeURIComponent(volume.id)}?force=true`,
      }).pipe(Effect.timeout("30 seconds"), Effect.orDie);
      expect(removedVolume.status).toBeGreaterThanOrEqual(200);
      expect(removedVolume.status).toBeLessThan(300);

      const envelope = yield* accepted(scenario, ["start"]);
      const recreated = envelope.warnings.filter((warning) => warning.code === "LANDO_DATA_VOLUME_RECREATED");
      expect(recreated).toHaveLength(1);
      expect(recreated[0]).toMatchObject({
        context: { app: name, service: "web", volume: volume.id, target: "/data" },
      });
      expect(recreated[0]?.message).toContain("recreated without its previous contents");
      const result = Schema.decodeUnknownSync(
        Schema.Struct({ dataVersionChanges: Schema.optionalKey(Schema.Unknown) }),
      )(envelope.result);
      expect(result.dataVersionChanges).toBeUndefined();
    }),
);
