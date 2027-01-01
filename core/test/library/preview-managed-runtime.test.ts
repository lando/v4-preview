import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
import { seededEngine } from "@lando/container-runtime/testing/seeded-engine";
import { volumeOwnershipLabels } from "@lando/container-runtime/volume-ownership";
import { type App, openLandoRuntime } from "@lando/core";
import { AbsolutePath, type AppPlan, ProviderId, ServiceName } from "@lando/core/schema";
import {
  AppPlanSanitizer,
  ConfigService,
  ContainerHelperAssets,
  Downloader,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  ProcessRunner,
  RouterService,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/core/services";
import { makeRuntimeProviderRegistry } from "@lando/engine/providers/registry";
import { stubContainerHelper } from "@lando/engine/testing/container-helper";
import { makeLandoPaths } from "@lando/paths";
import { type PodmanApiClient, makeRuntimeProvider, plugin } from "@lando/provider-lando";
import type { LandoPluginContext } from "@lando/sdk/plugins";
import { GlobalConfig, LANDO_DATA_ROOT_LABEL, appliedPlanRecord } from "@lando/sdk/schema";
import { TestRouterService, makeAppPlanFixture } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { layerAt } from "@lando/state-store/service";
import { Effect, Layer, Schema, type Scope, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { makeTestDownloader } from "../../src/testing/downloader.ts";
import { makeTestManagedFileStore } from "../../src/testing/managed-file.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { approvedProjectsLayer } from "../_support/project-approval.ts";

const LANDOFILE = `name: managed-preview
router:
  enabled: false
services:
  web:
    type: node:22
    command: node server.js
    environment:
      TOKEN: \${secret:MANAGED_PREVIEW_TOKEN}
    build:
      artifact:
        - echo built
  db:
    type: redis:7
`;

/** The provider members a preview uses. Each only reads. */
const READS: ReadonlySet<string> = new Set([
  "isAvailable",
  "getStatus",
  "readEngineIdentity",
  "list",
  "inspect",
  "locateVolume",
  "findArtifact",
  "previewApply",
]);

/** Every seam reached that would start, prepare, or change something. A preview reaches none. */
let touched: string[] = [];
const seam =
  (name: string) =>
  (..._args: ReadonlyArray<unknown>): Effect.Effect<never> =>
    Effect.suspend(() => {
      touched.push(name);
      return Effect.die(new Error(`The preview reached ${name}.`));
    });

let root: string;
let roots: Record<"userDataRoot" | "userConfRoot" | "userCacheRoot" | "systemPluginRoot", AbsolutePath>;
let engine: ReturnType<typeof seededEngine>;
/** What the preview planned, as the provider received it. */
let planned: AppPlan | undefined;
let members: Set<string>;

const engineApi = (): PodmanApiClient => {
  const reads = ({ method }: { readonly method: string }) => method === "GET" || method === "HEAD";
  const refused = ({ method, path }: { readonly method: string; readonly path: string }) =>
    seam(`engine ${method} ${path}`)();
  return {
    info: Effect.succeed({ version: { Version: "6.0.2" } }),
    ping: Effect.void,
    request: (input) =>
      (reads(input)
        ? engine.api.request?.({ ...input, path: `/${input.path.replace(/^\/(libpod\/(?=images))?/u, "")}` })
        : undefined) ?? refused(input),
    stream: (input) =>
      (reads(input) ? engine.api.stream?.(input) : undefined) ?? Stream.fromEffect(refused(input)),
  };
};

/** Records each provider member used, and the plan a preview asks about. */
const watched = <P extends RuntimeProviderShape>(provider: P): P =>
  new Proxy(provider, {
    get: (target, member, receiver) => {
      const value: unknown = Reflect.get(target, member, receiver);
      if (typeof value === "function")
        return (...args: ReadonlyArray<unknown>) => {
          members.add(String(member));
          if (member === "previewApply") planned = args[0] as AppPlan;
          return Reflect.apply(value, target, args);
        };
      return Effect.isEffect(value)
        ? Effect.suspend(() => {
            members.add(String(member));
            return value;
          })
        : value;
    },
  });

/** The provider as Lando builds it for its own runtime, whose service answers. */
const managedPlugin = () => {
  const id = ProviderId.make("lando");
  const contribution = plugin.runtimeProviders?.get(id);
  if (contribution === undefined) throw new TypeError("provider-lando contributes no provider");
  const make = Effect.fnUntraced(function* (ctx: LandoPluginContext) {
    const paths = yield* PathsService;
    return watched(
      yield* makeRuntimeProvider({
        platform: "linux",
        arch: "x64",
        env: {},
        stateDir: join(paths.roots.userDataRoot, "providers"),
        userDataRoot: paths.roots.userDataRoot,
        appliedPlanState: ctx.stateStore,
        appliedPlanStateDir: paths.pluginStateDir(plugin.name),
        runtimeBinDir: paths.runtimeBinDir,
        runtimeRunDir: paths.runtimeRunDir,
        runtimeStorageDir: paths.runtimeStorageDir,
        runtimeConfigDir: paths.runtimeConfigDir,
        providerSocketPath: paths.providerSocketPath,
        providerPidPath: paths.providerPidPath,
        nftCacheDir: paths.toolDownloadsDir("nft"),
        sanitizeAppliedPlan: appliedPlanRecord,
        podmanApiFactory: engineApi,
        podmanService: {
          launch: seam("service launch"),
          terminate: seam("service termination"),
          isAlive: () => Effect.succeed(true),
        },
        rootlessProbes: {
          probe: () => {
            touched.push("rootless preflight");
            throw new Error("The preview reached the rootless preflight.");
          },
        },
        runtimeLock: seam("runtime launch lock"),
        runtimeGenerationStore: {
          get: seam("runtime generation read")(),
          set: seam("runtime generation write"),
        },
        artifactDownload: seam("artifact download"),
        runtimeBundleDownloader: { download: seam("runtime bundle download")() },
        locateContainerHelper: () => Effect.succeed(stubContainerHelper("/helper")),
        resolveContainerHelper: seam("container helper delivery"),
      }),
    );
  });
  return { ...plugin, runtimeProviders: new Map([[id, { ...contribution, make }]]) };
};

/** Lando's records on disk, which a preview may read but neither lock nor write. */
const stateLayer = () =>
  Layer.effect(
    StateStore,
    Effect.map(StateStore, (store) =>
      StateStore.of({
        open: (spec) =>
          store.open(spec).pipe(
            Effect.map((bucket) => {
              const write = seam(`state write ${spec.key}`);
              return {
                ...bucket,
                set: write,
                update: write,
                modify: write,
                mutate: write,
                transition: write,
                remove: write(),
              };
            }),
          ),
        withLock: (key) => seam(`state lock ${key}`)(),
      }),
    ),
  ).pipe(Layer.provide(layerAt(roots, { writer: "test" })));

const registryLayer = () => {
  const config = Schema.decodeUnknownSync(GlobalConfig)({ telemetry: { enabled: false } });
  return makeRuntimeProviderRegistry([managedPlugin()], ownerOnlyFileAccess).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AppPlanSanitizer, { sanitizeForPersistence: appliedPlanRecord }),
        Layer.succeed(ConfigService, {
          load: Effect.succeed(config),
          get: (key) => Effect.succeed(config[key]),
        }),
        Layer.succeed(Downloader, {
          ...Effect.runSync(makeTestDownloader()).service,
          download: seam("download"),
        }),
        Layer.succeed(HttpClient.HttpClient, HttpClient.make(seam("http request"))),
        Layer.succeed(ContainerHelperAssets, {
          locate: () => Effect.succeed(stubContainerHelper("/helper")),
          resolve: seam("container helper delivery"),
        }),
        Layer.succeed(ManagedFileService, Effect.runSync(makeTestManagedFileStore()).service),
        Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", env: {}, ...roots })),
        Layer.succeed(PluginRegistry, {
          list: Effect.succeed([plugin.manifest]),
          load: () => Effect.succeed(plugin.manifest),
          loadServiceType: () => Effect.die("unused"),
          loadServiceFeature: () => Effect.die("unused"),
          loadAppFeature: () => Effect.die("unused"),
        }),
        stateLayer(),
      ),
    ),
  );
};

const withApp = <A, E>(use: (app: App) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(
    Effect.scoped(
      openLandoRuntime({
        cwd: join(root, "app"),
        config: roots,
        plugins: {
          policy: "bundled-only",
          layers: [
            approvedProjectsLayer,
            registryLayer(),
            stateLayer(),
            Layer.succeed(RouterService, RouterService.of(TestRouterService)),
            Layer.succeed(ProcessRunner, {
              // Planning asks which checkout the app is in; this one is in none.
              run: (command) =>
                command.cmd === "git" && command.args?.includes("--no-optional-locks")
                  ? Effect.succeed({ exitCode: 128, stdout: "", stderr: "" })
                  : seam(`host process ${command.cmd}`)(),
              stream: () => Stream.fromEffect(seam("host process")()),
              streamWithExit: () => Stream.fromEffect(seam("host process")()),
            }),
          ],
        },
      }).pipe(
        Effect.flatMap((runtime) => runtime.app()),
        Effect.flatMap(use),
      ),
    ),
  );

const files = async () => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Promise.all(
    entries
      .map((entry) => ({ path: join(entry.parentPath, entry.name), file: entry.isFile() }))
      .sort((a, b) => a.path.localeCompare(b.path))
      .map(async ({ path, file }) => [path, file ? await readFile(path, "base64") : ""]),
  );
};

const operations = ["start", "restart", "rebuild"] as const;

/** Previews, and proves that nothing on disk changed and no seam that can change something was reached. */
const preview = async (operation: (typeof operations)[number], services?: readonly ServiceName[]) => {
  // Resolving the app caches its plan in the background; closing the runtime finishes that write.
  await withApp(() => Effect.void);
  const before = await files();
  const result = await withApp((app) => {
    members.clear();
    return app.previewChanges({ operation, ...(services === undefined ? {} : { services }) });
  });
  expect(touched).toEqual([]);
  expect(await files()).toEqual(before);
  expect([...members].filter((member) => !READS.has(member))).toEqual([]);
  expect(result).toMatchObject({ runtime: "running", operation });
  return result;
};

const OLD = ServiceName.make("old");
const beforeDataRoots = ({ identity, ...plan }: AppPlan): AppPlan => {
  if (identity === undefined) throw new TypeError("The plan has no identity.");
  const { dataRoot: _unrecorded, ...recorded } = identity;
  const [service] = Object.values(plan.services);
  if (service === undefined) throw new TypeError("The plan has no services.");
  return {
    ...plan,
    identity: recorded,
    services: { ...plan.services, [OLD]: { ...service, name: OLD, mounts: [] } },
  };
};

/**
 * Puts the app on the engine and in Lando's records, as a finished start leaves it: the current one, or
 * one from before Lando recorded data roots that also ran a service the app no longer has.
 */
const startedApp = async (version: "current" | "before-data-roots" = "current") => {
  await preview("start");
  if (planned === undefined) throw new TypeError("The preview asked the provider about no plan.");
  const plan = version === "current" ? planned : beforeDataRoots(planned);
  engine = seededEngine(
    plan,
    Object.values(plan.services).map((service) => ({ service })),
  );
  for (const { artifact } of Object.values(plan.services))
    if (artifact?.kind === "ref")
      engine.engine.assets.images.set(artifact.ref, { Id: "sha256:image", Size: 1, Config: { Labels: {} } });
  for (const store of plan.stores)
    engine.engine.assets.volumes.set(store.name, {
      Name: store.name,
      Labels: {
        ...volumeOwnershipLabels(plan, store),
        [VOLUME_INSTANCE_LABEL]: "00000000-0000-4000-8000-000000000001",
      },
    });
  await Effect.runPromise(
    Effect.gen(function* () {
      const paths = makeLandoPaths({ platform: "linux", env: {}, ...roots });
      const engineIdentity = yield* makePodmanStorageIdentity(engineApi(), paths.providerSocketPath, {
        providerId: "lando",
      }).read();
      if (engineIdentity === undefined) throw new TypeError("The seeded engine has no storage marker.");
      const state = makePluginStateStore(
        yield* StateStore,
        AbsolutePath.make(paths.pluginStateDir(plugin.name)),
        ownerOnlyFileAccess,
      );
      yield* makeAppliedPlanStore({ providerId: "lando", layout: "per-app" }).persistAppliedPlan(
        state,
        appliedPlanRecord({ ...plan, engineIdentity }),
      );
    }).pipe(Effect.provide(layerAt(roots, { writer: "test" }))),
  );
};

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-preview-managed-")));
  const at = (name: string) => AbsolutePath.make(join(root, name));
  roots = {
    userDataRoot: at("data"),
    userConfRoot: at("conf"),
    userCacheRoot: at("cache"),
    systemPluginRoot: at("plugins"),
  };
  await Bun.write(join(root, "app", ".lando.yml"), LANDOFILE);
});
beforeEach(() => {
  engine = seededEngine(makeAppPlanFixture({}), []);
  touched = [];
  members = new Set();
});
afterAll(() => rm(root, { recursive: true, force: true }));

test.each(operations)("a %s preview of an app with no containers only reads", async (operation) => {
  const { services } = await preview(operation);
  expect(services).toEqual([
    { service: "web", action: "create" },
    { service: "db", action: "create" },
  ]);
});

test.each(operations)("a %s preview of a running app only reads", async (operation) => {
  await startedApp();
  const { services } = await preview(operation);
  expect(services.map(({ service }) => service)).toEqual(["web", "db"]);
  expect(services.map(({ action }) => action)).not.toContain("create");
});

test.each(operations)("a %s preview of one running service only reads", async (operation) => {
  await startedApp();
  const { services } = await preview(operation, [ServiceName.make("web")]);
  expect(services.map(({ service }) => service)).toEqual(["web"]);
});

test.each(operations)(
  "a %s preview accepts containers from before data roots were recorded",
  async (operation) => {
    await startedApp("before-data-roots");
    const whole = await preview(operation);
    expect(whole.services.map(({ action }) => action)).toEqual(["replace", "replace"]);
    expect(whole.removed).toEqual([{ service: "old", observed: true }]);
    const selected = await preview(operation, [ServiceName.make("web")]);
    expect(selected.services).toMatchObject([{ service: "web", action: "replace" }]);
  },
);

test.each(["web", "old"])(
  "a preview refuses the %s container when it names another data root",
  async (service) => {
    await startedApp("before-data-roots");
    const container = engine.engine.containers.get(`lando-managed-preview--${service}`);
    Object.assign(container?.config.Labels ?? {}, { [LANDO_DATA_ROOT_LABEL]: "/another/data/root" });
    const refused = await withApp((app) => Effect.flip(app.previewChanges({ operation: "start" })));
    expect(refused).toMatchObject({ _tag: "ProviderUnavailableError" });
  },
);

test("a real start of the same app prepares the runtime first", async () => {
  await withApp((app) => Effect.exit(app.start()));
  expect(touched).toEqual(["runtime launch lock"]);
});
