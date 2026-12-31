import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppliedAppPlan,
  PortablePath,
  type VolumeIdentity,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider, makeServicePlanFixture } from "@lando/sdk/test";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect, Stream } from "effect";
import { withPlanVolumeCoordination } from "../../src/lifecycle/volume-coordination.ts";
import { advanceProvision, provisionAdvice, readProvision } from "../../src/operations/worktree-provision.ts";
import { seedBinding } from "../../src/operations/worktree-request.ts";
import {
  requireWorktreeLaunch,
  seedProof,
  withSeedLaunch,
} from "../../src/operations/worktree-seed-guard.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { errorFields, plan, registryLayer, target } from "./fixtures/error-registry.ts";

const blocked = (phase: "staged" | "writing" | "seeded") => ({
  _tag: "Failure",
  failure: {
    _tag: "ProviderUnavailableError",
    operation: "activate-worktree",
    remediation: provisionAdvice[phase],
  },
});

test("a running service left by interrupted logical seeding admits neither exec nor mount borrowers", async () => {
  const stateStore = makeTestStateStore().service;
  const digest = "a".repeat(64);
  const seed = { appRoot: plan.root, name: plan.name, request: digest, source: digest, target: digest };
  const calls: string[] = [];
  const command = { command: ["client"] };
  const layer = registryLayer(
    {
      ...TestRuntimeProvider,
      execStream: () => {
        calls.push("client");
        return Stream.make({ exitCode: 0 });
      },
      run: () => {
        calls.push("helper");
        return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
      },
      logs: () => Stream.make({ service: target.service, stream: "stdout", line: "ready" }),
    },
    { stateStore },
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      const provider = yield* registry.select(plan);
      const execute = Stream.runDrain(provider.execStream({ ...target, plan }, command));
      yield* advanceProvision({ ...seed, target: null }, { operation: "stage" });
      expect(yield* Effect.result(execute)).toMatchObject(blocked("staged"));
      yield* advanceProvision(seed, { operation: "bind" });
      yield* advanceProvision(seed, { operation: "begin" });
      yield* withSeedLaunch({ plan, fresh: new Set(["db"]), proof: { stores: ["db"], digest } }, execute);
      expect(yield* Effect.result(execute)).toMatchObject(blocked("writing"));
      expect(yield* Effect.result(provider.exec(target, command))).toMatchObject(blocked("writing"));
      const helper = provider.run({
        ...command,
        image: "sqlite",
        mountsFrom: { containerId: "db", readOnly: false },
      });
      expect(yield* Effect.result(helper)).toMatchObject(blocked("writing"));
      const lines = yield* Stream.runCollect(provider.logs(target, { follow: false }));
      expect(lines).toHaveLength(1);
      expect(calls).toEqual(["client"]);
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(StateStore, stateStore)),
  );
});

const seededCommands = async () => {
  const stateStore = makeTestStateStore().service;
  const selected = ["files", "data"];
  const names = [...selected, "unseeded"];
  const web = makeServicePlanFixture({
    mounts: names.map((store) => ({
      type: "volume",
      store,
      target: PortablePath.make(`/${store}`),
      readOnly: false,
      origin: "service",
    })),
  });
  const app = {
    ...plan,
    services: { [web.name]: web },
    stores: names.map((name) => ({ name, kind: "data" as const, scope: "app" as const })),
  };
  const binding = seedBinding(app);
  const intent = { appRoot: app.root, name: app.name, request: binding, source: binding, target: binding };
  const observed: {
    applied: AppliedAppPlan | undefined;
    absent?: string;
    unavailable?: string;
    filesGeneration: string;
  } = { applied: appliedPlanRecord(app), filesGeneration: crypto.randomUUID() };
  const generation = crypto.randomUUID();
  const identity = (store: string): VolumeIdentity => ({
    nativeName: store,
    ownerRoot: app.root,
    coordinationKey: `engine/${store}`,
    generation: store === "files" ? observed.filesGeneration : generation,
    origin: "created",
  });
  const calls: string[] = [];
  const runtime = {
    ...TestRuntimeProvider,
    locateVolume: ({ store }) => {
      const volume = identity(store);
      if (store === observed.unavailable) return Effect.fail(new ProviderUnavailableError(errorFields));
      if (store === observed.absent)
        return Effect.succeed({
          coordinationKey: volume.coordinationKey,
          nativeName: store,
          presence: "absent" as const,
        });
      return Effect.succeed({ ...volume, presence: "present" as const, identity: volume });
    },
    exec: () => {
      calls.push("exec");
      return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
    },
    execStream: () => {
      calls.push("stream");
      return Stream.make({ exitCode: 0 });
    },
  } satisfies typeof TestRuntimeProvider;
  const initialize = Effect.fnUntraced(function* (name: string, change?: "claim" | "undecided") {
    const receipt = yield* volumeInitialization(stateStore, identity(name));
    yield* receipt.recordCreation;
    yield* change === "undecided" ? receipt.deferRoot : receipt.skipRoot;
    const operationId = change === "claim" ? "another-copy" : `copy-${name}`;
    yield* receipt.begin(operationId);
    return yield* receipt.finish({ operationId, outcome: "seeded" });
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* advanceProvision(intent, { operation: "stage" });
      yield* advanceProvision(intent, { operation: "begin" });
      yield* Effect.forEach(selected, (name) => initialize(name));
      const { proof } = yield* withPlanVolumeCoordination({
        plan: app,
        stateStore,
        provider: runtime,
        body: () => seedProof(app, selected, { phase: "writing" }),
      });
      yield* advanceProvision(intent, { operation: "seeded", proof });
    }).pipe(Effect.provideService(StateStore, stateStore)),
  );

  // As in a nested CLI or proxy worker, only durable state crosses the runtime boundary.
  const layer = registryLayer(runtime, {
    stateStore,
    contribution: { readAppliedPlanStrict: () => Effect.succeed(observed.applied) },
  });
  const run = (kind: "stream" | "exec") =>
    Effect.gen(function* () {
      const provider = yield* (yield* RuntimeProviderRegistry).select(app);
      const command = { command: ["client"] };
      if (kind === "stream") yield* Stream.runDrain(provider.execStream({ ...target, plan: app }, command));
      else yield* provider.exec(target, command);
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(StateStore, stateStore));
  return {
    app,
    web,
    observed,
    calls,
    exec: run("exec"),
    stream: run("stream"),
    pending: readProvision(app.root).pipe(Effect.provideService(StateStore, stateStore)),
    launch: requireWorktreeLaunch(app).pipe(Effect.provideService(StateStore, stateStore)),
    receipt: (name: string) => volumeInitialization(stateStore, identity(name)),
    initialize,
  };
};

test("a completed seed records only its sorted physical stores and still fences ordinary startup", async () => {
  const { pending, launch } = await seededCommands();
  expect((await Effect.runPromise(pending))?.proof?.stores).toEqual(["data", "files"]);
  expect(await Effect.runPromise(Effect.result(launch))).toMatchObject(blocked("seeded"));
});

test.each(["fresh", "uninitialized", "undecided", "absent", "unreadable", "unrecorded"] as const)(
  "nested exec ignores a store outside the seed when it is %s",
  async (change) => {
    const { observed, receipt, exec, stream, calls } = await seededCommands();
    const unrelated = await Effect.runPromise(receipt("unseeded"));
    if (change === "fresh" || change === "uninitialized" || change === "undecided") {
      expect(await Effect.runPromise(unrelated.recordCreation)).toBe(true);
      if (change === "fresh") expect(await Effect.runPromise(unrelated.skipRoot)).toBe(true);
      if (change === "undecided") expect(await Effect.runPromise(unrelated.deferRoot)).toBe(true);
    }
    if (change === "absent") observed.absent = "unseeded";
    if (change === "unreadable") observed.unavailable = "unseeded";
    await Effect.runPromise(stream);
    await Effect.runPromise(exec);
    expect(calls).toEqual(["stream", "exec"]);
  },
);

test.each([
  "absent",
  "unreadable",
  "undecided",
  "claim",
  "generation",
  "unapplied",
  "foreign",
  "rebound",
] as const)(
  "nested exec refuses a seeded app with %s evidence and keeps startup retry advice",
  async (change) => {
    const { app, web, observed, receipt, initialize, exec, stream, calls } = await seededCommands();
    switch (change) {
      case "absent":
        observed.absent = "data";
        break;
      case "unreadable":
        observed.unavailable = "files";
        break;
      case "undecided":
      case "claim": {
        const files = await Effect.runPromise(receipt("files"));
        await Effect.runPromise(files.retire);
        expect(await Effect.runPromise(initialize("files", change))).toBe(true);
        break;
      }
      case "generation":
        observed.filesGeneration = crypto.randomUUID();
        expect(await Effect.runPromise(Effect.result(exec))).toMatchObject(blocked("seeded"));
        expect(await Effect.runPromise(initialize("files"))).toBe(true);
        break;
      case "unapplied":
        observed.applied = undefined;
        break;
      case "foreign":
        observed.applied = appliedPlanRecord({ ...app, root: AbsolutePath.make("/other") });
        break;
      case "rebound":
        observed.applied = appliedPlanRecord({ ...app, services: { [web.name]: { ...web, mounts: [] } } });
        break;
      default:
        return change satisfies never;
    }
    expect(await Effect.runPromise(Effect.result(exec))).toMatchObject(blocked("seeded"));
    expect(await Effect.runPromise(Effect.result(stream))).toMatchObject(blocked("seeded"));
    expect(calls).toEqual([]);
  },
);
