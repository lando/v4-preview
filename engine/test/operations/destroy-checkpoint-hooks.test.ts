import { expect, test } from "bun:test";
import * as DataMoverService from "@lando/data-mover/service";
import { hasSnapshotLeftovers } from "@lando/data-mover/snapshot-captures";
import {
  type AppCheckpointInfo,
  type AppliedAppPlan,
  type VolumeSnapshotInspection,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  EventService,
  LandofileService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { userAppRef } from "../../src/landofile/app-resolution.ts";
import { createAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";

const destroyWithCapture = (
  applied: AppliedAppPlan,
  event: "pre-destroy" | "pre-stop",
  capture: Effect.Effect<AppCheckpointInfo, unknown>,
) => {
  const plan = withAuthoredProjectEvents(makeExecutableAppPlanFixture(applied), {
    [event]: [{ lando: "app:checkpoint:create" }],
  });
  const landofile = literalTestLandofile({ name: plan.name, services: {} }, plan.root);
  return destroyApp(
    { providerId: plan.provider, volumes: true, purgeSnapshots: true, yes: true },
    { plan, root: plan.root, app: userAppRef(plan), landofile },
  ).pipe(
    Effect.provideService(EventCommandExecutor, {
      run: () => capture.pipe(Effect.as({ exitCode: 0, stdout: "", stderr: "" })),
    }),
    Effect.provideService(AppPlanner, { plan: () => Effect.succeed(plan) }),
    Effect.provideService(LandofileService, { discover: Effect.succeed(landofile) }),
    Effect.provide(BunFileSystem.layer),
  );
};

test.each([
  { event: "pre-destroy", existing: false, expected: 2 },
  { event: "pre-stop", existing: true, expected: 4 },
] as const)(
  "destroy --purge removes the checkpoint created by $event (existing checkpoint: $existing)",
  ({ event, existing, expected }) =>
    withApp(async ({ applied, provide, capture, list, snapshots, paths }) => {
      if (existing) await capture();

      const { result, completed } = await Effect.runPromise(
        provide(
          Effect.gen(function* () {
            const result = yield* destroyWithCapture(applied, event, provide(createAppCheckpoint()));
            const completed = yield* (yield* EventService).query("task.complete");
            return { result, completed };
          }),
        ),
      );

      expect({
        outcome: result.outcome,
        removed: result.snapshotsRemoved,
        tasks: completed.filter(({ taskId }) => taskId.endsWith("snapshots")).length,
        manifests: (await list()).checkpoints.length,
        members: (await snapshots()).map(({ checkpointRefs }) => checkpointRefs),
      }).toEqual({ outcome: "destroyed", removed: expected, tasks: 1, manifests: 0, members: [] });
      expect(
        await Effect.runPromise(hasSnapshotLeftovers({ paths }, planAppIdentity(applied).ownerKey)),
      ).toBe(false);
    }),
);

const recorded = { engine: { endpoint: "/run/test", fingerprint: "original" }, status: "present" } as const;
const onEngine = (provider: RuntimeProviderShape, inspection: VolumeSnapshotInspection) =>
  Effect.updateService(RuntimeProviderRegistry, (registry) => ({
    ...registry,
    select: () =>
      Effect.succeed({
        ...provider,
        snapshotVolume: (spec) =>
          provider.snapshotVolume(spec).pipe(Effect.map((ref) => ({ ...ref, engine: inspection.engine }))),
        inspectVolumeSnapshot: () => Effect.succeed(inspection),
        removeVolumeSnapshot: (ref) =>
          inspection.status === "absent" && ref.engine?.fingerprint === inspection.engine.fingerprint
            ? Effect.void
            : provider.removeVolumeSnapshot(ref),
      }),
  }));

test("purge retires a pre-stop checkpoint whose images have disappeared on the recording engine", () =>
  withApp(async ({ applied, provider, provide, list, snapshots }) => {
    const step = provide(createAppCheckpoint().pipe(onEngine(provider, recorded)));

    const result = await Effect.runPromise(
      provide(
        destroyWithCapture(applied, "pre-stop", step).pipe(
          Effect.provide(Layer.fresh(DataMoverService.layer)),
          onEngine(provider, { ...recorded, status: "absent" }),
        ),
      ),
    );

    expect(result).toMatchObject({ outcome: "destroyed", snapshotsRemoved: 2 });
    expect((await list()).checkpoints).toEqual([]);
    expect(await snapshots()).toEqual([]);
  }, "native"));

test("a pre-stop checkpoint on a different recording engine blocks purge before any manifest loses protection", () =>
  withApp(async ({ applied, provider, provide, capture, list, snapshots, runtimes }) => {
    const existing = await capture();
    const before = await runtimes();
    const step = provide(createAppCheckpoint().pipe(onEngine(provider, recorded)));

    const result = await Effect.runPromise(
      provide(
        destroyWithCapture(applied, "pre-stop", step).pipe(
          onEngine(provider, { ...recorded, engine: { ...recorded.engine, fingerprint: "other" } }),
          Effect.result,
        ),
      ),
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "DataTransferError", operation: "inspectVolumeSnapshot" },
    });
    const { checkpoints } = await list();
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints).toContainEqual(existing);
    const pins = new Map((await snapshots()).map(({ id, checkpointRefs }) => [id, checkpointRefs]));
    expect(pins).toEqual(
      new Map(
        checkpoints.flatMap(({ id, members }) => members.map(({ handle }) => [handle.id, [id]] as const)),
      ),
    );
    expect(await runtimes()).toEqual(before);
  }, "native"));
