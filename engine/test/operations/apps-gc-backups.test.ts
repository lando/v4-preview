import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { listCheckpoints, publishCheckpoint } from "@lando/data-mover/checkpoints";
import { AppId } from "@lando/sdk/schema";
import { EventService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import {
  EngineRecords,
  type EngineRecordsObservation,
  type RootRecordEvidence,
} from "../../src/providers/engine-records.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { byTag } from "./destroy-progress-topology-support.ts";
import { appliedRoot, withBackup } from "./missing-root-backup-fixture.ts";

const currentApp = AppId.make("renamed");

test("a folder restored by pre-destroy keeps its backups and cancels the scoped approval", () =>
  withBackup((f) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const published = yield* publishCheckpoint(f.checkpoint);
        const recovery = (yield* prepareAppsGc()).report.candidates[0]?.recovery;
        if (!recovery) throw new Error("Missing recovery inventory");
        const prepared = yield* prepareAppsGc({}, { prune: true, approved: [recovery.approval] });
        const events = yield* EventService;
        const result = yield* prepared.prune.pipe(
          Effect.provideService(EventService, {
            ...events,
            publish: (event) =>
              events
                .publish(event)
                .pipe(
                  Effect.andThen(
                    event._tag === "pre-destroy" ? Effect.promise(() => mkdir(f.root)) : Effect.void,
                  ),
                ),
          }),
        );
        expect(result.roots).toMatchObject([{ outcome: "failed", error: { _tag: "DataTransferError" } }]);
        expect(byTag(f.events, "post-destroy")).toEqual([]);
        expect(yield* listCheckpoints(f.owner)).toEqual([published]);
        expect(yield* Effect.promise(() => Bun.file(f.archive).text())).toBe("payload");
      }).pipe(Effect.provide(f.layer)),
    ),
  ));

test.each(["idle", "foreign"])("approval removes only the host backup beside an unrelated %s plan", (state) =>
  withBackup((f) => {
    const { registry, plan, applied, providerId } = appliedRoot(f.owner, currentApp);
    return Effect.runPromise(
      Effect.gen(function* () {
        yield* publishCheckpoint(f.checkpoint);
        const candidate = (yield* prepareAppsGc()).report.candidates[0];
        if (!candidate?.recovery) throw new Error("Missing recovery inventory");
        expect(candidate).toMatchObject({ appliedState: true, runtimeObserved: false });
        if (state === "foreign") expect(candidate.foreignOnly).toBe(true);
        const prepared = yield* prepareAppsGc({}, { prune: true, approved: [candidate.recovery.approval] });
        const report = yield* prepared.prune;
        expect(report.roots).toMatchObject([{ root: f.root, outcome: "destroyed" }]);
        expect(yield* listCheckpoints(f.owner)).toEqual([]);
        expect(yield* Effect.promise(() => Bun.file(f.archive).exists())).toBe(false);
        expect(applied()).toBe(true);
        expect(byTag(f.events, "pre-destroy")).toMatchObject([{ app: { id: f.app }, evidence: "snapshots" }]);
        expect(byTag(f.events, "post-destroy")).toMatchObject([{ app: { id: f.app }, outcome: "destroyed" }]);
      }).pipe(
        Effect.provideService(EngineRecords, {
          groups: () => Effect.die("No engine cleanup"),
          forget: () => Effect.die("No foreign state retirement"),
          observe: Effect.succeed<EngineRecordsObservation>({
            snapshots: [
              {
                providerId,
                runtimeObservation: { state: state === "idle" ? "unobserved" : "running" },
                appliedPlans: [plan],
                services: [],
                volumes: [],
              },
            ],
            placement: () =>
              Effect.succeed<RootRecordEvidence>(
                state === "idle"
                  ? { kind: "unavailable", reason: "runtime", recorded: [], foreign: [] }
                  : {
                      kind: "foreign",
                      recorded: { fingerprint: "old", endpoint: "unix:///old" },
                      current: { fingerprint: "new", endpoint: "unix:///new" },
                      foreign: [],
                    },
              ),
          }),
        }),
        Effect.provideService(RuntimeProviderRegistry, registry),
        Effect.provide(f.layer),
      ),
    );
  }),
);

test.each(["unverified", "replaced", "removed"])(
  "mixed purge brackets backup and applied identities (%s)",
  (state) =>
    withBackup(async (f) => {
      const { registry, applied, providerId } = appliedRoot(f.owner, currentApp);
      let pruneRegistry = registry;
      if (state === "unverified") {
        const recorded = podmanStorage("/run/managed.sock").identity;
        const foreign = podmanStorage("/run/managed.sock", true).identity;
        const { id, digest, sizeBytes } = f.info;
        await f.writeSnapshot({
          ...f.info,
          native: { provider: providerId, id, digest, sizeBytes, format: "native", engine: recorded },
        });
        pruneRegistry = makeTestRuntimeProviderRegistry({
          base: registry,
          select: () =>
            Effect.succeed({
              ...TestRuntimeProvider,
              id: providerId,
              capabilities: { ...TestRuntimeProvider.capabilities, volumeSnapshot: "native" },
              inspectVolumeSnapshot: () => Effect.succeed({ engine: foreign, status: "present" as const }),
              listVolumeSnapshots: () => Effect.succeed([]),
            }),
        });
      }
      const report = await Effect.runPromise(
        Effect.gen(function* () {
          const prepared = yield* prepareAppsGc({ volumes: true, purgeSnapshots: true }, { prune: true });
          expect(prepared.report.candidates[0]?.recovery?.snapshots).toHaveLength(1);
          const events = yield* EventService;
          return yield* prepared.prune.pipe(
            Effect.provideService(EventService, {
              ...events,
              publish: (event) =>
                events
                  .publish(event)
                  .pipe(
                    Effect.andThen(
                      event._tag === "pre-destroy" && state === "replaced"
                        ? Effect.promise(() => writeFile(f.archive, "replacement"))
                        : Effect.void,
                    ),
                  ),
            }),
          );
        }).pipe(Effect.provideService(RuntimeProviderRegistry, pruneRegistry), Effect.provide(f.layer)),
      );
      const pre = byTag(f.events, "pre-destroy");
      const post = byTag(f.events, "post-destroy");
      if (state === "removed") {
        expect(report.roots).toMatchObject([{ outcome: "destroyed" }]);
        expect(await Bun.file(f.archive).exists()).toBe(false);
      } else {
        expect(report.roots).toMatchObject([{ outcome: "failed", error: { _tag: "DataTransferError" } }]);
        expect(await Bun.file(f.archive).text()).toBe(state === "replaced" ? "replacement" : "payload");
      }
      const identities = [currentApp, f.app].sort();
      expect(pre.map(({ app }) => app.id).sort()).toEqual(state === "unverified" ? [] : identities);
      expect(post.map(({ app }) => app.id).sort()).toEqual(state === "removed" ? identities : []);
      expect(applied()).toBe(state !== "removed");
    }),
);
