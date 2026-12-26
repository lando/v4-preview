import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type DataStorePlan,
  PortablePath,
  ServiceName,
  type VolumeIdentity,
  type VolumeLocator,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { type Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { APP_LABEL, STORE_LABEL, VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import {
  type QuietVolumeHolder,
  type QuietVolumeOccupant,
  type QuietVolumeProvider,
  proveQuietVolume,
} from "../src/quiet-volume.ts";
import { STORAGE_SCOPE_LABEL } from "../src/volume-classes.ts";
import { volumeOwnershipLabels } from "../src/volume-ownership.ts";

const service = ServiceName.make("db");
const target = PortablePath.make("/var/lib/mysql");
const store: DataStorePlan = { name: "db-data", scope: "service", kind: "data" };

const stopped = {
  kind: "stopped-container",
  containerId: "db-container-1",
  imageIdentity: "sha256:image-1",
  target,
} as const;

const makePlan = (): AppPlan =>
  makeAppPlanFixture({
    services: {
      [service]: makeServicePlanFixture({
        name: service,
        mounts: [{ type: "volume", store: store.name, target, readOnly: false }],
      }),
    },
    stores: [store],
    primaryService: service,
  });

/** Run a proof and let `elapsed` pass on the test clock. */
const proveWithin = <A>(elapsed: Duration.Input, proof: Effect.Effect<A>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(proof);
      yield* TestClock.adjust(elapsed);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );

const makeFixture = (
  overrides: {
    readonly presence?: "present" | "absent";
    readonly generation?: string;
    readonly containerStatus?: ServiceRuntimeInfo["status"];
    readonly holders?: readonly QuietVolumeHolder[];
  } = {},
) => {
  const plan = makePlan();
  const owner = planAppIdentity(plan);
  const presence = overrides.presence ?? "present";
  let generation = overrides.generation ?? "gen-1";
  let containerStatus = overrides.containerStatus ?? "absent";
  let holders: readonly QuietVolumeHolder[] = overrides.holders ?? [];
  const calls: string[] = [];
  const reclaimFlags: Array<boolean | undefined> = [];

  const identity = (): VolumeIdentity => ({
    coordinationKey: `coord:${store.name}`,
    nativeName: store.name,
    generation,
    ownerRoot: owner.appRoot,
    origin: "created",
  });
  const labels = (): Record<string, string> => ({
    [APP_LABEL]: planDataId(plan),
    [STORE_LABEL]: store.name,
    [STORAGE_SCOPE_LABEL]: store.scope,
    [VOLUME_INSTANCE_LABEL]: generation,
    ...volumeOwnershipLabels(plan, store),
  });

  const observedVolume = () =>
    Effect.sync(() => {
      calls.push("observeBoundVolume");
      return {
        ref: { app: planDataId(plan), store: store.name, scope: store.scope },
        identity: identity(),
        labels: labels(),
      };
    });

  const provider: QuietVolumeProvider = {
    id: plan.provider,
    inspect: (selector) =>
      Effect.sync((): ServiceRuntimeInfo => {
        calls.push("inspect");
        if (containerStatus === "absent")
          return {
            app: selector.app,
            appRoot: owner.appRoot,
            service: selector.service,
            providerId: plan.provider,
            status: "absent",
            publications: { status: "missing" },
            mounts: { status: "missing" },
          };
        return {
          app: selector.app,
          appRoot: owner.appRoot,
          service: selector.service,
          providerId: plan.provider,
          status: containerStatus,
          containerId: stopped.containerId,
          imageIdentity: stopped.imageIdentity,
          publications: { status: "missing" },
          mounts: { status: "missing" },
        };
      }),
    locateVolume: (): Effect.Effect<VolumeLocator> =>
      Effect.sync(() => {
        calls.push("locateVolume");
        const id = identity();
        return presence === "absent"
          ? { nativeName: store.name, coordinationKey: id.coordinationKey, presence: "absent" }
          : {
              nativeName: store.name,
              coordinationKey: id.coordinationKey,
              presence: "present",
              identity: id,
              labels: labels(),
            };
      }),
    observeBoundVolume: () => observedVolume(),
    volumeHolders: (_ref, options) =>
      Effect.sync(() => {
        calls.push("volumeHolders");
        reclaimFlags.push(options?.reclaimStaleHelpers);
        return holders;
      }),
  };

  return {
    prove: (
      occupant: QuietVolumeOccupant,
      replaced: Partial<QuietVolumeProvider> = {},
      elapsed: Duration.Input = 0,
    ) =>
      proveWithin(
        elapsed,
        proveQuietVolume({
          provider: { ...provider, ...replaced },
          plan,
          service,
          store,
          expected: { coordinationKey: `coord:${store.name}`, nativeName: store.name, generation: "gen-1" },
          occupant,
          purpose: "read",
        }),
      ),
    observedVolume,
    calls,
    reclaimFlags,
    setGeneration: (next: string) => {
      generation = next;
    },
    setContainerStatus: (next: ServiceRuntimeInfo["status"]) => {
      containerStatus = next;
    },
    setHolders: (next: readonly QuietVolumeHolder[]) => {
      holders = next;
    },
  };
};

test("none occupant proves owner+generation -> occupant -> holders and reclaims stale helpers only on entry", async () => {
  const f = makeFixture();
  const proof = await f.prove({ kind: "none" });
  expect(proof.kind).toBe("quiet");
  expect(f.calls).toEqual(["locateVolume", "inspect", "volumeHolders"]);
  expect(f.reclaimFlags).toEqual([true]);

  if (proof.kind !== "quiet") throw new Error("expected quiet");
  const rechecked = await Effect.runPromise(proof.recheck);
  expect(rechecked.kind).toBe("quiet");
  expect(f.calls).toEqual([
    "locateVolume",
    "inspect",
    "volumeHolders",
    "locateVolume",
    "inspect",
    "volumeHolders",
  ]);
  expect(f.reclaimFlags).toEqual([true, undefined]);
});

test("none occupant returns absent before inspecting container or holders", async () => {
  const f = makeFixture({ presence: "absent" });
  const proof = await f.prove({ kind: "none" });
  expect(proof).toEqual({ kind: "absent" });
  expect(f.calls).toEqual(["locateVolume"]);
});

test("stopped-container occupant checks owner+generation -> occupant -> foreign holders, allowing only itself", async () => {
  const f = makeFixture({
    containerStatus: "exited",
    holders: [{ id: "db-container-1", name: "app-db-1" }],
  });
  const proof = await f.prove(stopped);
  expect(proof.kind).toBe("quiet");
  expect(f.calls).toEqual(["observeBoundVolume", "inspect", "volumeHolders"]);
  expect(f.reclaimFlags).toEqual([true]);

  if (proof.kind !== "quiet") throw new Error("expected quiet");
  f.setHolders([
    { id: "db-container-1", name: "app-db-1" },
    { id: "foreign-9", name: "stray-reader" },
  ]);
  const rechecked = await Effect.runPromise(proof.recheck);
  expect(rechecked).toEqual({
    kind: "refused",
    reason: "volume-held",
    holders: [{ id: "foreign-9", name: "stray-reader" }],
  });
  expect(f.reclaimFlags).toEqual([true, undefined]);
});

test("returns structured refusals for generation change, container drift, and observation failures", async () => {
  const f = makeFixture({ generation: "gen-2", containerStatus: "exited" });
  const genRefusal = await f.prove({ kind: "none" });
  expect(genRefusal).toEqual({
    kind: "refused",
    reason: "generation-changed",
    expected: "gen-1",
    observed: "gen-2",
  });
  expect(f.calls).toEqual(["locateVolume"]);

  f.setGeneration("gen-1");
  const presentRefusal = await f.prove({ kind: "none" });
  expect(presentRefusal).toEqual({ kind: "refused", reason: "container-present", status: "exited" });

  f.setContainerStatus("running");
  const changedRefusal = await f.prove(stopped);
  expect(changedRefusal).toEqual({
    kind: "refused",
    reason: "container-changed",
    status: "running",
    containerId: "db-container-1",
    imageIdentity: "sha256:image-1",
  });

  const error = new ProviderUnavailableError({
    providerId: TestRuntimeProvider.id,
    operation: "volumeHolders",
    message: "down",
    remediation: "retry",
  });
  f.setContainerStatus("absent");
  const failProof = await f.prove({ kind: "none" }, { volumeHolders: () => Effect.fail(error) });
  expect(failProof).toEqual({ kind: "refused", reason: "observation-failed", step: "holders", cause: error });
});

test("a volume observation that takes 5 seconds on a busy host still proves the volume quiet", async () => {
  const f = makeFixture({ containerStatus: "exited" });
  const proof = await f.prove(
    stopped,
    {
      observeBoundVolume: () => f.observedVolume().pipe(Effect.delay("5 seconds")),
    },
    "5 seconds",
  );
  expect(proof.kind).toBe("quiet");
});

test("a timed-out volume observation is asked again", async () => {
  const f = makeFixture({ containerStatus: "exited" });
  let attempts = 0;
  const proof = await f.prove(
    stopped,
    {
      observeBoundVolume: () => Effect.suspend(() => (++attempts < 3 ? Effect.never : f.observedVolume())),
    },
    "20 seconds",
  );
  expect(proof.kind).toBe("quiet");
  expect(attempts).toBe(3);
});

test.each(["volume", "container"] as const)(
  "a %s observation that never answers is refused after 30 seconds with a plain message",
  async (step) => {
    const f = makeFixture({ containerStatus: "exited" });
    const proof = await f.prove(
      stopped,
      step === "volume" ? { observeBoundVolume: () => Effect.never } : { inspect: () => Effect.never },
      "30 seconds",
    );
    expect(proof).toMatchObject({
      kind: "refused",
      reason: "observation-failed",
      step,
      cause: {
        _tag: "ProviderUnavailableError",
        message: `The container runtime did not finish reading the database ${step} within 30 seconds.`,
      },
    });
  },
);

test("what a container proved before its removal identifies a volume that carries no labels", async () => {
  const f = makeFixture();
  const before = await f.prove({ kind: "none" });
  if (before.kind !== "quiet") throw new Error("expected quiet");
  const { identity } = before;
  const unlabelled = (found: VolumeIdentity): Partial<QuietVolumeProvider> => ({
    locateVolume: () =>
      Effect.succeed({
        nativeName: found.nativeName,
        coordinationKey: found.coordinationKey,
        presence: "present",
        identity: { ...found, origin: "adopted" },
      }),
  });
  const occupant = { kind: "none", proven: identity } as const;

  expect((await f.prove(occupant, unlabelled(identity))).kind).toBe("quiet");
  expect(await f.prove({ kind: "none" }, unlabelled(identity))).toMatchObject({ reason: "unproven-volume" });
  expect((await f.prove(occupant, unlabelled({ ...identity, generation: "gen-2" }))).kind).toBe("refused");
});
