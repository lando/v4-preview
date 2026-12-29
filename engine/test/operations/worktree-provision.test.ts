import { expect, test } from "bun:test";
import { join } from "node:path";
import { seedBarrierFor } from "@lando/container-runtime/seed-volume-preparation";
import { DataTransferError, ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, ServiceName } from "@lando/sdk/schema";
import {
  AppPlanner,
  BuildOrchestrator,
  DataMover,
  LandofileService,
  RuntimeProviderRegistry,
  ServiceReadiness,
  StateStore,
  UserAppResolver,
} from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { newerStateVersionError } from "@lando/state-store";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect, Layer } from "effect";
import { startSeededWorktree } from "../../src/operations/checkpoint-seed.ts";
import { clearAppDataIdentityWhenComplete } from "../../src/operations/data-identity-clear.ts";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { runEphemeralEventInvocations } from "../../src/operations/event-ephemeral-step.ts";
import { prepareLandofileEventPlan } from "../../src/operations/landofile-events.ts";
import { startApp } from "../../src/operations/start.ts";
import { describeWorktree } from "../../src/operations/worktree-observation.ts";
import { discardProvision, provisionAdvice, readProvision } from "../../src/operations/worktree-provision.ts";
import { pinWorktreeTarget } from "../../src/operations/worktree-repository.ts";
import { seedBinding } from "../../src/operations/worktree-request.ts";
import { guardWorktreeCommands } from "../../src/operations/worktree-seed-guard.ts";
import { ProjectApprovalRootPin, pinProjectApprovalRoot } from "../../src/project-approval/authorize.ts";
import * as ProcessRunner from "../../src/services/process-runner.ts";
import { makeTestStateStore, recordInterruptedPublication } from "../../src/testing/state-store.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { approveStartGate, hostStartLayer, startGate } from "./checkpoint-seed-fixture.ts";
import { emptySnapshots } from "./data-mover-support.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";
import { makeHarness, web } from "./start-progress-topology-support.ts";
import { type SourceFault, provisionVolumes } from "./worktree-provision-volumes.ts";

const fixture = (fault?: SourceFault | "transfer" | "checkout" | "hook") => {
  const stateStore = makeTestStateStore();
  const request = "a".repeat(64);
  let current = request;
  const volumes = provisionVolumes(
    fault === "transfer" || fault === "checkout" || fault === "hook" ? undefined : fault,
  );
  const { source, target, original, operations } = volumes;
  const applied = [source];
  const { layer } = makeHarness({
    ...volumes.harness,
    plannedApp: fault === "hook" ? withAuthoredProjectEvents(target, startGate) : target,
    appliedFileSyncState: "ordinary",
    stateStore,
    appliedPlans: applied,
    resolveAppliedPlan: (root) => Effect.sync(() => applied.find((plan) => plan.root === root)),
    dataMoverLayer: Layer.succeed(DataMover, {
      ...emptySnapshots,
      transfer: () =>
        Effect.gen(function* () {
          operations.push("copy");
          if (fault === "checkout") current = "b".repeat(64);
          if (fault === "transfer")
            return yield* new DataTransferError({
              message: "Interrupted copy",
              remediation: "Inspect data.",
            });
          return { accelerated: false };
        }),
    }),
    apply: (actual, options) =>
      Effect.gen(function* () {
        const seed = yield* seedBarrierFor(actual, actual.provider);
        if (seed !== undefined) {
          operations.push("prepare");
          const destination = volumes.createDestination();
          yield* options.onVolumeCreated?.(destination) ?? Effect.void;
          const receipt = yield* volumeInitialization(stateStore.service, destination).pipe(Effect.orDie);
          yield* receipt.beginRoot.pipe(Effect.orDie);
          yield* receipt.finishRoot.pipe(Effect.orDie);
          yield* seed.seed([destination]);
          applied.push(actual);
        } else {
          const first = !operations.includes("start");
          operations.push("start");
          if (first && fault !== "hook")
            return yield* new ProviderUnavailableError({
              providerId: actual.provider,
              operation: "start",
              message: "Failed first start.",
              remediation: "Try again.",
            });
        }
        return { changed: true };
      }),
  });
  const pending = readProvision(target.root);
  const create = Effect.gen(function* () {
    return yield* startSeededWorktree({
      ...(yield* pinWorktreeTarget(source.root, target.root)),
      name: target.name,
      start: true,
      source: seedBinding(source),
      request,
      verifyRequest: Effect.sync(() => current),
      pending: yield* pending,
    });
  });
  const resolved = {
    app: { kind: "user" as const, id: target.id, root: target.root },
    root: target.root,
    plan: target,
  };
  return {
    source,
    target,
    approve: approveStartGate(target).pipe(Effect.provide(layer)),
    interrupt: recordInterruptedPublication(stateStore.service, {
      key: original.coordinationKey,
      nativeName: original.nativeName,
      generation: original.generation,
    }),
    publication: readVolumePublication(stateStore.service, original.coordinationKey),
    create: create.pipe(
      Effect.provide(hostStartLayer),
      Effect.provide(layer),
      Effect.provide(ProcessRunner.layer),
      Effect.provideService(ServiceReadiness, { wait: () => Effect.void }),
      Effect.provideService(UserAppResolver, {
        current: Effect.die("No SQL seed in this fixture."),
        load: () => Effect.die("No SQL seed in this fixture."),
      }),
    ),
    pending: pending.pipe(Effect.provide(layer)),
    start: startApp({}, resolved).pipe(Effect.provide(layer)),
    keepData: destroyAppForTarget({ volumes: false }, resolved).pipe(Effect.provide(layer)),
    oneOff: Effect.flatMap(Effect.serviceOption(BuildOrchestrator), (builds) =>
      runEphemeralEventInvocations({
        plan: target,
        tool: "task",
        event: "pre-stop",
        builds,
        invocations: [{ tool: "task", service: web.name, commands: [["touch", "/data/writer"]] }],
      }),
    ).pipe(Effect.provide(layer)),
    teardown: (volumesRequested: boolean) =>
      clearAppDataIdentityWhenComplete({ root: target.root, volumesRequested }).pipe(Effect.provide(layer)),
    replace: volumes.createDestination,
    removeDestination: volumes.removeDestination,
    removeSource: () => applied.splice(0, 1),
    restoreSource: () => applied.unshift(source),
    operations,
  };
};

test("a trusted worktree pre-start runs in the seeded checkout and retries without copying", async () => {
  const { source, target, approve, pending, operations, create } = fixture("hook");
  await Effect.runPromise(approve);
  const pin = await pinProjectApprovalRoot(source.root);
  const run = create.pipe(Effect.provideService(ProjectApprovalRootPin, pin));
  expect(await Effect.runPromise(Effect.flip(run))).toMatchObject({
    reason: "seed-failed",
    cause: { _tag: "LandofileEventStepFailedError", exitCode: 73 },
  });
  expect(await Effect.runPromise(pending)).toMatchObject({ phase: "seeded" });
  await Bun.write(join(target.root, "allow-start"), "");
  await Effect.runPromise(run);
  const cwd = await Bun.file(join(target.root, "hook-cwd")).text();
  expect(cwd.trim().split(/\r?\n/)).toEqual([target.root, target.root]);
  expect(operations).toEqual(["prepare", "copy", "start"]);
  expect(await Effect.runPromise(pending)).toBeNull();
});

test("a live seed finishes an interrupted source restore before preparing or copying the target", async () => {
  const worktree = fixture();
  await Effect.runPromise(worktree.interrupt);
  expect(await Effect.runPromise(Effect.flip(worktree.create))).toMatchObject({
    cause: { operation: "start" },
  });
  expect(worktree.operations).toEqual(["recover", "prepare", "copy", "start"]);
  expect(await Effect.runPromise(worktree.publication)).toBeNull();
});

test("without an interrupted restore a running source is suspended only for the copy", async () => {
  const worktree = fixture("held");
  await Effect.runPromise(Effect.flip(worktree.create));
  expect(worktree.operations).toEqual(["prepare", "suspend", "copy", "resume", "start"]);
});

test.each(["held", "recovery"] as const)(
  "an interrupted live source that cannot be settled leaves the target staged (%s)",
  async (fault) => {
    const worktree = fixture(fault);
    await Effect.runPromise(worktree.interrupt);
    const failure = await Effect.runPromise(Effect.flip(worktree.create));
    expect(worktree.operations).toEqual(fault === "held" ? [] : ["recover"]);
    expect(failure).toMatchObject({
      _tag: "AppWorktreeError",
      cause: { _tag: "VolumeOperationError", operation: "finishInterruptedRestore", store: "shop-data" },
    });
    if (fault === "held") expect(failure).toMatchObject({ cause: { inUseBy: [web.name] } });
    expect(await Effect.runPromise(worktree.publication)).not.toBeNull();
    expect(await Effect.runPromise(worktree.pending)).toMatchObject({ phase: "staged" });
  },
);

test("a live seed never attempts recovery without proof of source ownership", async () => {
  const worktree = fixture("unproven");
  await Effect.runPromise(worktree.interrupt);
  expect(await Effect.runPromise(Effect.flip(worktree.create))).toMatchObject({
    reason: "source-volume-unproven",
  });
  expect(worktree.operations).toEqual([]);
  expect(await Effect.runPromise(worktree.publication)).not.toBeNull();
  expect(await Effect.runPromise(worktree.pending)).toMatchObject({ phase: "staged" });
});

test("an exact retry after a failed start launches the proven generation without recopying", async () => {
  const worktree = fixture();
  worktree.removeSource();
  expect(await Effect.runPromise(Effect.flip(worktree.create))).toMatchObject({
    reason: "source-not-applied",
  });
  expect(await Effect.runPromise(worktree.pending)).toMatchObject({ phase: "staged" });
  expect(worktree.operations).toEqual([]);
  worktree.restoreSource();
  expect(await Effect.runPromise(Effect.flip(worktree.create))).toMatchObject({
    cause: { operation: "start" },
  });
  expect(worktree.operations).toEqual(["prepare", "copy", "start"]);
  expect(await Effect.runPromise(worktree.pending)).toMatchObject({ phase: "seeded" });
  await Effect.runPromise(worktree.interrupt);
  await Effect.runPromise(worktree.create);
  expect(worktree.operations).toEqual(["prepare", "copy", "start", "start"]);
  expect(await Effect.runPromise(worktree.publication)).not.toBeNull();
  expect(await Effect.runPromise(worktree.pending)).toBeNull();
});

test("a checkout changed during copy cannot launch or replay the completed seed", async () => {
  const worktree = fixture("checkout");
  const retry = Effect.flip(worktree.create);
  expect(await Effect.runPromise(retry)).toMatchObject({ reason: "provision-changed" });
  expect(await Effect.runPromise(worktree.pending)).toMatchObject({ phase: "seeded" });
  expect(await Effect.runPromise(retry)).toMatchObject({ reason: "provision-changed" });
  expect(worktree.operations).toEqual(["prepare", "copy"]);
});

test("a replaced generation cannot resume a failed start", async () => {
  const worktree = fixture();
  await Effect.runPromise(Effect.flip(worktree.create));
  worktree.replace();
  expect((await Effect.runPromise(Effect.flip(worktree.create))).remediation).toBe(provisionAdvice.seeded);
  expect(worktree.operations).toEqual(["prepare", "copy", "start"]);
  expect(await Effect.runPromise(worktree.pending)).toMatchObject({ phase: "seeded" });
});

test("failed imports stay fenced on retry and ordinary activation across retained teardown", async () => {
  const worktree = fixture("transfer");
  expect(await Effect.runPromise(Effect.flip(worktree.create))).toMatchObject({
    cause: { cause: { _tag: "DataTransferError" } },
  });
  expect(await Effect.runPromise(worktree.pending)).toMatchObject({ phase: "writing" });
  await Effect.runPromise(Effect.flip(worktree.create));
  const blocked = { operation: "activate-worktree" };
  expect(await Effect.runPromise(Effect.flip(worktree.start))).toMatchObject(blocked);
  await Effect.runPromise(worktree.keepData);
  expect(await Effect.runPromise(worktree.pending)).toMatchObject({ phase: "writing" });
  expect(await Effect.runPromise(Effect.flip(worktree.start))).toMatchObject(blocked);
  expect(await Effect.runPromise(Effect.flip(worktree.oneOff))).toMatchObject(blocked);
  expect(await Effect.runPromise(worktree.teardown(true))).toBe(false);
  expect(worktree.operations).toEqual(["prepare", "copy"]);
  worktree.removeDestination();
  expect(await Effect.runPromise(worktree.teardown(true))).toBe(true);
  expect(await Effect.runPromise(worktree.pending)).toBeNull();
});

test("newer-version worktree-provision errors retain cause and upgrade remediation across wrappers", async () => {
  const { target } = fixture();
  const newer = newerStateVersionError({
    operation: "get",
    path: "/state/worktree-provision/test.json",
    storedVersion: 999,
    supportedVersion: 1,
    writtenBy: "9.0.0",
  });
  const failingStore: StateStore["Service"] = {
    ...makeTestStateStore().service,
    open: () => Effect.fail(newer),
  };
  const discardFailure = await Effect.runPromise(
    discardProvision(target.root).pipe(Effect.provideService(StateStore, failingStore), Effect.flip),
  );
  expect(discardFailure.cause).toBe(newer);
  expect(discardFailure.remediation).toBe(newer.remediation);

  const described = await Effect.runPromise(
    describeWorktree(
      {
        path: target.root,
        head: "a".repeat(40),
        main: false,
        locked: false,
        prunable: false,
      },
      {
        dataRoot: undefined,
        providerIds: [],
        snapshots: [],
        appliedPlans: [],
        confirmedProviderIds: [],
        idleProviderIds: [],
        newerVersionIssues: [],
        appliedStateErrors: [],
        ownershipErrors: new Map(),
        unobservedHoldingsFailures: [],
        recordedOwnershipFailures: [],
        dataRootError: undefined,
        listError: undefined,
      },
    ).pipe(Effect.provideService(StateStore, failingStore)),
  );
  expect(described.provisioning).toEqual({ phase: "unknown", remediation: newer.remediation });

  const guarded = guardWorktreeCommands(
    {
      ...({} as Parameters<typeof guardWorktreeCommands>[0]),
      exec: () => Effect.die("exec must not run"),
    },
    target,
    {
      store: failingStore,
      registry: { ...({} as Parameters<typeof guardWorktreeCommands>[2]["registry"]) },
    },
  );
  const execFailure = await Effect.runPromise(
    guarded
      .exec({ app: target.id, service: ServiceName.make("web"), plan: target }, { command: ["true"] })
      .pipe(Effect.flip),
  );
  expect(execFailure.cause).toBeInstanceOf(StateStoreError);
  expect(execFailure.cause).toBe(newer);
  expect(execFailure.remediation).toBe(newer.remediation);

  const withHook = withAuthoredProjectEvents(target, {
    "pre-destroy": [{ cmd: "echo hi", service: ":host" }],
  });
  const { resolved } = await Effect.runPromise(
    prepareLandofileEventPlan(
      {
        app: { kind: "user", id: target.id, root: target.root },
        root: AbsolutePath.make(target.root),
        plan: withHook,
        landofile: literalTestLandofile({ name: target.name }, target.root),
      },
      "destroy",
    ).pipe(
      Effect.provideService(StateStore, failingStore),
      Effect.provideService(RuntimeProviderRegistry, makeTestRuntimeProviderRegistry()),
      Effect.provideService(LandofileService, { discover: Effect.die("unused") }),
      Effect.provideService(AppPlanner, { plan: () => Effect.die("unused") }),
    ),
  );
  expect(resolved.skip?.remediation).toBe(newer.remediation);
});
