import { describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import {
  type AppliedStateVersionError,
  ScratchAppNotFoundError,
  appliedStateVersionError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
} from "@lando/sdk/schema";
import {
  PathsService,
  RuntimeProviderRegistry,
  ScratchAppService,
  type ScratchHandle,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { type Context, Effect, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { followScratchLogs, scratchLogs } from "../../src/cli/commands/scratch.ts";

const root = AbsolutePath.make(resolve("lando-scratch-logs-app"));
const dataRoot = resolve("lando-scratch-logs-data");
const scratchId = "scratch-demo-abc123";
const providerId = ProviderId.make("test");

const handle: ScratchHandle = {
  id: scratchId,
  app: { kind: "scratch", id: AppId.make(scratchId), root },
};

const serviceAt = (name: string): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "lando",
    provider: providerId,
    artifact: { kind: "ref", ref: `${name}:test` },
  });

const appliedPlan = (): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make(scratchId),
    name: scratchId,
    slug: scratchId,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    provider: providerId,
    services: { [ServiceName.make("web")]: serviceAt("web"), [ServiceName.make("db")]: serviceAt("db") },
  });

type ResolveById = Context.Service.Shape<typeof ScratchAppService>["resolveById"];

const scratchService = (resolve: ResolveById) =>
  ScratchAppService.of({
    kind: "scratch",
    root: Effect.succeed(root),
    ensureRoot: Effect.die("unexpected ensureRoot"),
    synthesizeId: () => Effect.die("unexpected synthesizeId"),
    paths: () => Effect.die("unexpected paths"),
    acquire: () => Effect.die("unexpected acquire"),
    resolveById: resolve,
    info: () => Effect.die("unexpected info"),
    list: () => Effect.die("unexpected list"),
    start: () => Effect.die("unexpected start"),
    stop: () => Effect.die("unexpected stop"),
    destroy: () => Effect.die("unexpected destroy"),
    gc: () => Effect.die("unexpected gc"),
  });

/** A container this scratch app's failed first start left, before any plan was recorded. */
const leftover = (service: string, owner: { readonly dataRoot?: string } = {}): ServiceRuntimeInfo => ({
  app: AppId.make(scratchId),
  appRoot: root,
  service: ServiceName.make(service),
  providerId,
  containerId: `cid-${service}`,
  status: "exited",
  publications: { status: "unknown" },
  labels: {
    "dev.lando.app": scratchId,
    "dev.lando.app-root": root,
    "dev.lando.service": service,
    "dev.lando.scratch": "TRUE",
    "dev.lando.scratch-id": scratchId,
    [LANDO_DATA_ROOT_LABEL]: owner.dataRoot ?? dataRoot,
  },
});

interface LogCall {
  readonly service: string;
  readonly containerId?: string;
  readonly follow: boolean;
  readonly tail?: number;
  readonly since?: string;
}

const harness = (input: {
  readonly plan?: AppPlan;
  readonly failing?: boolean;
  readonly protection?: AppliedStateVersionError;
  readonly containers?: ReadonlyArray<ServiceRuntimeInfo>;
}) => {
  const calls: LogCall[] = [];
  const resolutions: Array<unknown> = [];
  const provider = {
    ...TestRuntimeProvider,
    id: providerId,
    capabilities: { ...TestRuntimeProvider.capabilities, serviceLogs: true },
    list: () => Effect.succeed(input.containers ?? []),
    logs: (
      target: { readonly service: ServiceName; readonly containerId?: string },
      options: { readonly follow: boolean; readonly tail?: number; readonly since?: string },
    ) => {
      calls.push({
        service: String(target.service),
        ...(target.containerId === undefined ? {} : { containerId: target.containerId }),
        follow: options.follow,
        ...(options.tail === undefined ? {} : { tail: options.tail }),
        ...(options.since === undefined ? {} : { since: options.since }),
      });
      return Stream.fromIterable([
        { service: target.service, stream: "stdout" as const, line: `${String(target.service)} line` },
      ]);
    },
  };
  const registry = makeTestRuntimeProviderRegistry({
    readAppliedPlanStrict: () =>
      input.protection === undefined ? Effect.succeed(input.plan) : Effect.fail(input.protection),
    resolveAppliedPlan: (lookupRoot, app, lookup) =>
      Effect.sync(() => {
        resolutions.push({ root: lookupRoot, app, lookup });
        return input.plan;
      }),
    list: Effect.succeed([providerId]),
    select: () => Effect.succeed(provider),
  });
  const teardown = spyOn(registry, "resolveTeardownEvidence");
  onTestFinished(() => {
    try {
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      teardown.mockRestore();
    }
  });
  const layer = Layer.merge(
    Layer.succeed(
      ScratchAppService,
      scratchService(
        input.failing === true
          ? () =>
              Effect.fail(
                new ScratchAppNotFoundError({
                  id: scratchId,
                  message: `Scratch app ${scratchId} does not exist.`,
                  suggestions: [],
                  remediation: "Run `lando scratch:list` and pass an existing scratch id.",
                }),
              )
          : () => Effect.succeed(handle),
      ),
    ),
    Layer.mergeAll(
      Layer.succeed(RuntimeProviderRegistry, registry),
      Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: dataRoot })),
    ),
  );
  return { calls, resolutions, layer };
};

type Harness = ReturnType<typeof harness>;

type HarnessServices = PathsService | ScratchAppService | RuntimeProviderRegistry;

const run = <A, E>(current: Harness, effect: Effect.Effect<A, E, HarnessServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(current.layer)));

const failure = <A, E>(current: Harness, effect: Effect.Effect<A, E, HarnessServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(current.layer), Effect.flip));

describe("scratch:logs", () => {
  test("scratch logs report a newer receipt rather than an empty log", async () => {
    const plan = appliedPlan();
    const protection = appliedStateVersionError({
      providerId: plan.provider,
      operation: "applied-state.read",
      path: "/state/scratch.json",
      storedVersion: 12,
      supportedVersion: 11,
      scope: "app",
      appId: plan.id,
    });
    const current = harness({ plan, protection });
    expect(await failure(current, scratchLogs(scratchId))).toBe(protection);
    expect(current.calls).toEqual([]);
  });
  test("resolves the applied plan by exact scratch identity and forwards log flags", async () => {
    const current = harness({ plan: appliedPlan() });
    const result = await run(
      current,
      TestClock.setTime(3_600_000).pipe(
        Effect.andThen(scratchLogs(scratchId, { services: [ServiceName.make("db")], tail: 5, since: "15m" })),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(current.resolutions).toEqual([{ root, app: { kind: "scratch", id: scratchId }, lookup: "exact" }]);
    expect(current.calls).toEqual([{ service: "db", follow: false, tail: 5, since: "2700" }]);
    expect(result.app).toBe(scratchId);
    expect(result.lines).toEqual([{ service: "db", stream: "stdout", line: "db line" }]);
  });

  test("reads every service without a filter", async () => {
    const current = harness({ plan: appliedPlan() });
    const result = await run(current, scratchLogs(scratchId));

    expect(current.calls.map((call) => call.service).sort()).toEqual(["db", "web"]);
    expect(result.lines?.map((line) => line.line).sort()).toEqual(["db line", "web line"]);
  });

  test("follow passes follow mode to the provider", async () => {
    const current = harness({ plan: appliedPlan() });
    const result = await run(
      current,
      followScratchLogs(scratchId, { services: [ServiceName.make("web")], follow: true }),
    );

    expect(current.calls).toEqual([{ service: "web", follow: true }]);
    expect(result.lines).toEqual([{ service: "web", stream: "stdout", line: "web line" }]);
  });

  test("an absent applied plan validates --since and returns no lines", async () => {
    const current = harness({});
    expect(await run(current, scratchLogs(scratchId, { since: "2h" }))).toEqual({
      app: scratchId,
      lines: [],
    });
    expect(current.calls).toEqual([]);
    expect((await failure(current, scratchLogs(scratchId, { since: "not-a-duration" })))._tag).toBe(
      "ToolingExecError",
    );
  });

  test.each([
    { mode: "a snapshot", read: scratchLogs, follow: false },
    { mode: "--follow", read: followScratchLogs, follow: true },
  ])("reads what a failed first start left with $mode", async ({ read, follow }) => {
    const containers = [leftover("web"), leftover("keep"), leftover("other", { dataRoot: "/another" })];

    const all = harness({ containers });
    expect((await run(all, read(scratchId))).lines?.map(({ line }) => line)).toEqual([
      "keep line",
      "web line",
    ]);
    expect(all.calls).toEqual([
      { service: "keep", containerId: "cid-keep", follow },
      { service: "web", containerId: "cid-web", follow },
    ]);

    const one = harness({ containers });
    await run(one, read(scratchId, { services: [ServiceName.make("web")] }));
    expect(one.calls).toEqual([{ service: "web", containerId: "cid-web", follow }]);
  });

  test("a service with no container is refused with the readable names", async () => {
    const services = [ServiceName.make("nope")];
    const some = harness({ containers: [leftover("web")] });
    expect(await failure(some, scratchLogs(scratchId, { services }))).toMatchObject({
      message: "logs: no logs to read for service nope (available: web).",
      remediation: "Choose one of: web.",
    });
    expect(some.calls).toEqual([]);

    expect(await failure(harness({}), scratchLogs(scratchId, { services }))).toMatchObject({
      message: "logs: no logs to read for service nope.",
    });
  });

  test("an unknown scratch id fails before any applied-plan lookup", async () => {
    const current = harness({ failing: true });
    expect((await failure(current, scratchLogs(scratchId)))._tag).toBe("ScratchAppNotFoundError");
    expect(current.resolutions).toEqual([]);
  });
});
