import { expect, test } from "bun:test";
import { hasSnapshotLeftovers } from "@lando/data-mover/snapshot-captures";
import { type AppCheckpointInfo, type AppliedAppPlan, planAppIdentity } from "@lando/sdk/schema";
import { AppPlanner, EventService, LandofileService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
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

test("a pre-stop checkpoint on a different recording engine blocks purge before any manifest loses protection", () =>
  withApp(async ({ applied, provider, provide, capture, list, snapshots, runtimes }) => {
    const existing = await capture();
    const before = await runtimes();
    const recording = { endpoint: "/run/test", fingerprint: "original" };
    const onEngine = (engine: typeof recording) =>
      Effect.updateService(RuntimeProviderRegistry, (registry) => ({
        ...registry,
        select: () =>
          Effect.succeed({
            ...provider,
            snapshotVolume: (spec) =>
              provider.snapshotVolume(spec).pipe(Effect.map((ref) => ({ ...ref, engine }))),
            inspectVolumeSnapshot: () => Effect.succeed({ engine, status: "present" as const }),
          }),
      }));
    const step = provide(createAppCheckpoint().pipe(onEngine(recording)));

    const result = await Effect.runPromise(
      provide(
        destroyWithCapture(applied, "pre-stop", step).pipe(
          onEngine({ ...recording, fingerprint: "other" }),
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
