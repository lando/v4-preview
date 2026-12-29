import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import {
  type ProviderRuntimeSnapshot,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
  printedDestroyCommands,
} from "@lando/sdk/test";
import { Effect } from "effect";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import { TeardownProvider } from "../../src/providers/app-placement.ts";
import { EngineRecords, type RootRecordEvidence } from "../../src/providers/engine-records.ts";
import { byTag } from "./destroy-progress-topology-support.ts";
import { appliedRoot, recordingEngine, withBackup } from "./missing-root-backup-fixture.ts";

const recorder = ProviderId.make("podman");
const recorded = { fingerprint: "old", endpoint: "unix:///old" };
const current = { fingerprint: "new", endpoint: "unix:///new" };

test.each([
  "failed scan",
  "failed inventory",
  "unobserved",
  "unclassified",
  "foreign",
  "failed rescan",
] as const)("mixed native cleanup reports holder errors (%s) and retries the same approval", (issue) =>
  withBackup(async (f) => {
    const holder = appliedRoot(f.owner, f.app);
    const images = await f.replaceArchiveWithNativeSnapshots(recorder, [f.info]);
    const failure = new ProviderUnavailableError({
      providerId: holder.providerId,
      operation: "observe",
      message: "Could not read the app holder's state.",
      remediation: "Repair the app holder's inventory.",
    });
    let fault: typeof issue | undefined;
    let running = false;
    let holderStatusFailed = false;
    const starts: ProviderId[] = [];
    const owner = await Effect.runPromise(holder.registry.select(holder.providerId));
    const appProvider: RuntimeProviderShape = {
      ...owner,
      getStatus: Effect.suspend(() => (holderStatusFailed ? Effect.fail(failure) : owner.getStatus)),
      ensureReady: Effect.sync(() => {
        starts.push(holder.providerId);
        holderStatusFailed = false;
      }),
    };
    const backupProvider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      id: recorder,
      capabilities: { ...TestRuntimeProvider.capabilities, volumeSnapshot: "native" },
      getStatus: Effect.sync(() => ({ state: running ? ("running" as const) : ("idle" as const) })),
      ensureReady: Effect.sync(() => {
        starts.push(recorder);
        running = true;
      }),
      listVolumeSnapshots: () => Effect.succeed([...images.values()]),
      inspectVolumeSnapshot: (ref) =>
        Effect.succeed({
          engine: recordingEngine,
          status: images.has(ref.id) ? ("present" as const) : ("absent" as const),
        }),
      removeVolumeSnapshot: (ref) =>
        Effect.sync(() => {
          images.delete(ref.id);
        }),
    };
    const observeRuntime = Effect.sync((): readonly ProviderRuntimeSnapshot[] => [
      {
        providerId: holder.providerId,
        runtimeObservation: { state: fault === "unobserved" ? "unobserved" : "running" },
        appliedPlans: holder.applied() ? [holder.plan] : [],
        services: [],
        volumes: [],
      },
      {
        providerId: recorder,
        runtimeObservation: { state: running ? "running" : "idle" },
        appliedPlans: [],
        services: [],
        volumes: [],
      },
    ]);
    const registry = makeTestRuntimeProviderRegistry({
      base: holder.registry,
      list: Effect.succeed([holder.providerId, recorder]),
      select: (target) => Effect.succeed(target === recorder ? backupProvider : appProvider),
      appliedStateInventory: (id) =>
        id === holder.providerId && fault === "failed inventory"
          ? Effect.fail(failure)
          : Effect.succeed({
              plans: id === holder.providerId && holder.applied() ? [holder.plan] : [],
              unreadable: [],
            }),
      observeRuntime,
    });
    const placement = (): RootRecordEvidence => {
      if (fault === "foreign") return { kind: "foreign", recorded, current, foreign: [] };
      if (fault === "unclassified")
        return { kind: "unavailable", reason: "identity", recorded: [recorded], foreign: [] };
      return { kind: "observed", foreign: [] };
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const approval = (yield* prepareAppsGc()).report.candidates[0]?.recovery?.approval;
        if (!approval) throw new Error("Missing backup");
        const prepare = prepareAppsGc({ yes: true, volumes: true }, { prune: true, approved: [approval] });
        const prepared = yield* prepare;
        fault = issue;
        const report = yield* prepared.prune;
        expect(starts).toEqual(issue === "failed rescan" ? [recorder] : []);
        expect(holder.applied()).toBe(true);
        expect(images.has(f.info.id)).toBe(true);
        expect(byTag(f.events, "pre-destroy")).toEqual([]);
        expect(byTag(f.events, "post-destroy")).toEqual([]);
        const root = report.roots[0];
        if (issue === "foreign") {
          expect(root?.outcome).toBe("retained");
          expect(root?.reason).toContain(recorded.endpoint);
          expect(root?.reason).toContain(current.endpoint);
          expect(printedDestroyCommands(root?.reason ?? "")).toEqual([
            `\`lando destroy --root ${f.root} --provider=${holder.providerId} --keep-data --yes\``,
          ]);
        } else if (issue === "unclassified" || issue === "unobserved") {
          expect(root?.outcome).toBe("retained");
          expect(root?.reason).toContain(`on ${holder.providerId}`);
          expect(root?.reason).toContain("lando apps:gc --prune");
          expect(root?.reason).not.toContain("lando destroy");
        } else {
          expect(report.scans.find((scan) => scan.providerId === holder.providerId)?.errorTag).toBe(
            failure._tag,
          );
          expect(root).toMatchObject({
            outcome: "failed",
            error: { _tag: "AppResolveError", message: failure.message, remediation: failure.remediation },
          });
        }
        fault = undefined;
        const retry = yield* prepare;
        expect(retry.report.candidates[0]?.recovery?.approval).toBe(approval);
        // Only the applied plan independently authorizes repair after a failed status check.
        holderStatusFailed = true;
        expect((yield* retry.prune).roots).toMatchObject([{ outcome: "destroyed" }]);
        expect(starts).toEqual(
          issue === "failed rescan" ? [recorder, holder.providerId] : [holder.providerId, recorder],
        );
        expect(holder.applied()).toBe(false);
        expect(images.size).toBe(0);
        expect(yield* Effect.promise(() => Bun.file(f.sidecar).exists())).toBe(false);
      }).pipe(
        Effect.provideService(EngineRecords, {
          groups: () => Effect.succeed(undefined),
          forget: () => Effect.die("Foreign holdings cannot be forgotten by GC"),
          observe: Effect.gen(function* () {
            const selected = yield* TeardownProvider;
            if (
              selected === holder.providerId &&
              (fault === "failed scan" || (running && fault === "failed rescan"))
            )
              return yield* failure;
            return { snapshots: yield* observeRuntime, placement: () => Effect.sync(placement) };
          }),
        }),
        Effect.provideService(RuntimeProviderRegistry, registry),
        Effect.provide(f.layer),
      ),
    );
  }),
);
