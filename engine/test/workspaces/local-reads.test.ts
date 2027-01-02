import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type ConfigError, ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import { PluginRegistry, type ProviderRuntimeSnapshot, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeAppliedAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { RuntimeLayerFactory } from "../../src/runtime/runtime-layer-factory.ts";
import type { LandoRuntimeOptions } from "../../src/runtime/runtime-options.ts";
import { captureCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { workspaceClient } from "../../src/workspaces/client.ts";
import type { ClientMutation } from "../../src/workspaces/client-request.ts";
import { openLocalWorkspaceReads } from "../../src/workspaces/local.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { lost, succeed } from "./client-fixture.ts";
import { commit, targetStateFor, withLocalRoot } from "./local-fixture.ts";

const providerId = ProviderId.make("lando");

const pluginRegistry = PluginRegistry.of({
  list: Effect.succeed([]),
  load: () => Effect.die("unused"),
  loadServiceType: () => Effect.die("unused"),
  loadServiceFeature: () => Effect.die("unused"),
  loadAppFeature: () => Effect.die("unused"),
});

const factoryFor = (
  registry: ReturnType<typeof makeTestRuntimeProviderRegistry>,
  captured: LandoRuntimeOptions[],
) =>
  Layer.succeed(
    RuntimeLayerFactory,
    RuntimeLayerFactory.of({
      make: <Services>(): Layer.Layer<Services, ConfigError> => Layer.effectContext(Effect.die("unused")),
      makeProviderInventory: (options) => {
        captured.push(options);
        return Layer.merge(
          Layer.succeed(RuntimeProviderRegistry, registry),
          Layer.succeed(PluginRegistry, pluginRegistry),
        );
      },
    }),
  );

const snapshot = (services: ProviderRuntimeSnapshot["services"] = []): ProviderRuntimeSnapshot => ({
  providerId,
  runtimeObservation: { state: "running" },
  services: [...services],
  volumes: [],
  appliedPlans: [],
});

const projectPath = (root: string) => join(root, "project");

const setupProject = (root: string) =>
  Effect.promise(async () => {
    const project = projectPath(root);
    await mkdir(project, { recursive: true });
    return project;
  });

const seedRow = (
  project: string,
  root: string,
  name: string,
  targetOptions: Omit<
    Parameters<typeof targetStateFor>[1],
    "name" | "scope" | "machine" | "workspaceId" | "createRequestId"
  >,
) =>
  Effect.gen(function* () {
    const client = yield* workspaceClient(project);
    const mutation = {
      method: "create",
      name,
      commit,
      maxTransferBytes: 32 * 1024 ** 2,
      noTransfer: true,
    } satisfies ClientMutation;
    const receipt = yield* client.mutate(mutation, succeed);
    const workspace = yield* client.lookup(receipt.workspaceId);
    const target = targetStateFor(root, {
      ...targetOptions,
      name,
      workspaceId: workspace.info.workspaceId,
      createRequestId: receipt.requestId,
      scope: workspace.scope,
      machine: workspace.machine,
    });
    return { client, receipt, workspace, target };
  });

const seedTargets = (targets: ReadonlyArray<ReturnType<typeof targetStateFor>>) =>
  Effect.gen(function* () {
    const bucket = yield* openWorkspaceTarget;
    yield* bucket.set({
      installationId: targets[0]?.state.installationId ?? "inst_local",
      workspaces: targets.flatMap(({ state }) => state.workspaces),
      requests: targets.flatMap(({ state }) => state.requests),
      offers: [],
      tombstones: [],
    });
    return bucket;
  });

type TestFactory = Layer.Layer<RuntimeLayerFactory, never, never>;

const readList = (project: string, factory: TestFactory) =>
  Effect.gen(function* () {
    const reads = yield* openLocalWorkspaceReads(project);
    return yield* captureCommandWarnings(reads.list).pipe(
      Effect.provide(factory),
      Effect.provide(Events.layerRuntime),
    );
  });

test("list with no rows never builds the provider inventory", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const project = yield* setupProject(fixture.root);
      const captured: LandoRuntimeOptions[] = [];
      let listed = 0;
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.sync(() => {
          listed += 1;
          return [providerId];
        }),
      });
      const result = yield* readList(project, factoryFor(registry, captured));
      expect(result.value).toEqual({ workspaces: [] });
      expect(captured).toEqual([]);
      expect(listed).toBe(0);
    }),
  ));

test("list shares one observation across rows and a later call observes again", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const project = yield* setupProject(fixture.root);
      const seeded = yield* Effect.forEach(["one", "two", "three"], (name) =>
        seedRow(project, fixture.root, name, { state: "running" }),
      );
      const bucket = yield* seedTargets(seeded.map(({ target }) => target));
      const before = yield* Effect.promise(() => Bun.file(bucket.path).text());
      const counter = { list: 0, applied: 0, observe: 0 };
      const captured: LandoRuntimeOptions[] = [];
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.sync(() => {
          counter.list += 1;
          return [providerId];
        }),
        appliedStateInventory: () =>
          Effect.sync(() => {
            counter.applied += 1;
            return { plans: [], unreadable: [] };
          }),
        observeRuntime: Effect.sync(() => {
          counter.observe += 1;
          return [snapshot()];
        }),
      });
      const factory = factoryFor(registry, captured);

      const first = yield* readList(project, factory);
      expect(first.value.workspaces).toHaveLength(3);
      expect(first.value.workspaces.every((row) => row.fresh === true)).toBe(true);
      expect(first.warnings).toEqual([]);
      expect(counter).toEqual({ list: 1, applied: 1, observe: 1 });
      expect(captured).toHaveLength(1);
      expect(captured[0]?.plugins).toMatchObject({ policy: "discovery", discovery: { app: false } });
      expect(yield* Effect.promise(() => Bun.file(bucket.path).text())).toBe(before);

      const second = yield* readList(project, factory);
      expect(second.value.workspaces).toHaveLength(3);
      expect(counter).toEqual({ list: 2, applied: 2, observe: 2 });
    }),
  ));

test("an unconfirmed row always carries a warning", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const project = yield* setupProject(fixture.root);
      const seeded = yield* seedRow(project, fixture.root, "one", { state: "running" });
      yield* seedTargets([seeded.target]);
      const captured: LandoRuntimeOptions[] = [];
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "list",
            message: "provider list failed",
            remediation: "Repair the provider.",
          }),
        ),
      });
      const result = yield* readList(project, factoryFor(registry, captured));
      expect(result.value.workspaces[0]).toMatchObject({ fresh: false, state: "running" });
      expect(result.warnings).toMatchObject([
        {
          code: "LANDO_PROVIDER_NOT_OBSERVED",
          context: { providerId: "all" },
          message: expect.stringContaining("provider list failed"),
          remediation: "Repair the provider. Then rerun `lando workspace:list`.",
        },
      ]);
    }),
  ));

test("a recorded running row stays running with a warning when no provider is installed", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const project = yield* setupProject(fixture.root);
      const seeded = yield* seedRow(project, fixture.root, "one", { state: "running" });
      yield* seedTargets([seeded.target]);
      const captured: LandoRuntimeOptions[] = [];
      const registry = makeTestRuntimeProviderRegistry({ list: Effect.succeed([]) });
      const result = yield* readList(project, factoryFor(registry, captured));
      expect(result.value.workspaces[0]).toMatchObject({ state: "running", fresh: false });
      expect(result.warnings).toMatchObject([
        {
          code: "LANDO_PROVIDER_NOT_OBSERVED",
          context: { providerId: "all" },
          remediation: "Run `lando doctor` to check the provider, then rerun `lando workspace:list`.",
        },
      ]);
    }),
  ));

test("an unreadable provider record gives one warning that names the retry once", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const project = yield* setupProject(fixture.root);
      const seeded = yield* seedRow(project, fixture.root, "one", { state: "running" });
      yield* seedTargets([seeded.target]);
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        appliedStateInventory: () =>
          Effect.succeed({ plans: [], unreadable: [{ path: "/state/broken.json", reason: "unreadable" }] }),
      });
      const result = yield* readList(project, factoryFor(registry, []));
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]?.context).toEqual({ providerId: "lando" });
      expect(result.warnings[0]?.remediation?.match(/lando workspace:list/gu)).toHaveLength(1);
    }),
  ));

test("status warnings name the workspace in the retry command", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const project = yield* setupProject(fixture.root);
      const seeded = yield* seedRow(project, fixture.root, "one", { state: "running" });
      yield* seedTargets([seeded.target]);
      const captured: LandoRuntimeOptions[] = [];
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "list",
            message: "provider list failed",
            remediation: "Repair the provider.",
          }),
        ),
      });
      const reads = yield* openLocalWorkspaceReads(project);
      const status = yield* captureCommandWarnings(reads.status(seeded.workspace.info.name)).pipe(
        Effect.provide(factoryFor(registry, captured)),
        Effect.provide(Events.layerRuntime),
      );
      expect(status.warnings).toMatchObject([
        {
          code: "LANDO_PROVIDER_NOT_OBSERVED",
          remediation: "Repair the provider. Then rerun `lando workspace:status one`.",
        },
      ]);
    }),
  ));

test("list keeps the recorded headCommit when overlaying the target row", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const project = yield* setupProject(fixture.root);
      const seeded = yield* seedRow(project, fixture.root, "one", { state: "stopped" });
      yield* seedTargets([seeded.target]);
      const headCommit = "b".repeat(40);
      yield* seeded.client.status(seeded.workspace.info.workspaceId, () =>
        Effect.succeed({
          workspaceId: seeded.workspace.info.workspaceId,
          workspace: {
            ...seeded.workspace.info,
            state: "stopped",
            fresh: true,
            headCommit,
          },
          next: [],
        }),
      );
      const captured: LandoRuntimeOptions[] = [];
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        observeRuntime: Effect.succeed([snapshot()]),
      });
      const result = yield* readList(project, factoryFor(registry, captured));
      expect(result.value.workspaces[0]).toMatchObject({ state: "stopped", fresh: true, headCommit });
    }),
  ));

test.each([
  [
    "fails",
    Effect.fail(
      new ProviderUnavailableError({
        providerId: "lando",
        operation: "observe",
        message: "engine is silent",
        remediation: "Repair the provider.",
      }),
    ),
    "engine is silent",
    "Repair the provider. Then rerun `lando workspace:list`.",
  ],
  [
    "answers without an inventory",
    Effect.succeed([{ ...snapshot(), runtimeObservation: { state: "unavailable" as const } }]),
    "no runtime inventory was observed",
    "Run `lando doctor` to check the provider, then retry `lando workspace:list`.",
  ],
] as const)(
  "a warning names the provider that holds a workspace when it %s",
  (_name, observeRuntime, message, remediation) =>
    withLocalRoot((fixture) =>
      Effect.gen(function* () {
        const project = yield* setupProject(fixture.root);
        const seeded = yield* seedRow(project, fixture.root, "one", { state: "running" });
        yield* seedTargets([seeded.target]);
        const root = seeded.target.workspace.checkout?.root;
        if (root === undefined) throw new Error("expected a checkout");
        const plan = makeAppliedAppPlanFixture({
          root: AbsolutePath.make(root),
          provider: providerId,
          identity: { appRoot: AbsolutePath.make(root), ownerKey: appIdentityKey("owner", root) },
          id: AppId.make(seeded.workspace.info.name),
          name: seeded.workspace.info.name,
          slug: seeded.workspace.info.name,
        });
        const registry = makeTestRuntimeProviderRegistry({
          list: Effect.succeed([providerId]),
          appliedStateInventory: () => Effect.succeed({ plans: [plan], unreadable: [] }),
          observeRuntime,
        });
        const result = yield* readList(project, factoryFor(registry, []));
        expect(result.value.workspaces[0]).toMatchObject({ fresh: false });
        expect(result.warnings).toMatchObject([
          {
            code: "LANDO_PROVIDER_NOT_OBSERVED",
            context: { providerId: "lando" },
            message: expect.stringContaining(message),
            remediation,
          },
        ]);
      }),
    ),
);

test("list keeps a pending client row and forces no provider", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const project = yield* setupProject(fixture.root);
      const client = yield* workspaceClient(project);
      const error = yield* Effect.flip(
        client.mutate(
          {
            method: "create",
            name: "pending-one",
            commit,
            maxTransferBytes: 32 * 1024 ** 2,
            noTransfer: true,
          },
          lost,
        ),
      );
      expect(error._tag).toBe("WorkspaceUncertainError");
      const captured: LandoRuntimeOptions[] = [];
      let listed = 0;
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.sync(() => {
          listed += 1;
          return [providerId];
        }),
      });
      const result = yield* readList(project, factoryFor(registry, captured));
      expect(result.value.workspaces).toEqual([
        expect.objectContaining({
          name: "pending-one",
          state: "pending",
          fresh: false,
          pendingRequests: [expect.objectContaining({ method: "create" })],
        }),
      ]);
      expect(captured).toEqual([]);
      expect(listed).toBe(0);
      expect(result.warnings).toEqual([]);
    }),
  ));

test("list leaves client and target bytes alone while status saves its observation", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const project = yield* setupProject(fixture.root);
      const seeded = yield* seedRow(project, fixture.root, "one", { state: "running" });
      const bucket = yield* seedTargets([seeded.target]);
      const clientFile = join(fixture.paths.roots.userDataRoot, "workspaces", "client.json");
      const targetBefore = yield* Effect.promise(() => Bun.file(bucket.path).text());
      const clientBefore = yield* Effect.promise(() => Bun.file(clientFile).text());
      const captured: LandoRuntimeOptions[] = [];
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        observeRuntime: Effect.succeed([snapshot()]),
      });
      const factory = factoryFor(registry, captured);

      const listed = yield* readList(project, factory);
      expect(listed.value.workspaces).toHaveLength(1);
      expect(yield* Effect.promise(() => Bun.file(bucket.path).text())).toBe(targetBefore);
      expect(yield* Effect.promise(() => Bun.file(clientFile).text())).toBe(clientBefore);

      const reads = yield* openLocalWorkspaceReads(project);
      const status = yield* reads
        .status(seeded.workspace.info.workspaceId)
        .pipe(Effect.provide(factory), Effect.provide(Events.layerRuntime));
      expect(status.workspace).toMatchObject({ state: "stopped", fresh: true, routes: [] });
      expect(yield* Effect.promise(() => Bun.file(bucket.path).text())).toBe(targetBefore);
      expect(yield* Effect.promise(() => Bun.file(clientFile).text())).not.toBe(clientBefore);
    }),
  ));

test.each(["missing", "replaced"])("list and status explain a %s workspace folder", (problem) =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const project = yield* setupProject(fixture.root);
      const seeded = yield* seedRow(project, fixture.root, "one", { state: "stopped" });
      const bucket = yield* seedTargets([seeded.target]);
      if (problem === "replaced") yield* Effect.promise(() => mkdir(join(fixture.root, "tree-one")));
      const before = yield* Effect.promise(() => Bun.file(bucket.path).text());
      const factory = factoryFor(makeTestRuntimeProviderRegistry(), []);
      const listed = yield* readList(project, factory);
      const reason = expect.stringContaining(`folder is ${problem}. Run \`lando workspace:remove one\``);
      expect(listed.value.workspaces[0]?.reason).toEqual(reason);
      expect(yield* Effect.promise(() => Bun.file(bucket.path).text())).toBe(before);
      const reads = yield* openLocalWorkspaceReads(project);
      const status = yield* reads
        .status("one")
        .pipe(Effect.provide(factory), Effect.provide(Events.layerRuntime));
      expect(status.workspace?.reason).toEqual(reason);
    }),
  ),
);
