import { expect, test } from "bun:test";
import { AbsolutePath, AppId, type VolumeIdentity, planAppIdentity, planDataId } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect } from "effect";
import { withPlanVolumeCoordination } from "../../src/lifecycle/volume-coordination.ts";
import { createAppCheckpoint, restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { withCheckpointOwnerLock } from "../../src/operations/checkpoint-context.ts";
import { withinEventInvocation } from "../../src/operations/event-invocation.ts";
import { advanceProvision, discardProvision } from "../../src/operations/worktree-provision.ts";
import { seedBinding } from "../../src/operations/worktree-request.ts";
import {
  guardWorktreeCommands,
  seedProof,
  withSeedLaunch,
} from "../../src/operations/worktree-seed-guard.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { beta, storeA, storeB } from "./checkpoint-plan-fixture.ts";

type App = Parameters<Parameters<typeof withApp>[0]>[0];

const changes = [
  "missing record",
  "staged",
  "writing",
  "request",
  "proof",
  "applied binding",
  "owner",
  "generation",
  "missing volume",
  "claim",
  "missing receipt",
  "no lock",
  "other app",
  "other checkpoint command",
  "other command",
  "no event",
  "pre-import",
] as const;

// Only B was seeded. A filtered checkpoint of A still depends on B's launch evidence.
const checkpointEvent = (app: App, change?: (typeof changes)[number] | "postgres") => {
  const { applied: plan, provider, provide } = app;
  const owner = planAppIdentity(plan);
  const binding = seedBinding(plan);
  const intent = { appRoot: plan.root, name: plan.name, request: binding, source: binding, target: binding };
  const capture = Effect.gen(function* () {
    const stateStore = yield* StateStore;
    const registry = yield* RuntimeProviderRegistry;
    const { identity } = yield* provider.locateVolume({ app: planDataId(plan), store: storeB, scope: "app" });
    if (identity === undefined) return yield* Effect.die("No seeded volume.");
    const initialize = Effect.fnUntraced(function* (volume: VolumeIdentity, operationId: string) {
      const receipt = yield* volumeInitialization(stateStore, volume);
      yield* receipt.recordCreation;
      yield* receipt.skipRoot;
      yield* receipt.begin(operationId);
      yield* receipt.finish({ operationId, outcome: "seeded" });
      return receipt;
    });
    const receipt = yield* initialize(identity, "copy");
    const coordinate = { plan, stateStore, provider };
    const { proof } = yield* withPlanVolumeCoordination({
      ...coordinate,
      body: () => seedProof(plan, [storeB], { phase: "writing" }),
    });
    const pending = change === "request" ? { ...intent, request: "f".repeat(64) } : intent;
    yield* advanceProvision(pending, { operation: "stage" });
    if (change !== "staged") yield* advanceProvision(pending, { operation: "begin" });
    if (change !== "staged" && change !== "writing" && change !== "pre-import")
      yield* advanceProvision(pending, {
        operation: "seeded",
        proof: change === "proof" ? { ...proof, digest: "e".repeat(64) } : proof,
      });
    if (change === "missing record") yield* discardProvision(plan.root);
    const event = Effect.gen(function* () {
      const current = {
        ...identity,
        ...(change === "generation" ? { generation: crypto.randomUUID() } : {}),
        ...(change === "owner" ? { ownerRoot: AbsolutePath.make(`${plan.root}-other`) } : {}),
      };
      if (
        change === "claim" ||
        change === "generation" ||
        change === "owner" ||
        change === "missing receipt"
      ) {
        yield* receipt.retire;
        if (change !== "missing receipt")
          yield* initialize(current, change === "claim" ? "replacement" : "copy");
      }
      const observed: typeof provider = {
        ...guardWorktreeCommands(provider, plan, { store: stateStore, registry }),
        locateVolume: (ref, options) => {
          if (ref.store !== storeB || !options?.metadataOnly) return provider.locateVolume(ref, options);
          const { coordinationKey, nativeName } = identity;
          if (change === "missing volume")
            return Effect.succeed({ coordinationKey, nativeName, presence: "absent" as const });
          if (change === "owner" || change === "generation")
            return Effect.succeed({
              coordinationKey,
              nativeName,
              identity: current,
              presence: "present" as const,
            });
          return provider.locateVolume(ref, options);
        },
      };
      const step = createAppCheckpoint({ stores: [change === "postgres" ? storeB : storeA] });
      const frame = {
        app: change === "other app" ? AppId.make("other") : plan.id,
        event: "pre-start" as const,
        file: ".lando.yml",
        command:
          change === "other command"
            ? "app:info"
            : change === "other checkpoint command"
              ? "app:checkpoint:restore"
              : "app:checkpoint:create",
      };
      const run = Effect.gen(function* () {
        const captured = yield* change === "no event" ? step : withinEventInvocation(frame, step);
        if (change === "postgres")
          yield* withinEventInvocation(
            { ...frame, command: "app:checkpoint:restore" },
            restoreAppCheckpoint({ reference: captured.id }),
          );
        return captured;
      });
      return yield* withSeedLaunch(
        change === "pre-import"
          ? { plan, proof, fresh: new Set([storeB]) }
          : { plan, proof, phase: "seeded", intent },
        run.pipe(
          Effect.provideService(RuntimeProviderRegistry, {
            ...registry,
            resolveAppliedPlan: () =>
              Effect.succeed(change === "applied binding" ? { ...plan, name: "renamed" } : plan),
            select: () => Effect.succeed(observed),
          }),
        ),
      );
    });
    return yield* change === "no lock"
      ? event
      : withPlanVolumeCoordination({ ...coordinate, body: () => event });
  });
  return provide(withCheckpointOwnerLock(owner, capture));
};

test("a checkpoint event can select an unseeded store without treating it as seeded", () =>
  withApp(async (app) => {
    const result = await Effect.runPromise(checkpointEvent(app));
    expect(result.members.map(({ store }) => store)).toEqual([storeA]);
    expect(app.exports).toEqual([{ store: storeA, running: [beta] }]);
  }));

test("verified PostgreSQL events can capture, check the running server and restore with recovery", () =>
  withApp(async (app) => {
    await Effect.runPromise(checkpointEvent(app, "postgres"));
    expect((await app.list()).checkpoints.map(({ recoveryReason }) => recoveryReason).sort()).toEqual([
      "manual",
      "pre-restore",
    ]);
    expect((await app.snapshots()).map(({ metadata }) => metadata?.version)).toEqual(["16.4", "16.4"]);
  }, "postgres"));

test.each(changes)("a filtered checkpoint event refuses invalid launch evidence: %s", (change) =>
  withApp(async (app) => {
    const result = await Effect.runPromise(Effect.result(checkpointEvent(app, change)));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderUnavailableError", operation: "activate-worktree" },
    });
    expect(app.exports).toEqual([]);
  }),
);
