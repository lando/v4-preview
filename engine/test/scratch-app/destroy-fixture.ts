import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { assembleContainerRuntimeProvider } from "@lando/container-runtime/container-provider";
import { volumeCreationLabels } from "@lando/container-runtime/data-plane";
import { libpodPullDialect, libpodWaitDialect } from "@lando/container-runtime/dialect";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { podmanVolumeCreationLabels } from "@lando/container-runtime/podman/bring-up";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
import { noPlanErrorFactory } from "@lando/container-runtime/provider-assembly";
import { VOLUME_SELECTOR_LABEL } from "@lando/container-runtime/volume-ownership";
import { makeLandoPaths } from "@lando/paths";
import {
  DataTransferError,
  EventError,
  ProviderUnavailableError,
  ProxyError,
  ScratchAppError,
  StateStoreError,
  appliedStateVersionError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  AppPlan,
  type AppliedAppPlan,
  type EngineIdentity,
  ProviderId,
  type ResourceOwnership,
  type RoutePlan,
  ServiceName,
  type SnapshotInfo,
  appIdentityKey,
  appliedPlanRecord,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  type BringDownOptions,
  DataMover,
  EventService,
  type LandoEvent,
  type OwnedResourcesCleanupOptions,
  PathsService,
  RouterService,
  type RouterServiceShape,
  RuntimeCwd,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  ScratchAppService,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { DateTime, Effect, Layer, Predicate, Stream } from "effect";
import { resolveTeardownEvidence } from "../../src/providers/applied-state-resolution.ts";
import {
  EngineRecords,
  type ForgetEngineRecordsInput,
  type ForgottenEngineRecords,
} from "../../src/providers/engine-records.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
import { SCRATCH_DESIRED_PLAN_VERSION } from "../../src/scratch-app/plan.ts";
import {
  SCRATCH_REGISTRY_VERSION,
  ScratchRegistry,
  type ScratchRegistryEntry,
  planScratchRegistryWrite,
} from "../../src/scratch-app/registry.ts";
import { ScratchResourceScanner } from "../../src/scratch-app/scanner.ts";
import * as Scratch from "../../src/scratch-app/service.ts";
import * as FileSystem from "../../src/services/file-system.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { seedMixedDestroyInventory } from "./mixed-destroy-inventory.ts";

export const seedScratchPlan = (
  instanceRoot: string,
  plan: AppPlan,
  version: number = SCRATCH_DESIRED_PLAN_VERSION,
): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = makeStateStore({ privateFileAccess: ownerOnlyFileAccess });
      const bucket = yield* store.open({
        root: { path: AbsolutePath.make(instanceRoot) },
        key: "plan.bin",
        schema: AppPlan,
        version,
        codec: "binary",
        mode: 0o600,
        onCorrupt: "quarantine",
        onVersionMismatch: "discard",
      });
      yield* bucket.set(plan);
    }),
  );

interface DestroyFixtureOptions {
  readonly orphan?: boolean;
  readonly cwd?: boolean;
  readonly fail?: boolean;
  /** `"once"` fails only the first route withdrawal, so a retry can succeed. */
  readonly routeFail?: boolean | "once";
  readonly copyFail?: boolean;
  readonly registryFail?: boolean;
  readonly postScratchDestroyFail?: boolean;
  /** The app build-result index cannot be opened or locked, so its cleanup fails. */
  readonly buildResultIndexFail?: boolean;
  readonly images?: Pick<RuntimeProviderShape, "listArtifacts" | "removeArtifact">;
  /** When set, desired plan.bin is not seeded (cache miss). */
  readonly skipDesiredPlan?: boolean;
  /** Old desired-plan frame written instead of the current version. */
  readonly desiredPlanVersion?: number;
  /** Overrides the receipt of a seeded, running scratch. Planless fixtures default to no receipt. */
  readonly appliedPlan?:
    | true
    | "other-engine"
    | "replaced-marker"
    | "unbound-with-inventory"
    | "unreadable-marker"
    | "idle-unbound"
    | "idle-marker"
    | "idle-unreadable-marker";
  readonly recordedScratchId?: string;
  readonly appliedRoute?: RoutePlan;
  /** A newer receipt protects this scratch app, by name or as the provider's shared record. */
  readonly offlineNewerReceipt?: "app" | "provider";
  /**
   * The scratch survives only as a provider ownership inventory under its managed root, beside a
   * source app's inventory that also records a scratch id.
   */
  readonly ownershipOnly?: boolean;
  /**
   * Seed this scratch's inventory with a second group recorded by another engine. The connected
   * engine therefore holds part of a mixed root, which only an explicit destroy may decide.
   */
  readonly foreignInventory?: boolean;
  readonly mixedAppliedInventory?: "connected" | "foreign" | "unbound";
  readonly replaceMixedStorageOnWithdrawal?: true;
  /** A scratch with no applied receipt and a native data volume visible on the connected store. */
  readonly lookalikeInventory?: "orphan" | "foreign" | "mixed" | "unreadable";
  readonly compatibilityAlias?: {
    readonly volumeProvider?: "docker" | "podman";
    readonly volumeSelector?: "docker" | "podman" | "malformed";
    readonly ownerUnavailable?: true;
  };
  readonly switchStorage?: "reselection" | "no-marker-reader" | "volume-list" | "volume-inspect";
  /** Model a scratch volume whose generation changed before removal; the provider retains it. */
  readonly changedVolume?: boolean;
  /** The provider leaves a container it cannot prove is this scratch app's in place. */
  readonly skippedContainer?: boolean;
  /** Only the ownership cleanup finds that container; the bring-down does not report it. */
  readonly skippedInventoryContainer?: boolean;
}

export const withDestroyFixture = async (
  options: DestroyFixtureOptions,
  use: (fixture: Awaited<ReturnType<typeof makeFixture>>) => Promise<void>,
) => {
  const base = await mkdtemp(join(tmpdir(), "scratch-destroy-"));
  const root = join(base, "data");
  const cacheRoot = join(base, "cache");
  await mkdir(root, { recursive: true });
  await mkdir(cacheRoot, { recursive: true });
  const previousData = process.env.LANDO_USER_DATA_ROOT;
  const previousCache = process.env.LANDO_USER_CACHE_ROOT;
  process.env.LANDO_USER_DATA_ROOT = root;
  process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
  try {
    await use(await makeFixture(root, options));
  } finally {
    if (previousData === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
    else process.env.LANDO_USER_DATA_ROOT = previousData;
    if (previousCache === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
    else process.env.LANDO_USER_CACHE_ROOT = previousCache;
    await rm(base, { recursive: true, force: true });
  }
};

const makeFixture = async (root: string, options: DestroyFixtureOptions) => {
  const id = AppId.make("scratch-demo-123456");
  const instanceRoot = AbsolutePath.make(join(root, "scratch", id));
  const planRoot = AbsolutePath.make(options.cwd ? join(root, "source-app") : join(instanceRoot, "root"));
  const plan: AppPlan = makeAppPlanFixture({
    id,
    name: id,
    slug: id,
    provider: ProviderId.make(options.compatibilityAlias === undefined ? "lando" : "podman"),
    services: {},
    root: planRoot,
    identity: planAppIdentity({ root: planRoot }),
  });
  const calls: string[] = [];
  let routeFailures =
    options.routeFail === "once" ? 1 : options.routeFail === true ? Number.POSITIVE_INFINITY : 0;
  const events: LandoEvent[] = [];
  const rootObservations: { readonly tag: string; readonly exists: boolean }[] = [];
  const snapshots: SnapshotInfo[] = [id, AppId.make("user-app")].map((app) => ({
    owner: planAppIdentity(plan),
    id: `${app}-snapshot`,
    store: { app, store: "data" },
    digest: "digest",
    sizeBytes: 1,
    createdAt: DateTime.makeUnsafe(0),
  }));
  const removed: string[] = [];
  const withdrawnOwnerKeys: string[] = [];
  const withdrawRoutes: RouterServiceShape["removeRoutes"] = (owner) =>
    Effect.sync(() => {
      calls.push("routes");
      withdrawnOwnerKeys.push(owner.ownerKey);
      if (options.replaceMixedStorageOnWithdrawal) mixed?.replaceStorage();
    }).pipe(
      Effect.andThen(
        routeFailures-- > 0
          ? Effect.fail(
              new ProxyError({
                proxyId: "test",
                message: "route failure",
                remediation:
                  "Install or repair the `test` router plugin and ensure `defaultRouter` points at an installed id.",
              }),
            )
          : Effect.void,
      ),
    );
  const entries = new Map<string, ScratchRegistryEntry>();
  const entry: ScratchRegistryEntry = {
    id,
    rootPath: planRoot,
    source: { kind: "fork" },
    isolate: options.cwd ? "cwd" : "full",
    layout: options.cwd ? "legacy" : "managed",
    detached: false,
    ownerPid: 999999999,
    status: "running",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  if (!options.orphan && (!options.ownershipOnly || options.lookalikeInventory !== undefined))
    entries.set(id, entry);
  if (!options.ownershipOnly) await mkdir(join(instanceRoot, "root"), { recursive: true });
  const canonicalRoot = await realpath(root);
  const managedRoot = AbsolutePath.make(join(canonicalRoot, "scratch", id, "root"));
  const volumeProvider = options.compatibilityAlias?.volumeProvider;
  const volumeSelector = options.compatibilityAlias?.volumeSelector;
  const creationLabels =
    volumeSelector === undefined
      ? {}
      : (volumeSelector === "podman" && volumeProvider === "podman"
          ? podmanVolumeCreationLabels
          : volumeCreationLabels)(
          {
            ...plan,
            provider: ProviderId.make(volumeSelector === "malformed" ? "docker" : volumeSelector),
            identity: { ...planAppIdentity(plan), dataRoot: AbsolutePath.make(canonicalRoot) },
            extensions: { [SCRATCH_EXTENSION_KEY]: { id } },
          },
          { name: "data", scope: "app", kind: "data" },
        );
  const generation = creationLabels[VOLUME_INSTANCE_LABEL] ?? "generation-1";
  const replacedVolume = {
    ref: { app: id, store: "data", scope: "app" as const },
    identity: {
      coordinationKey: JSON.stringify([
        `endpoint:${options.compatibilityAlias ? "unix:///current.sock" : "lando"}`,
        "data",
      ]),
      nativeName: "data",
      generation,
      ownerRoot: managedRoot,
      origin: "created" as const,
    },
    labels: {
      "dev.lando.scratch": "TRUE",
      "dev.lando.scratch-id": id,
      "dev.lando.data-root": canonicalRoot,
      ...creationLabels,
      ...(volumeSelector === "malformed" ? { [VOLUME_SELECTOR_LABEL]: "malformed" } : {}),
      [VOLUME_INSTANCE_LABEL]: generation,
      ...(volumeProvider === undefined ? {} : { "dev.lando.provider": volumeProvider }),
    },
  };
  const keptContainer = { appId: id, kind: "container" as const, resource: "web", reason: "not owned" };
  const sourceRoot = AbsolutePath.make(join(root, "source-app"));
  if (options.copyFail) {
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, ".lando.yml"), "name: demo\nservices: {}\n");
  }
  let ownership: ReadonlyArray<ResourceOwnership> = options.ownershipOnly
    ? [
        {
          appRoot: managedRoot,
          ownerKey: appIdentityKey("owner", managedRoot),
          providerId: plan.provider,
          appIds: [id],
        },
        {
          appRoot: sourceRoot,
          ownerKey: appIdentityKey("owner", sourceRoot),
          providerId: ProviderId.make("lando"),
          appIds: [AppId.make("scratch-legacy-654321")],
        },
      ]
    : [];
  if (!options.orphan && !options.ownershipOnly && options.skipDesiredPlan !== true)
    await seedScratchPlan(instanceRoot, plan, options.desiredPlanVersion ?? SCRATCH_DESIRED_PLAN_VERSION);
  const store = makeStateStore({ privateFileAccess: ownerOnlyFileAccess });
  const stateStore: StateStoreShape =
    options.buildResultIndexFail === true
      ? {
          ...store,
          open: (spec) =>
            spec.namespace === "build-results-owned"
              ? Effect.fail(
                  new StateStoreError({
                    reason: "lock",
                    operation: "open",
                    message: "build results are locked",
                    remediation: "Restore access to the build cache and retry.",
                  }),
                )
              : store.open(spec),
        }
      : store;
  const marker = podmanStorage("unix:///current.sock").identity;
  const replacedMarker = options.appliedPlan === "replaced-marker";
  const lookalike = options.lookalikeInventory;
  const holdsInventory = options.appliedPlan === "unbound-with-inventory";
  const currentEngine: EngineIdentity = replacedMarker
    ? podmanStorage(marker.endpoint, true).identity
    : holdsInventory || lookalike !== undefined
      ? marker
      : { fingerprint: "current", endpoint: "unix:///current.sock" };
  const recordedEngine: EngineIdentity =
    lookalike === undefined
      ? { fingerprint: "recorded", endpoint: "unix:///recorded.sock" }
      : podmanStorage(marker.endpoint, true).identity;
  const idleBound = options.appliedPlan === "idle-marker" || options.appliedPlan === "idle-unreadable-marker";
  const idleUnbound = options.appliedPlan === "idle-unbound";
  let ready = false;
  // The inventory is the record an explicit destroy may forget and a plain reap may not.
  const inventoryGroup = (engine: EngineIdentity, appId = id) => ({
    engine,
    resources: [
      {
        ...(lookalike === undefined
          ? {
              kind: "container" as const,
              nativeName: `lando-${appId}--web`,
              service: ServiceName.make("web"),
            }
          : {
              kind: "volume" as const,
              nativeName: replacedVolume.identity.nativeName,
              volumeClass: "data" as const,
              volumeScope: "app" as const,
            }),
        appId,
        appRoot: plan.identity?.appRoot ?? plan.root,
        ownerKey: planAppIdentity(plan).ownerKey,
        providerId: plan.provider,
        identityDigest: "digest",
      },
    ],
  });
  let inventoryGroups: ReturnType<typeof inventoryGroup>[] =
    options.foreignInventory === true ? [inventoryGroup(currentEngine), inventoryGroup(recordedEngine)] : [];
  if (holdsInventory) {
    // A same-root group for a sibling does not corroborate the target's coarse summary hint.
    inventoryGroups = [inventoryGroup(currentEngine, AppId.make("scratch-other-654321"))];
    ownership = [{ ...planAppIdentity(plan), providerId: plan.provider, appIds: [id] }];
  }
  if (lookalike === "orphan") {
    ownership = ownership.filter((hints) => !hints.appIds.includes(id));
  } else if (lookalike !== undefined) {
    inventoryGroups = [
      inventoryGroup(recordedEngine),
      ...(lookalike === "mixed" ? [inventoryGroup(currentEngine)] : []),
    ];
  }
  // A reap brings the scratch down three times: stop, destroy, then forget its applied receipt.
  let stopped = false;
  const provider = {
    ...TestRuntimeProvider,
    ...options.images,
    id: plan.provider,
    ...(options.foreignInventory === true ? { engineIdentity: currentEngine } : {}),
    ...(options.appliedPlan === "other-engine"
      ? { engineIdentity: { fingerprint: "current", endpoint: "unix:///current.sock" } }
      : {}),
    ...(options.appliedPlan === "unreadable-marker" ? { readEngineIdentity: Effect.succeed(undefined) } : {}),
    ...(holdsInventory ? { readEngineIdentity: Effect.succeed(marker) } : {}),
    ...(replacedMarker
      ? { engineIdentity: currentEngine, readEngineIdentity: Effect.succeed(currentEngine) }
      : {}),
    ...(lookalike === undefined
      ? {}
      : {
          engineIdentity: currentEngine,
          readEngineIdentity: Effect.succeed(lookalike === "unreadable" ? undefined : currentEngine),
          listVolumes: () =>
            Effect.sync(() => {
              calls.push("orphan-volume:list");
              return calls.includes("orphan-volume:remove") ? [] : [replacedVolume];
            }),
          removeVolume: () =>
            Effect.sync(() => {
              calls.push("orphan-volume:remove");
              return { outcome: "removed" as const };
            }),
        }),
    ...(idleBound || idleUnbound
      ? {
          getStatus: Effect.sync(() => ({ state: ready ? ("running" as const) : ("idle" as const) })),
          ensureReady: Effect.sync(() => {
            ready = true;
            calls.push("ensureReady");
          }),
          readEngineIdentity: Effect.sync(() =>
            ready && options.appliedPlan === "idle-marker" ? marker : undefined,
          ),
        }
      : {}),
    ...(options.offlineNewerReceipt
      ? { isAvailable: Effect.succeed(false), getStatus: Effect.succeed({ state: "idle" as const }) }
      : {}),
    ...(options.changedVolume === true
      ? {
          listVolumes: () =>
            Effect.succeed([
              {
                ref: replacedVolume.ref,
                identity: replacedVolume.identity,
                labels: replacedVolume.labels,
              },
            ]),
          removeVolume: () => Effect.succeed({ outcome: "changed" as const }),
        }
      : {}),
    cleanupOwnedResources: (cleanupRoot: AbsolutePath, request: OwnedResourcesCleanupOptions) =>
      Effect.sync(() => {
        calls.push(`cleanup:${request.appIds?.join(",")}:releaseCaches=${request.releaseCaches}`);
        ownership = ownership.filter((hints) => hints.appRoot !== cleanupRoot);
        return {
          servicesRemoved: [],
          networksRemoved: 0,
          volumesRemoved: { data: 0, cache: 0 },
          ...(options.skippedInventoryContainer === true ? { skipped: [keptContainer] } : {}),
        };
      }),
    bringDown: (target: { readonly app: AppId }, request: BringDownOptions) =>
      Effect.sync(() => {
        const call = request.removeState ? "forget" : stopped ? `destroy:${request.volumes}` : "stop";
        stopped = true;
        calls.push(call);
        return call;
      }).pipe(
        Effect.flatMap((call) =>
          options.fail && call.startsWith("destroy:")
            ? Effect.fail(
                new ProviderUnavailableError({
                  providerId: "lando",
                  operation: "destroy",
                  message: "injected",
                  remediation: "Install or start the `lando` provider and confirm it can perform `destroy`.",
                }),
              )
            : Effect.sync(() => {
                if (call === "forget" && applied?.id === target.app) applied = undefined;
                return {
                  kind: "removed" as const,
                  containers: [],
                  volumesRemoved: { data: 0, cache: 0 },
                  ...(options.skippedContainer === true ? { skipped: [keptContainer] } : {}),
                  ...(options.changedVolume === true && request.volumes === true
                    ? {
                        skipped: [
                          {
                            appId: id,
                            kind: "volume" as const,
                            resource: "data",
                            reason: "volume changed after enumeration",
                          },
                        ],
                      }
                    : {}),
                };
              }),
        ),
      ),
  };
  // The applied receipt a forgetting bring-down removes.
  const hasReceipt =
    options.appliedPlan ??
    (options.mixedAppliedInventory !== undefined ||
      (!options.orphan && !options.ownershipOnly && !options.skipDesiredPlan));
  let applied: AppliedAppPlan | undefined = hasReceipt
    ? appliedPlanRecord({
        ...plan,
        ...(options.appliedPlan === "other-engine"
          ? { engineIdentity: { fingerprint: "old", endpoint: "tcp://secret@old.example:2375" } }
          : {}),
        ...(options.appliedPlan === "unreadable-marker" || idleBound || replacedMarker
          ? { engineIdentity: marker }
          : {}),
        ...(options.mixedAppliedInventory === "connected"
          ? { engineIdentity: marker }
          : options.mixedAppliedInventory === "foreign"
            ? { engineIdentity: podmanStorage(marker.endpoint, true).identity }
            : {}),
        extensions: {
          [SCRATCH_EXTENSION_KEY]: {
            id: options.recordedScratchId ?? id,
            ...(options.cwd ? {} : { projectRoot: planRoot }),
          },
        },
      })
    : undefined;
  const unreadable =
    options.offlineNewerReceipt === undefined
      ? []
      : [
          {
            ...(options.offlineNewerReceipt === "app" ? { appId: plan.id } : {}),
            path: join(root, "applied.json"),
            reason: "newer-version" as const,
            storedVersion: 11,
            supportedVersion: 10,
          },
        ];
  const planStore = makeAppliedPlanStore({ providerId: "lando", layout: "per-app" });
  const planState = makePluginStateStore(stateStore, AbsolutePath.make(root), ownerOnlyFileAccess);
  const mixed =
    options.mixedAppliedInventory === undefined || applied === undefined
      ? undefined
      : await seedMixedDestroyInventory({
          plan: applied,
          state: planState,
          dataRoot: AbsolutePath.make(canonicalRoot),
          provider,
          readPlan: () => applied,
          removePlan: () => {
            applied = undefined;
          },
        });
  const original = podmanStorage(marker.endpoint);
  const replacement = podmanStorage(marker.endpoint, true);
  const survivingVolumes = new Set([original.identity.fingerprint, replacement.identity.fingerprint]);
  let live = original;
  let classified = false;
  const api: EngineHttpApi = {
    request: ({ method, path }) =>
      Effect.sync(() => {
        if (method === "GET" && path === live.path) return live.response;
        if (path !== `/volumes/${replacedVolume.ref.store}`) return { status: 404, body: "" };
        if (method === "GET" && survivingVolumes.has(live.identity.fingerprint)) {
          const response = {
            status: 200,
            body: JSON.stringify({ Name: replacedVolume.ref.store, Labels: replacedVolume.labels }),
          };
          if (options.switchStorage === "volume-inspect") live = replacement;
          return response;
        }
        if (method === "DELETE" && survivingVolumes.delete(live.identity.fingerprint))
          return { status: 204, body: "" };
        return { status: 404, body: "" };
      }),
  };
  const ctx = { providerId: plan.provider, env: {}, remediation: "Reconnect the original scratch store." };
  const storage = makePodmanStorageIdentity(api, marker.endpoint, ctx);
  if (options.appliedRoute !== undefined && applied !== undefined) {
    await Effect.runPromise(
      planStore.persistAppliedPlan(planState, { ...applied, routes: [options.appliedRoute] }),
    );
  }
  const providers = Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      readAppliedPlanStrict: ({ id, provider }) => {
        const issue = unreadable.find(
          (entry) => (entry.appId === undefined || entry.appId === id) && provider === plan.provider,
        );
        return issue === undefined
          ? Effect.succeed(applied?.id === id && applied.provider === provider ? applied : undefined)
          : Effect.fail(
              appliedStateVersionError({
                ...issue,
                providerId: provider,
                operation: "applied-state.read",
                scope: issue.appId === undefined ? "provider" : "app",
              }),
            );
      },
      pruneAppliedPlan: (provider, { appId, appRoot }) =>
        Effect.sync(() => {
          if (applied?.id !== appId || applied.provider !== provider || applied.root !== appRoot)
            return { status: "kept" as const };
          applied = undefined;
          return { status: "removed" as const };
        }),
      appliedStateInventory: (provider) =>
        Effect.succeed({ plans: [], unreadable: provider === plan.provider ? unreadable : [] }),
      appliedPlansFor: () => Effect.sync(() => (applied === undefined ? [] : [applied])),
      appliedState: (lookupRoot, app) => {
        if (options.appliedRoute !== undefined)
          return resolveTeardownEvidence(
            lookupRoot,
            [
              {
                ...provider,
                id: plan.provider,
                appliedStateInventory: planStore.listAppliedPlans(planState, root),
              },
            ],
            app,
          );
        return Effect.gen(function* () {
          if (applied !== undefined)
            return {
              kind: "applied" as const,
              plan: applied,
              ...(holdsInventory ? { ownership } : {}),
              ...(mixed === undefined
                ? {}
                : { ownership: [yield* mixed.store.summary(lookupRoot)].filter(Predicate.isNotUndefined) }),
            };
          const owned =
            mixed === undefined
              ? ownership.filter((hints) => hints.appRoot === lookupRoot)
              : [yield* mixed.store.summary(lookupRoot)].filter(Predicate.isNotUndefined);
          return owned.length === 0
            ? { kind: "absent" as const }
            : { kind: "owned" as const, ownership: owned };
        });
      },
      listResourceOwnership: (provider) =>
        Effect.sync(() => ownership.filter((hints) => hints.providerId === provider)),
      resourceOwnership: (provider, root) => {
        if (mixed === undefined || provider !== plan.provider)
          return Effect.sync(() =>
            ownership.find((hints) => hints.providerId === provider && hints.appRoot === root),
          );
        return mixed.store.summary(root).pipe(
          Effect.map((summary) => {
            if (options.mixedAppliedInventory !== "unbound" || summary === undefined) return summary;
            const { members: _members, ...hint } = summary;
            return hint;
          }),
        );
      },
      list: Effect.succeed(
        lookalike === undefined
          ? [ProviderId.make("docker"), ProviderId.make("lando"), ProviderId.make("podman")]
          : options.compatibilityAlias === undefined
            ? [plan.provider]
            : [plan.provider, ProviderId.make("docker")],
      ),
      select: (target) =>
        Effect.sync(() => {
          if (mixed !== undefined)
            return {
              ...provider,
              readEngineIdentity: mixed.marker.read().pipe(Effect.orElseSucceed(() => undefined)),
              cleanupOwnedResources: mixed.operations.cleanupOwnedResources,
              bringDown: (target, request) =>
                Effect.sync(() => {
                  calls.push(`bring-down:${request.removeState}`);
                }).pipe(Effect.andThen(mixed.operations.bringDown(target, request))),
            } satisfies RuntimeProviderShape;
          if (options.switchStorage === undefined && options.compatibilityAlias === undefined)
            return provider;
          const selectedId = typeof target === "string" ? target : (target?.provider ?? plan.provider);
          const selectedContext = { ...ctx, providerId: selectedId };
          if (
            classified &&
            (options.switchStorage === "reselection" || options.switchStorage === "no-marker-reader")
          )
            live = replacement;
          if (classified && options.switchStorage === "no-marker-reader") {
            const { readEngineIdentity: _readEngineIdentity, ...withoutMarker } = provider;
            return {
              ...withoutMarker,
              removeVolume: () =>
                Effect.sync(() => {
                  survivingVolumes.delete(live.identity.fingerprint);
                  return { outcome: "removed" as const };
                }),
            };
          }
          return {
            ...provider,
            id: selectedId,
            engineIdentity: live.identity,
            readEngineIdentity: storage.read().pipe(Effect.orElseSucceed(() => undefined)),
            ...(options.compatibilityAlias === undefined
              ? {}
              : {
                  listVolumes: () =>
                    Effect.sync(() =>
                      (!options.compatibilityAlias?.ownerUnavailable || selectedId !== plan.provider) &&
                      survivingVolumes.has(live.identity.fingerprint)
                        ? [replacedVolume]
                        : [],
                    ),
                }),
            ...(classified && options.switchStorage === "volume-list"
              ? {
                  listVolumes: () =>
                    Effect.sync(() => {
                      live = replacement;
                      return [replacedVolume];
                    }),
                }
              : {}),
            removeVolume: assembleContainerRuntimeProvider({
              providerId: selectedId,
              providerName: "scratch fixture",
              platform: "linux",
              ctx: selectedContext,
              api,
              endpointNamespace: marker.endpoint,
              podmanStorage: storage,
              ...(options.switchStorage === "volume-list" || options.switchStorage === "volume-inspect"
                ? {}
                : { engineIdentity: live.identity }),
              capabilities: provider.capabilities,
              dialect: { pull: libpodPullDialect, wait: libpodWaitDialect, volumeCreationLabels: () => ({}) },
              appliedState: {
                store: planState,
                load: () => Effect.succeed(undefined),
                persist: () => Effect.die("Unexpected apply"),
                remove: () => Effect.die("Unexpected plan removal"),
                noPlanError: noPlanErrorFactory({ ...selectedContext, implementer: "scratch fixture" }),
              },
            }).operations.removeVolume,
          };
        }),
    }),
  );
  const dependencies = Layer.mergeAll(
    PrivateFileAccessService.layer,
    testEnvironmentResolverLayer,
    FileSystem.layer,
    Layer.succeed(PathsService, makeLandoPaths()),
    Layer.succeed(StateStore, stateStore),
    Layer.succeed(
      EngineRecords,
      EngineRecords.of({
        groups: (provider, root) =>
          mixed !== undefined
            ? provider === plan.provider
              ? mixed.store.load(root).pipe(Effect.map((record) => record?.groups))
              : Effect.succeed(undefined)
            : Effect.sync(() => {
                classified = true;
                return inventoryGroups;
              }),
        forget: (input: ForgetEngineRecordsInput) =>
          mixed !== undefined
            ? mixed.forget(input.root, input.appIds, input.current)
            : Effect.sync((): ReadonlyArray<ForgottenEngineRecords> => {
                const selected = new Set(input.appIds);
                const forgotten = inventoryGroups.filter(
                  (group) =>
                    group.engine.fingerprint !== currentEngine.fingerprint &&
                    group.resources.some((resource) => selected.has(resource.appId)),
                );
                inventoryGroups = inventoryGroups.filter((group) => !forgotten.includes(group));
                return forgotten.map((group) => ({
                  engine: group.engine,
                  resources: group.resources.map((resource) => resource.nativeName),
                }));
              }),
        observe: Effect.die("observe is not used by the destroy fixture"),
      }),
    ),
    providers,
    ScratchResourceScanner.layer.pipe(
      Layer.provide(Layer.mergeAll(providers, Layer.succeed(PathsService, makeLandoPaths()))),
    ),
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({ plan: () => Effect.succeed({ ...plan, valueModel: 1 as const }) }),
    ),
    Layer.succeed(RuntimeCwd, sourceRoot),
    Layer.succeed(
      Scratch.ScratchInitAppPort,
      Scratch.ScratchInitAppPort.of({ initApp: () => Promise.reject(new TypeError("unused recipe")) }),
    ),
    Layer.succeed(
      ScratchRegistry,
      ScratchRegistry.of({
        get: (key) => Effect.sync(() => entries.get(key)),
        list: () => Effect.sync(() => [...entries.values()]),
        read: () =>
          Effect.sync(() => ({ version: SCRATCH_REGISTRY_VERSION, entries: [...entries.values()] })),
        upsert: (...write) =>
          Effect.sync(() => {
            calls.push("registry:upsert");
          }).pipe(
            Effect.andThen(() =>
              options.registryFail
                ? Effect.fail(
                    new ScratchAppError({
                      operation: "registry.write",
                      message: "injected write failure",
                      remediation: "Injected registry write failure for destroy fixture.",
                    }),
                  )
                : planScratchRegistryWrite(entries.get(write[1].id), ...write).pipe(
                    Effect.map((plan) => {
                      if (plan._tag === "Set") entries.set(plan.value.id, plan.value);
                      return undefined;
                    }),
                  ),
            ),
          ),
        remove: (key) =>
          Effect.sync(() => {
            calls.push("registry");
            entries.delete(key);
          }),
      }),
    ),
    Layer.succeed(
      RouterService,
      RouterService.of({
        ...makeTestRouterService(),
        observeRoutes: (_owner, routes) =>
          Effect.succeed({
            configuredAuthorities: [],
            observation: {
              status: "present",
              publications: routes.map((route) => ({
                route,
                authority: { hostname: route.hostname, scheme: "https", port: 8443 },
              })),
            },
          }),
        removeRoutes: withdrawRoutes,
        removeRouteFiles: withdrawRoutes,
        ...(lookalike === undefined
          ? {}
          : {
              reconcileAppNetworks: Effect.sync(() => {
                calls.push("router:reconcile-networks");
                return { failed: [] };
              }),
            }),
      }),
    ),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) =>
          options.postScratchDestroyFail === true && event._tag === "post-scratch-destroy"
            ? Effect.fail(
                new EventError({
                  message: "injected post-scratch-destroy failure",
                  event: event._tag,
                  remediation: "Injected event failure for destroy fixture.",
                }),
              )
            : Effect.sync(() => {
                if (event._tag === "pre-scratch-destroy") stopped = false;
                calls.push(event._tag);
                events.push(event);
                const app = Predicate.hasProperty(event, "app") ? event.app : undefined;
                if (
                  Predicate.hasProperty(app, "kind") &&
                  app.kind === "scratch" &&
                  Predicate.hasProperty(app, "root") &&
                  typeof app.root === "string"
                )
                  rootObservations.push({ tag: event._tag, exists: existsSync(app.root) });
              }),
        subscribe: () => Stream.empty,
        subscribeQueue: Effect.die("unused queue"),
        waitFor: () => Effect.never,
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.never,
        query: () => Effect.succeed([]),
      }),
    ),
    Layer.succeed(
      DataMover,
      DataMover.of({
        transfer: () =>
          options.copyFail
            ? Effect.fail(
                new DataTransferError({
                  operation: "copy",
                  message: "injected copy failure",
                  remediation: "Injected copy failure for destroy fixture.",
                }),
              )
            : Effect.die("unused transfer"),
        prepareServiceTransfer: () => Effect.die("unused prepareServiceTransfer"),
        transferWithProgress: () => Stream.empty,
        read: () => Stream.empty,
        snapshot: () => Effect.die("unused snapshot"),
        restore: () => Effect.die("unused restore"),
        upgradeVolume: () => Effect.die("unused upgrade"),
        resolveSnapshot: () => Effect.die("unused resolve"),
        listSnapshots: (filter) =>
          Effect.sync(() => {
            calls.push("snapshots:list");
            return snapshots.filter((info) => info.owner.ownerKey === filter.ownerKey);
          }),
        removeSnapshot: (handle) =>
          Effect.sync(() => {
            calls.push("snapshot:remove");
            removed.push(handle.id);
          }),
        findOrphanedSnapshots: Effect.succeed([]),
        removeOrphanedSnapshot: () => Effect.void,
        pruneSnapshots: () => Effect.succeed([]),
      }),
    ),
  );
  return {
    id,
    entry,
    plan,
    instanceRoot,
    calls,
    withdrawnOwnerKeys,
    events,
    rootObservations,
    removed,
    entries,
    stateStore,
    inventoryGroups: () => inventoryGroups,
    mixed,
    ownership: () => ownership,
    currentEngine,
    survivingVolumes,
    receipt: () => applied,
    layer: Scratch.layer.pipe(Layer.provideMerge(dependencies)),
  };
};

export const runDestroy = (fixture: Awaited<ReturnType<typeof makeFixture>>, keepVolumes = false) =>
  Effect.runPromise(
    Effect.flatMap(ScratchAppService, (scratch) => scratch.destroy(fixture.id, { keepVolumes })).pipe(
      Effect.provide(fixture.layer),
    ),
  );

import { testEnvironmentResolverLayer } from "../environment-values.ts";
