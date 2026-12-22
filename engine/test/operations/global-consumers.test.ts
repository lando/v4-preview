import { expect, test } from "bun:test";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  type ServiceRunObservation,
} from "@lando/sdk/schema";
import {
  PathsService,
  RuntimeProviderRegistry,
  type ServiceRuntimeFields,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect } from "effect";
import {
  readGlobalConsumerImpact,
  resolveGlobalConsumerImpact,
} from "../../src/operations/global-consumers.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
import { plan as base } from "./global-stop-selection-fixture.ts";

const providerId = ProviderId.make("lando");
const dataRoot = "/data/current";
const paths = makeLandoPaths({ userDataRoot: dataRoot });
const firstService = Object.values(base.services)[0];
const firstRoute = base.routes[0];
if (firstService === undefined || firstRoute === undefined)
  throw new Error("Expected global service fixtures.");
const app = (
  id = "user",
  options: {
    scratch?: boolean;
    requires?: string[];
    routed?: boolean;
    routing?: boolean;
    provider?: string;
  } = {},
): AppliedAppPlan =>
  makeAppliedAppPlanFixture({
    ...base,
    id: AppId.make(id),
    name: id,
    provider: ProviderId.make(options.provider ?? "lando"),
    root: AbsolutePath.make("/tmp/consumer/source"),
    identity: { appRoot: AbsolutePath.make("/tmp/consumer/source"), ownerKey: id },
    routes: options.routed ? base.routes : [],
    router: { enabled: options.routing ?? true },
    requires: { globalServices: options.requires ?? ["mail"] },
    extensions: options.scratch ? { [SCRATCH_EXTENSION_KEY]: {} } : {},
    primaryService: base.primaryService,
  });
const row = (
  plan: AppliedAppPlan,
  extra: Partial<ServiceRuntimeFields> | ServiceRunObservation = {},
): ServiceRuntimeInfo => ({
  app: plan.id,
  appRoot: plan.root,
  providerId: plan.provider,
  service: firstService.name,
  status: "running" as const,
  containerId: `container-${plan.id}`,
  publications: { status: "unknown" },
  ...extra,
});
const resolve = (
  plans: AppliedAppPlan[],
  services: ServiceRuntimeInfo[],
  selectedIds = ["mail"],
  routerId = "router-custom",
) => resolveGlobalConsumerImpact({ providerId, dataRoot, selectedIds, routerId, plans, services });

test("reports user and scratch consumers separately even when they share a source root", () => {
  const user = app();
  const scratch = app("scratch-1", { scratch: true });
  const impact = resolve([user, scratch], [row(user), row(scratch)]);
  expect(impact.consumers.map((consumer) => [consumer.id, consumer.kind])).toEqual([
    ["scratch-1", "scratch"],
    ["user", "user"],
  ]);
  expect(impact.uncertainties).toEqual([]);
});

test("protects legacy routed apps using the actual configured router id", () => {
  const routed = app("legacy", { requires: [], routed: true });
  expect(resolve([routed], [row(routed)], ["router-custom"]).consumers[0]).toMatchObject({
    id: "legacy",
    globalServices: ["router-custom"],
    routes: expect.arrayContaining([firstRoute.hostname]),
  });
  expect(resolve([routed], [row(routed)], ["mail"]).consumers).toEqual([]);
  const disabled = app("routing-off", { requires: [], routed: true, routing: false });
  expect(resolve([disabled], [row(disabled)], ["router-custom"]).consumers).toEqual([]);
});

test("#2138 a legacy routed app makes impact uncertain when no router is selectable", () => {
  // Given: a running routed app that recorded no router, and no selectable router to attribute it to.
  const routed = app("legacy", { requires: [], routed: true });

  // When
  const impact = resolveGlobalConsumerImpact({
    providerId,
    dataRoot,
    selectedIds: ["traefik"],
    routerId: undefined,
    plans: [routed],
    services: [row(routed)],
  });

  // Then: the dependency is reported as unknown instead of silently dropping protection.
  expect(impact).toEqual({
    consumers: [],
    uncertainties: [
      "Running app legacy recorded no router and no router is selectable; its router dependency is unknown.",
    ],
  });
});

test("#1941 protects the applied router's services after the configured router changes", () => {
  const planned = {
    ...app("custom-routed", { requires: ["gateway"], routed: true }),
    router: { enabled: true, id: "custom" },
  };
  const impact = resolve([planned], [row(planned)], ["gateway"], "traefik");
  expect(impact.consumers[0]).toMatchObject({
    globalServices: ["gateway"],
    routes: expect.arrayContaining([firstRoute.hostname]),
  });
  expect(resolve([planned], [row(planned)], ["traefik"], "traefik").consumers).toEqual([]);
});

test("#1941 a router with no declared globals is independent of global-service policy", () => {
  const external = {
    ...app("external-routed", { requires: [], routed: true }),
    router: { enabled: true, id: "external" },
  };
  expect(resolve([external], [row(external)], ["external", "traefik", "gateway"], "external")).toEqual({
    consumers: [],
    uncertainties: [],
  });
});

test("ignores stopped consumers and records active service-level orphan uncertainty", () => {
  const plan = app();
  expect(resolve([plan], [row(plan, { status: "exited" })]).consumers).toEqual([]);
  const orphan = { ...plan, services: {} };
  const impact = resolve([orphan], [row(plan)]);
  expect(impact.uncertainties.join(" ")).toContain("no unique readable applied service");
});

test("incomplete roots, foreign provider claims and duplicate identities cannot prove absence", () => {
  const plan = app();
  const { appRoot: _root, ...missingRoot } = row(plan);
  expect(resolve([plan], [missingRoot]).uncertainties.join(" ")).toContain("incomplete");
  expect(
    resolve([plan], [row(plan, { providerId: ProviderId.make("docker") })]).uncertainties.join(" "),
  ).toContain("incomplete");
  expect(
    resolve([plan], [row(plan), row(plan, { containerId: "duplicate" })]).uncertainties.join(" "),
  ).toContain("ambiguous");
});

test("strict inspection retains known consumers alongside unreadable evidence and never starts runtimes", async () => {
  const plan = app();
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    appliedPlansFor: () => Effect.die("Root-only enumeration cannot prove consumer absence."),
    appliedState: () => Effect.die("not used"),
    appliedStateInventory: () =>
      Effect.succeed({ plans: [plan], unreadable: [{ path: "/state/broken.json", reason: "unreadable" }] }),
    select: () =>
      Effect.succeed({
        ...TestRuntimeProvider,
        id: providerId,
        ensureReady: Effect.die("Consumer inspection must never start the runtime."),
        list: (filter) => {
          expect(filter).toEqual({ includeUnplanned: true, includeScratch: true });
          return Effect.succeed([
            row(plan, { labels: { [LANDO_DATA_ROOT_LABEL]: dataRoot } }),
            row(app("elsewhere"), { labels: { [LANDO_DATA_ROOT_LABEL]: "/data/other" } }),
          ]);
        },
      }),
  });
  const impact = await Effect.runPromise(
    readGlobalConsumerImpact({ providerId, selectedIds: ["mail"], routerId: "custom" }).pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provideService(PathsService, paths),
    ),
  );
  expect(impact.consumers[0]?.id).toBe("user");
  expect(impact.uncertainties).toEqual([expect.stringContaining("/state/broken.json")]);
});

test("audits old cross-provider requirement claims but does not probe unrelated empty providers", async () => {
  const docker = ProviderId.make("docker");
  const empty = ProviderId.make("unused");
  const legacy = app("legacy-cross-provider", { provider: "docker" });
  const selected: string[] = [];
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId, docker, empty]),
    appliedPlansFor: () => Effect.die("not used"),
    appliedState: () => Effect.die("not used"),
    appliedStateInventory: (id) => Effect.succeed({ plans: id === docker ? [legacy] : [], unreadable: [] }),
    select: (id) =>
      Effect.sync(() => {
        selected.push(String(id));
        return {
          ...TestRuntimeProvider,
          id: String(id),
          list: () => Effect.succeed(id === docker ? [row(legacy)] : []),
        };
      }),
  });
  const impact = await Effect.runPromise(
    readGlobalConsumerImpact({ providerId, selectedIds: ["mail"], routerId: "custom" }).pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provideService(PathsService, paths),
    ),
  );
  expect(impact.consumers[0]).toMatchObject({ id: "legacy-cross-provider", provider: "docker" });
  expect(selected).toEqual(["lando", "docker"]);
});

test("offline inspection is uncertainty and empty selections avoid all provider work", async () => {
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    appliedPlansFor: () => Effect.die("not used"),
    appliedState: () => Effect.die("not used"),
    appliedStateInventory: () => Effect.succeed({ plans: [app()], unreadable: [] }),
    select: () =>
      Effect.succeed({ ...TestRuntimeProvider, id: providerId, isAvailable: Effect.succeed(false) }),
  });
  const impact = await Effect.runPromise(
    readGlobalConsumerImpact({ providerId, selectedIds: ["mail"], routerId: "custom" }).pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provideService(PathsService, paths),
    ),
  );
  expect(impact.consumers).toEqual([]);
  expect(impact.uncertainties.join(" ")).toContain("unreachable");
  const empty = await Effect.runPromise(
    readGlobalConsumerImpact({ selectedIds: [], routerId: "custom" }).pipe(
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          base: registry,
          list: Effect.die("Empty selections must not inspect providers."),
        }),
      ),
      Effect.provideService(PathsService, paths),
    ),
  );
  expect(empty).toEqual({ consumers: [], uncertainties: [], appliedStateIssues: [] });
});

test("an active app labeled by another data root is no consumer, whatever its state", () => {
  const foreign = { labels: { [LANDO_DATA_ROOT_LABEL]: "/data/other" } };
  const active = row(app(), foreign);
  const { containerId: _containerId, ...unidentified } = active;
  for (const observation of [active, row(app(), { ...foreign, status: "unknown" }), unidentified])
    expect(resolve([], [observation])).toEqual({ consumers: [], uncertainties: [] });
  // The same app and root in this installation's record do not make the other installation's container ours.
  expect(resolve([app()], [row(app(), foreign)])).toEqual({ consumers: [], uncertainties: [] });
});

test("an active app this data root cannot attribute stays uncertain", () => {
  for (const labels of [undefined, {}, { [LANDO_DATA_ROOT_LABEL]: dataRoot }])
    expect(resolve([], [row(app(), labels === undefined ? {} : { labels })]).uncertainties).toEqual([
      expect.stringContaining("has no unique readable applied service"),
    ]);
  expect(
    resolve([app()], [row(app(), { labels: { [LANDO_DATA_ROOT_LABEL]: dataRoot } })]).consumers,
  ).toHaveLength(1);
});
