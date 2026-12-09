import { describe, expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type VolumeRestoreSpec,
} from "@lando/sdk/schema";
import type { VolumeArchiveImportSpec } from "@lando/sdk/services";
import { Cause, DateTime, Effect, Exit, Option, Stream } from "effect";
import type { ProviderDataPlane } from "../src/data-plane.ts";
import { type ResolvedProviderOpsInput, makeResolvedProviderOps } from "../src/runtime-provider.ts";

const app = AppId.make("app");
const service = ServiceName.make("web");
const target = { app, service };
const command = { command: ["true"] };
const plan = {
  id: app,
  name: "App",
  slug: "app",
  root: AbsolutePath.make("/tmp/app"),
  provider: ProviderId.make("test"),
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  metadata: { resolvedAt: DateTime.makeUnsafe("2026-09-06T00:00:00Z"), source: "test", runtime: 4 },
  extensions: {},
} satisfies AppPlan;
const ctx = { providerId: "test", remediation: "Run doctor.", env: {} } as const;

const noPlanError = (missingApp: AppId, operation: string) =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation,
    message: `No applied plan is available for app ${missingApp}.`,
    remediation: ctx.remediation,
  });

interface Call {
  readonly name: string;
  readonly args: readonly unknown[];
}

const makeService = (calls: Call[]): ResolvedProviderOpsInput["service"] => ({
  restart: (resolvedPlan, selector) => {
    calls.push({ name: "restart", args: [resolvedPlan, selector] });
    return Effect.void;
  },
  waitForExit: (resolvedPlan, selector, options) => {
    calls.push({ name: "waitForExit", args: [resolvedPlan, selector, options] });
    return Effect.succeed({ exitCode: 7 });
  },
  exec: (resolvedPlan, selector, spec) => {
    calls.push({ name: "exec", args: [resolvedPlan, selector, spec] });
    return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
  },
  execStream: (resolvedPlan, selector, spec) => {
    calls.push({ name: "execStream", args: [resolvedPlan, selector, spec] });
    return Stream.make({ exitCode: 0 });
  },
  inspect: (resolvedPlan, selector) => {
    calls.push({ name: "inspect", args: [resolvedPlan, selector] });
    return Effect.succeed({
      app,
      service,
      providerId: ProviderId.make("test"),
      status: "running",
      publications: { status: "unknown" as const },
    });
  },
});

const makeDataPlane = (calls: Call[]): ProviderDataPlane => ({
  volumeHolders: () => Effect.succeed([]),
  listVolumeSnapshots: () => {
    calls.push({ name: "listVolumeSnapshots", args: [] });
    return Effect.succeed([]);
  },
  locateVolume: (ref) => {
    calls.push({ name: "locateVolume", args: [ref] });
    return Effect.succeed({ coordinationKey: '["endpoint:test","data"]', nativeName: ref.store });
  },
  adoptVolume: (target) => {
    calls.push({ name: "adoptVolume", args: [target] });
    return Effect.succeed({ ref: { app: target.app, store: "actual-native-volume" }, provenance: "legacy" });
  },
  observeVolume: (target) => {
    calls.push({ name: "observeVolume", args: [target] });
    return Effect.succeed({ ref: { app: target.app, store: "actual-native-volume" }, provenance: "legacy" });
  },
  run: (spec) => {
    calls.push({ name: "run", args: [spec] });
    return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
  },
  runStream: (spec) => {
    calls.push({ name: "runStream", args: [spec] });
    return Stream.make({ exitCode: 0 });
  },
  runServiceStream: (spec) => {
    calls.push({ name: "runServiceStream", args: [spec] });
    return Stream.make({ exitCode: 0 });
  },
  snapshotVolume: (spec) => {
    calls.push({ name: "snapshotVolume", args: [spec] });
    return Effect.succeed({
      provider: ProviderId.make("test"),
      id: "snap",
      digest: "sha256:snap",
      sizeBytes: 1,
      format: "native" as const,
    });
  },
  restoreVolume: <E = never>(
    spec: VolumeRestoreSpec,
    options?: { readonly beforeCommit?: Effect.Effect<void, E> },
  ) => {
    calls.push({ name: "restoreVolume", args: [spec] });
    return options?.beforeCommit ?? Effect.void;
  },
  removeVolumeSnapshot: (snapshot) => {
    calls.push({ name: "removeVolumeSnapshot", args: [snapshot] });
    return Effect.void;
  },
  listVolumes: (filter) => {
    calls.push({ name: "listVolumes", args: [filter] });
    return Effect.succeed([]);
  },
  removeVolume: (ref) => {
    calls.push({ name: "removeVolume", args: [ref] });
    return Effect.void;
  },
  copyToService: (selector, spec) => {
    calls.push({ name: "copyToService", args: [selector, spec] });
    return Effect.void;
  },
  copyFromService: (selector, spec) => {
    calls.push({ name: "copyFromService", args: [selector, spec] });
    return Stream.make(new Uint8Array([1]));
  },
  exportVolume: (ref) => {
    calls.push({ name: "exportVolume", args: [ref] });
    return Stream.make(new Uint8Array([3]));
  },
  importVolume: <E, R>(spec: VolumeArchiveImportSpec<E, R>) => {
    calls.push({ name: "importVolume", args: [spec] });
    return Effect.void;
  },
  exportArtifact: (ref) => {
    calls.push({ name: "exportArtifact", args: [ref] });
    return Stream.make(new Uint8Array([2]));
  },
  importArtifact: (data) => {
    calls.push({ name: "importArtifact", args: [data] });
    return Effect.succeed({ providerId: ProviderId.make("test"), ref: "image" });
  },
});

const makeInput = (
  calls: Call[],
  resolvePlan: ResolvedProviderOpsInput["resolvePlan"] = () => Effect.succeed(plan),
  includeDataPlane = true,
): ResolvedProviderOpsInput => {
  const dataPlane = includeDataPlane ? makeDataPlane(calls) : undefined;
  return {
    ctx,
    resolvePlan,
    noPlanError,
    readAppEnvironment: () => Effect.succeed([]),
    before: () => Effect.sync(() => calls.push({ name: "before", args: [] })),
    service: makeService(calls),
    ...(dataPlane === undefined ? {} : { dataPlane }),
  };
};

describe("resolved provider operations", () => {
  test("restart checks durable state even with a supplied plan", async () => {
    const calls: Call[] = [];
    const error = noPlanError(app, "applied-state.read");
    const ops = makeResolvedProviderOps({ ...makeInput(calls), beforeMutation: () => Effect.fail(error) });
    const failure = await Effect.runPromise(ops.restart({ ...target, plan }).pipe(Effect.flip));
    expect(failure).toBe(error);
    expect(calls).toEqual([]);
  });

  test("inspect does not use the strict mutation guard", async () => {
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps({
      ...makeInput(calls),
      beforeMutation: () => Effect.fail(noPlanError(app, "applied-state.read")),
    });
    expect(await Effect.runPromise(ops.inspect({ ...target, plan }))).toMatchObject({ status: "running" });
    expect(calls.map((call) => call.name)).toEqual(["before", "inspect"]);
  });
  test("secret read-back never invokes the runtime-starting before hook", async () => {
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps(makeInput(calls));
    expect(await Effect.runPromise(ops.readAppEnvironment({ app }, {}))).toEqual([]);
    expect(calls).toEqual([]);
  });
  // destroy --purge removes snapshot images before teardown, so removal must start a stopped runtime.
  test.each([undefined, true, false])("snapshot removal honors startRuntime=%s", async (startRuntime) => {
    // Given a provider with an observable runtime ensure hook.
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps(makeInput(calls));
    const snapshot = {
      provider: "test",
      id: "snap",
      digest: "sha256:snap",
      sizeBytes: 1,
      format: "native" as const,
    };
    // When removing with the requested startup policy.
    await Effect.runPromise(
      Effect.scoped(
        ops.removeVolumeSnapshot(snapshot, startRuntime === undefined ? undefined : { startRuntime }),
      ),
    );
    // Then only the opt-out bypasses runtime startup.
    expect(calls.map((call) => call.name)).toEqual(
      startRuntime === false ? ["removeVolumeSnapshot"] : ["before", "removeVolumeSnapshot"],
    );
  });
  test("native restore forwards the caller's pre-publication check to the data plane", async () => {
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps(makeInput(calls));
    const restore: VolumeRestoreSpec = {
      snapshot: {
        provider: ProviderId.make("test"),
        id: "snap",
        digest: "sha256:snap",
        sizeBytes: 1,
        format: "native",
      },
      target: { app, store: "data" },
      expectedTargetGeneration: "00000000-0000-4000-8000-000000000001",
    };

    const exit = await Effect.runPromiseExit(
      Effect.scoped(ops.restoreVolume(restore, { beforeCommit: Effect.fail("seed claim settled") })),
    );

    expect(exit).toStrictEqual(Exit.fail("seed claim settled"));
  });
  test("lists snapshot images without invoking the runtime-starting before hook", async () => {
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps({
      ...makeInput(calls),
      before: () => Effect.die("must not start runtime"),
    });
    if (ops.listVolumeSnapshots === undefined) throw new Error("Expected snapshot listing adapter");
    expect(await Effect.runPromise(ops.listVolumeSnapshots())).toEqual([]);
    expect(calls).toEqual([{ name: "listVolumeSnapshots", args: [] }]);
  });
  test("adoption requires canonical ownership rather than falling back to plan root", async () => {
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps(makeInput(calls));
    if (!ops.adoptVolume) throw new Error("Expected volume adoption adapter");
    const result = await Effect.runPromise(
      Effect.result(ops.adoptVolume(target, PortablePath.make("/data"))),
    );
    expect(result._tag).toBe("Failure");
    expect(calls.some((call) => call.name === "adoptVolume")).toBe(false);
  });

  test("adoption passes the canonical owner and inspected container to the data plane", async () => {
    const calls: Call[] = [];
    const canonical = {
      ...plan,
      identity: { appRoot: AbsolutePath.make("/canonical/root"), ownerKey: "owner", dataName: "original" },
    };
    const input = makeInput(calls, () => Effect.succeed(canonical));
    const ops = makeResolvedProviderOps({
      ...input,
      service: {
        ...input.service,
        inspect: () =>
          Effect.succeed({
            app,
            service,
            providerId: ProviderId.make("test"),
            status: "exited",
            containerId: "observed-id",
            publications: { status: "unknown" as const },
          }),
      },
    });
    if (!ops.adoptVolume) throw new Error("Expected volume adoption adapter");
    await Effect.runPromise(ops.adoptVolume(target, PortablePath.make("/data")));
    expect(calls.find((call) => call.name === "adoptVolume")?.args).toEqual([
      { app: "original", containerId: "observed-id", destination: "/data", ownerRoot: "/canonical/root" },
    ]);
  });

  test.each([undefined, "original"])(
    "observes a volume with dataName=%s through the runtime container",
    async (dataName) => {
      const calls: Call[] = [];
      const input = makeInput(calls, () =>
        Effect.succeed({
          ...plan,
          identity: {
            appRoot: plan.root,
            ownerKey: "owner",
            ...(dataName === undefined ? {} : { dataName }),
          },
        }),
      );
      const ops = makeResolvedProviderOps({
        ...input,
        service: {
          ...input.service,
          inspect: () =>
            Effect.succeed({
              app,
              service,
              providerId: ProviderId.make("test"),
              status: "exited",
              containerId: "observed-id",
              publications: { status: "unknown" as const },
            }),
        },
      });
      if (!ops.observeBoundVolume) throw new Error("Expected bound volume observation adapter");
      const destination = PortablePath.make("/var/lib/mysql");
      const result = await Effect.runPromise(
        ops.observeBoundVolume({ ...target, expectedContainerId: "observed-id" }, destination),
      );
      expect(result.ref.store).toBe("actual-native-volume");
      expect(result.ref.app).toBe(AppId.make(dataName ?? app));
      expect(calls).toEqual([
        { name: "before", args: [] },
        { name: "observeVolume", args: [{ app: dataName ?? app, containerId: "observed-id", destination }] },
      ]);
    },
  );

  test("rejects volume observation when inspection has no existing container identity", async () => {
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps(makeInput(calls));
    if (!ops.observeVolume) throw new Error("Expected volume observation adapter");
    const result = await Effect.runPromise(
      Effect.result(ops.observeVolume(target, PortablePath.make("/data"))),
    );
    expect(result._tag).toBe("Failure");
    expect(calls.some((call) => call.name === "observeVolume")).toBe(false);
  });

  test("resolves plans before before-effects and service delegation", async () => {
    // Given
    const calls: Call[] = [];
    const input = makeInput(calls, () =>
      Effect.sync(() => {
        calls.push({ name: "resolve", args: [] });
        return plan;
      }),
    );
    const ops = makeResolvedProviderOps(input);
    const options = { signal: new AbortController().signal };

    // When
    await Effect.runPromise(ops.restart(target));
    await Effect.runPromise(Effect.scoped(ops.waitForExit(target, options)));
    await Effect.runPromise(ops.exec(target, command));
    await Effect.runPromise(Effect.scoped(ops.execStream(target, command).pipe(Stream.runDrain)));
    await Effect.runPromise(ops.inspect(target));

    // Then
    expect(calls).toEqual([
      { name: "resolve", args: [] },
      { name: "before", args: [] },
      { name: "restart", args: [plan, target] },
      { name: "resolve", args: [] },
      { name: "before", args: [] },
      { name: "waitForExit", args: [plan, target, options] },
      { name: "resolve", args: [] },
      { name: "before", args: [] },
      { name: "exec", args: [plan, target, command] },
      { name: "resolve", args: [] },
      { name: "before", args: [] },
      { name: "execStream", args: [plan, target, command] },
      { name: "resolve", args: [] },
      { name: "before", args: [] },
      { name: "inspect", args: [plan, target] },
    ]);
  });

  test("delegates exact lifecycle transitions with the inspected runtime identity", async () => {
    const calls: Call[] = [];
    const input = makeInput(calls);
    const identity = { containerId: "container:observed", imageIdentity: "sha256:observed" };
    const ops = makeResolvedProviderOps({
      ...input,
      service: {
        ...input.service,
        resume: (selector, observed) =>
          Effect.sync(() => calls.push({ name: "resume", args: [selector, observed] })),
        suspend: (selector, observed) =>
          Effect.sync(() => calls.push({ name: "suspend", args: [selector, observed] })),
      },
    });
    if (ops.resume === undefined || ops.suspend === undefined)
      throw new Error("Expected exact lifecycle adapters");

    await Effect.runPromise(ops.resume(target, identity));
    await Effect.runPromise(ops.suspend(target, identity));

    expect(calls).toEqual([
      { name: "before", args: [] },
      { name: "resume", args: [target, identity] },
      { name: "before", args: [] },
      { name: "suspend", args: [target, identity] },
    ]);
  });

  test("does not run before or delegate when a plan is missing", async () => {
    // Given
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps(makeInput(calls, () => Effect.succeed(undefined)));

    // When
    const exit = await Effect.runPromiseExit(ops.restart(target));

    // Then
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([]);
    if (!Exit.isFailure(exit)) throw new Error("Expected no-plan failure");
    expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toEqual(noPlanError(app, "restart"));
  });

  test("uses a plan supplied on the selector without consulting the plan resolver", async () => {
    // Given: no applied plan is stored, but the caller carries the plan on the target.
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps(makeInput(calls, () => Effect.succeed(undefined)));
    const directTarget = { ...target, plan };

    // When
    await Effect.runPromise(ops.restart(directTarget));
    const inspected = await Effect.runPromise(ops.inspect(directTarget));
    await Effect.runPromise(Effect.scoped(ops.execStream(directTarget, command).pipe(Stream.runDrain)));

    // Then: before still runs, and every delegate receives the supplied plan.
    expect(inspected.service).toBe(service);
    expect(calls.map((call) => call.name)).toEqual([
      "before",
      "restart",
      "before",
      "inspect",
      "before",
      "execStream",
    ]);
    expect(calls.filter((call) => call.name !== "before").every((call) => call.args[0] === plan)).toBe(true);
  });

  test("delegates data-plane members with their arguments and startup policy", async () => {
    // Given
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps(makeInput(calls));
    const runSpec = { image: "alpine", command: ["true"] };
    const volume = { app, store: "data" };
    const snapshotSpec = { volume, snapshotId: "snap" };
    const generation = "00000000-0000-4000-8000-000000000001";
    const restoreSpec = {
      snapshot: {
        provider: ProviderId.make("test"),
        id: "snap",
        digest: "sha256:snap",
        sizeBytes: 1,
        format: "native" as const,
      },
      target: volume,
      expectedTargetGeneration: generation,
    };
    const copyIn = { sourcePath: AbsolutePath.make("/tmp/in"), targetPath: PortablePath.make("/tmp/out") };
    const copyOut = { sourcePath: PortablePath.make("/tmp/out") };
    const artifact = { providerId: ProviderId.make("test"), ref: "image" };
    const data = Stream.make(new Uint8Array([3]));

    // When
    await Effect.runPromise(Effect.scoped(ops.run(runSpec)));
    await Effect.runPromise(Effect.scoped(ops.runStream(runSpec).pipe(Stream.runDrain)));
    await Effect.runPromise(Effect.scoped(ops.snapshotVolume(snapshotSpec)));
    await Effect.runPromise(Effect.scoped(ops.restoreVolume(restoreSpec)));
    if (ops.removeVolumeSnapshot === undefined) throw new TypeError("missing snapshot removal");
    await Effect.runPromise(Effect.scoped(ops.removeVolumeSnapshot(restoreSpec.snapshot)));
    await Effect.runPromise(ops.listVolumes({ app }));
    await Effect.runPromise(ops.locateVolume(volume));
    await Effect.runPromise(ops.removeVolume(volume, generation));
    await Effect.runPromise(Effect.scoped(ops.copyToService(target, copyIn)));
    await Effect.runPromise(Effect.scoped(ops.copyFromService(target, copyOut).pipe(Stream.runDrain)));
    await Effect.runPromise(Effect.scoped(ops.exportArtifact(artifact).pipe(Stream.runDrain)));
    await Effect.runPromise(Effect.scoped(ops.importArtifact(data)));

    // Then
    expect(calls.filter(({ name }) => name === "before")).toHaveLength(12);
    expect(calls.filter(({ name }) => name !== "before").map(({ name }) => name)).toEqual([
      "run",
      "runStream",
      "snapshotVolume",
      "restoreVolume",
      "removeVolumeSnapshot",
      "listVolumes",
      "locateVolume",
      "removeVolume",
      "copyToService",
      "copyFromService",
      "exportArtifact",
      "importArtifact",
    ]);
    const copyCalls = calls.filter(({ name }) => name === "copyToService" || name === "copyFromService");
    expect(copyCalls.map(({ args }) => args[0])).toEqual([
      { ...target, plan },
      { ...target, plan },
    ]);
  });

  test("resolves app-only ephemeral owners before run and runStream delegation", async () => {
    // Given: helper runs identify their app but do not carry an applied plan.
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps(makeInput(calls));
    const runSpec = { owner: { app }, image: "alpine", command: ["true"] };

    // When: both buffered and streaming helper paths are dispatched.
    await Effect.runPromise(Effect.scoped(ops.run(runSpec)));
    await Effect.runPromise(Effect.scoped(ops.runStream(runSpec).pipe(Stream.runDrain)));

    // Then: the resolved applied plan reaches the provider data plane.
    expect(calls).toEqual([
      { name: "before", args: [] },
      { name: "run", args: [{ ...runSpec, owner: { app, plan } }] },
      { name: "before", args: [] },
      { name: "runStream", args: [{ ...runSpec, owner: { app, plan } }] },
    ]);
  });

  test("rejects app-only ephemeral owners when no applied plan exists", async () => {
    // Given: a helper run names an app that has no applied plan.
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps(makeInput(calls, () => Effect.succeed(undefined)));
    const runSpec = { owner: { app }, image: "alpine", command: ["true"] };

    // When: the helper run is requested.
    const exit = await Effect.runPromiseExit(Effect.scoped(ops.run(runSpec)));

    // Then: dispatch fails before the data plane can mount or create a volume.
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([]);
  });

  test("copies through the data plane with a bare target when no plan is applied", async () => {
    // Given: nothing applied, so the data plane owns the missing-plan diagnosis.
    const calls: Call[] = [];
    const ops = makeResolvedProviderOps(makeInput(calls, () => Effect.succeed(undefined)));
    const copyIn = { sourcePath: AbsolutePath.make("/tmp/in"), targetPath: PortablePath.make("/tmp/out") };
    const copyOut = { sourcePath: PortablePath.make("/tmp/out") };

    // When
    await Effect.runPromise(Effect.scoped(ops.copyToService(target, copyIn)));
    await Effect.runPromise(Effect.scoped(ops.copyFromService(target, copyOut).pipe(Stream.runDrain)));

    // Then: before still runs and the selector reaches the data plane without a plan.
    expect(calls.map((call) => call.name)).toEqual(["before", "copyToService", "before", "copyFromService"]);
    const copyCalls = calls.filter(({ name }) => name === "copyToService" || name === "copyFromService");
    expect(copyCalls.map((call) => call.args[0])).toEqual([target, target]);
  });

  test("fails every data-plane member as unavailable when no data plane exists", async () => {
    // Given
    const ops = makeResolvedProviderOps(makeInput([], undefined, false));
    const volume = { app, store: "data" };
    const failures = [
      Effect.scoped(ops.run({ image: "alpine", command: ["true"] })),
      Effect.scoped(ops.runStream({ image: "alpine", command: ["true"] }).pipe(Stream.runDrain)),
      Effect.scoped(ops.snapshotVolume({ volume })),
      Effect.scoped(
        ops.restoreVolume({
          snapshot: {
            provider: ProviderId.make("test"),
            id: "x",
            digest: "sha256:x",
            sizeBytes: 1,
            format: "native" as const,
          },
          target: volume,
          expectedTargetGeneration: "00000000-0000-4000-8000-000000000001",
        }),
      ),
      ops.listVolumes({ app }),
      ops.locateVolume(volume),
      ops.removeVolume(volume, "00000000-0000-4000-8000-000000000001"),
      Effect.scoped(
        ops.copyToService(target, {
          sourcePath: AbsolutePath.make("/tmp/in"),
          targetPath: PortablePath.make("/tmp/out"),
        }),
      ),
      Effect.scoped(
        ops.copyFromService(target, { sourcePath: PortablePath.make("/tmp/out") }).pipe(Stream.runDrain),
      ),
      Effect.scoped(
        ops.exportArtifact({ providerId: ProviderId.make("test"), ref: "image" }).pipe(Stream.runDrain),
      ),
      Effect.scoped(ops.importArtifact(Stream.empty)),
    ];

    // When
    const exits = await Promise.all(failures.map((failure) => Effect.runPromiseExit(failure)));

    // Then
    expect(exits).toHaveLength(11);
    for (const exit of exits) {
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) throw new Error("Expected unavailable failure");
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(ProviderUnavailableError);
      expect(error).toMatchObject({ _tag: "ProviderUnavailableError", providerId: ctx.providerId });
    }
  });
});
