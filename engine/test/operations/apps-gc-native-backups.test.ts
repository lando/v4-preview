import { expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  APP_LABEL,
  APP_ROOT_LABEL,
  PROVIDER_LABEL,
  SNAPSHOT_ID_LABEL,
  SNAPSHOT_STORE_LABEL,
  STORE_LABEL,
  VOLUME_SNAPSHOT_LABEL,
} from "@lando/container-runtime/labels";
import { snapshotStoreIdentity } from "@lando/data-mover/snapshot-paths";
import { ProviderId } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import { readAppDataIdentity, recordAppDataIdentity } from "../../src/planner/data-identity.ts";
import { byTag } from "./destroy-progress-topology-support.ts";
import { withBackup } from "./missing-root-backup-fixture.ts";

test.each(["backup approval", "mixed approval", "mixed purge"] as const)(
  "native %s keeps backups while the recording engine is idle and succeeds after reconnection",
  (scenario) =>
    withBackup(async (f) => {
      const providerId = ProviderId.make("lando");
      const engine = { fingerprint: "recording", endpoint: "unix:///recording" };
      const { id, digest, sizeBytes, createdAt } = f.info;
      const ref = { provider: providerId, engine, id, digest, sizeBytes, format: "native" } as const;
      await unlink(f.archive);
      await f.writeSnapshot({ ...f.info, native: ref });
      const paths = await Effect.runPromise(PathsService.pipe(Effect.provide(f.layer)));
      const labels = {
        [APP_LABEL]: f.app,
        [APP_ROOT_LABEL]: f.root,
        [STORE_LABEL]: f.info.store.store,
        [PROVIDER_LABEL]: providerId,
        [SNAPSHOT_ID_LABEL]: id,
        [SNAPSHOT_STORE_LABEL]: await Effect.runPromise(snapshotStoreIdentity({ paths })),
        [VOLUME_SNAPSHOT_LABEL]: "TRUE",
      };
      let running = false;
      let present = true;
      const provider: RuntimeProviderShape = {
        ...TestRuntimeProvider,
        id: providerId,
        capabilities: { ...TestRuntimeProvider.capabilities, volumeSnapshot: "native" },
        getStatus: Effect.sync(() => ({ state: running ? ("running" as const) : ("idle" as const) })),
        ensureReady: Effect.die("Backup cleanup cannot launch an engine"),
        listVolumeSnapshots: () =>
          running
            ? Effect.succeed(present ? [{ ref, createdAt, labels }] : [])
            : Effect.die("An idle engine cannot list snapshot images"),
        inspectVolumeSnapshot: () =>
          Effect.succeed({ engine, status: present ? ("present" as const) : ("absent" as const) }),
        removeVolumeSnapshot: () =>
          Effect.sync(() => {
            present = false;
          }),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(provider),
        observeRuntime: Effect.sync(() => [
          {
            providerId,
            runtimeObservation: { state: running ? ("running" as const) : ("idle" as const) },
            appliedPlans: [],
            services: [],
            volumes: [],
          },
        ]),
      });
      await Effect.runPromise(
        Effect.gen(function* () {
          if (scenario !== "backup approval") yield* recordAppDataIdentity(f.owner, f.app);
          const listed = yield* prepareAppsGc();
          const approval = listed.report.candidates[0]?.recovery?.approval;
          if (!approval) throw new Error("Missing backup");
          const prepare =
            scenario === "mixed purge"
              ? prepareAppsGc({ volumes: true, purgeSnapshots: true }, { prune: true })
              : prepareAppsGc({}, { prune: true, approved: [approval] });
          const cold = yield* (yield* prepare).prune;
          expect(cold.roots).toMatchObject([{ outcome: "retained", confirmed: true }]);
          expect(byTag(f.events, "pre-destroy")).toEqual([]);
          expect(yield* Effect.promise(() => Bun.file(f.sidecar).exists())).toBe(true);
          const retry = yield* prepare;
          expect(retry.report.candidates[0]?.recovery?.approval).toBe(approval);
          running = true;
          const retried = yield* retry.prune;
          expect(retried.roots).toMatchObject([{ outcome: "destroyed" }]);
          expect(present).toBe(false);
          expect(yield* Effect.promise(() => Bun.file(f.sidecar).exists())).toBe(false);
          expect((yield* readAppDataIdentity(f.owner))?.name).toBe(
            scenario === "mixed approval" ? f.app : undefined,
          );
        }).pipe(Effect.provideService(RuntimeProviderRegistry, registry), Effect.provide(f.layer)),
      );
    }),
);
