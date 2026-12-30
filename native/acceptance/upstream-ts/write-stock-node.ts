// Copy this entry point to the root of the pinned upstream checkout and
// compile it with Bun. Run it only against a private disposable /tmp fixture:
// env -i write-stock-node APP_ROOT DATA_ROOT APP_NAME web hugo
// env -i write-stock-node APP_ROOT DATA_ROOT APP_NAME SERVICE_NAME [22|24|26] [placed|other-endpoint|lock-entry|bad-router|bad-endpoint|bad-port|bad-listener]
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { APPLIED_STATE_VERSION, makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { makeAppliedPlanCache } from "@lando/container-runtime/applied-plan-cache";
import { podmanEngineIdentity } from "@lando/container-runtime/engine-identity";
import * as Registry from "@lando/engine/plugins/registry";
import * as FileSystem from "@lando/engine/services/file-system";
import * as Planner from "@lando/engine/services/planner";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { makeLandoPathsFromRoots } from "@lando/paths";
import { linuxPodmanCapabilities } from "@lando/provider-podman";
import { AbsolutePath, ProviderId, ServiceName } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { plugin as serviceLando } from "@lando/service-lando";
import { makeStateStore } from "@lando/state-store";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";
import { HostProviderOverride } from "./engine/src/providers/host-provider.ts";
import * as PlanSanitizer from "./engine/src/subsystems/host-proxy/plan-sanitizer-live.ts";
import { makeTestRuntimeProviderRegistry } from "./sdk/src/test/runtime-provider-registry.ts";

// SHA-256 of the expanded .lando.yml from the pinned compiled TS
// `apps:init . --recipe hugo --name=stock-hugo --yes --format=json`.
const stockHugoDigest = "9ed24fdff50ba739a7ad4b51ad1012fefd1b1500209ff9e3fdd14a1b8f766471";
const hugoScaffold = {
  archetypes: ["default.md"],
  content: ["_index.md"],
  layouts: ["baseof.html", "home.html", "list.html", "single.html"],
};

const syntheticSlug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

const ownedDirectory = async (path: string, uid: number) => {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== uid || (await realpath(path)) !== path) {
    throw new Error("Expected a canonical directory owned by the current user.");
  }
  return info;
};

const writeStockNode = async (args: readonly string[]) => {
  const [root, dataRoot, name, service, major = "22", control] = args;
  const hugo = major === "hugo";
  if (
    process.platform !== "linux" ||
    APPLIED_STATE_VERSION !== 28 ||
    Object.keys(process.env).length !== 0 ||
    args.length < 4 ||
    args.length > 6 ||
    (control !== undefined && !["placed", "other-endpoint", "lock-entry", "bad-router", "bad-endpoint", "bad-port", "bad-listener"].includes(control)) ||
    root === undefined ||
    dataRoot === undefined ||
    name === undefined ||
    service === undefined ||
    root === dataRoot ||
    !syntheticSlug.test(name) ||
    !syntheticSlug.test(service) ||
    (hugo ? service !== "web" || control !== undefined : !["22", "24", "26"].includes(major))
  ) {
    throw new Error("Expected Linux v28, an empty environment and APP_ROOT DATA_ROOT APP_NAME SERVICE_NAME [22|24|26|hugo] [invalid-control].");
  }

  const parent = dirname(root);
  const uid = process.getuid?.();
  if (uid === undefined || dirname(parent) !== "/tmp" || dirname(dataRoot) !== parent) {
    throw new Error("Expected app and data siblings inside a private disposable /tmp directory.");
  }
  const parentInfo = await ownedDirectory(parent, uid);
  if ((parentInfo.mode & 0o777) !== 0o700) throw new Error("Expected a mode-0700 disposable parent.");
  await ownedDirectory(root, uid);
  await ownedDirectory(dataRoot, uid);
  if ((await readdir(dataRoot)).length !== 0) throw new Error("Expected an empty disposable data root.");

  const entries = await readdir(root);
  const generatedScaffold = hugo && Bun.deepEquals(entries.sort(), [".lando.yml", "archetypes", "content", "hugo.toml", "layouts"]);
  if (!generatedScaffold && (entries.length !== 1 || entries[0] !== ".lando.yml")) {
    throw new Error("Expected only the canonical synthetic Landofile or its Hugo init scaffold.");
  }
  if (generatedScaffold) {
    for (const [dir, files] of Object.entries(hugoScaffold)) {
      const path = join(root, dir);
      await ownedDirectory(path, uid);
      if (!Bun.deepEquals((await readdir(path)).sort(), files)) throw new Error("Unexpected Hugo scaffold entries.");
    }
    for (const path of ["hugo.toml", ...Object.entries(hugoScaffold).flatMap(([dir, files]) => files.map((file) => join(dir, file)))]) {
      const info = await lstat(join(root, path));
      if (!info.isFile() || info.uid !== uid || info.nlink !== 1) throw new Error("Expected an owned regular scaffold file.");
    }
  }
  const file = join(root, ".lando.yml");
  const fileInfo = await lstat(file);
  if (!fileInfo.isFile() || fileInfo.uid !== uid || fileInfo.nlink !== 1 || fileInfo.size > (hugo ? 4096 : 1024)) {
    throw new Error("Expected a small owned canonical Landofile.");
  }
  const content = await readFile(file, "utf8");
  const value: unknown = Bun.YAML.parse(content);
  if (hugo) {
    const normalized = content.replace(`\nname: ${name}\n`, "\nname: stock-hugo\n");
    const digest = new Bun.CryptoHasher("sha256").update(normalized).digest("hex");
    if (!content.includes(`\nname: ${name}\n`) || digest !== stockHugoDigest) {
      throw new Error("Expected the pinned stock Hugo init Landofile.");
    }
  } else if (!Bun.deepEquals(value, { name, services: { [service]: { type: `node:${major}` } } })) {
    throw new Error("Expected the literal synthetic one-service Landofile.");
  }

  const roots = {
    userConfRoot: join(dataRoot, "config"),
    userCacheRoot: join(dataRoot, "cache"),
    userDataRoot: dataRoot,
    systemPluginRoot: join(dataRoot, "system-plugins"),
  };
  const paths = makeLandoPathsFromRoots(roots, "linux");
  const provider = ProviderId.make("podman");
  const syntheticAccount = {
    username: "synthetic",
    uid: 1000,
    gid: 1000,
    homedir: join(parent, "synthetic-home"),
    shell: null,
  };
  const write = Effect.gen(function* () {
    const privateFileAccess = yield* PrivateFileAccessService;
    const stateStore = makeStateStore({ privateFileAccess, roots });
    const planningLayers = Layer.mergeAll(
      FileSystem.layer,
      Registry.layerWith({ user: false, app: false }, [serviceLando]),
      Layer.succeed(PathsService, paths),
      Layer.succeed(StateStore, stateStore),
    );
    const scoped = yield* loadAuthoredDocuments([{ file, value, content }], { appRoot: root, file });
    const plan = yield* Planner.AppPlanner.use((planner) =>
      planner.plan(scoped, {
        purpose: "create",
        readOnly: true,
        capabilities: { placed: { provider, capabilities: linuxPodmanCapabilities } },
      }),
    ).pipe(
      Effect.provide(Planner.layer.pipe(Layer.provide(planningLayers))),
      Effect.provideService(HostProviderOverride, provider),
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          select: () => Effect.die("Unexpected live provider selection in stock fixture."),
        }),
      ),
    );
    const plannedService = plan.services[ServiceName.make(service)];
    const type = hugo ? "static:nginx" : `node:${major}`;
    if (
      plan.provider !== provider ||
      plan.id !== name ||
      plan.root !== root ||
      plan.identity?.dataRoot !== dataRoot ||
      plannedService?.provider !== provider ||
      plannedService.type !== type ||
      plannedService.environment.LANDO_HOST_USER !== syntheticAccount.username ||
      plannedService.environment.LANDO_HOST_HOME !== syntheticAccount.homedir ||
      plannedService.environment.LANDO_HOST_UID !== String(syntheticAccount.uid) ||
      plannedService.environment.LANDO_HOST_GID !== String(syntheticAccount.gid) ||
      Object.keys(plan.services).length !== (hugo ? 2 : 1) ||
      (hugo && plan.services[ServiceName.make("builder")]?.type !== "node:lts")
    ) {
      throw new Error("Stock planner returned an unexpected app, provider, identity or service.");
    }
    const pluginRoot = AbsolutePath.make(paths.pluginStateDir("@lando/provider-podman"));
    const pluginStore = makePluginStateStore(stateStore, pluginRoot, privateFileAccess, { writer: "4.0.0-dev" });
    const applied = makeAppliedPlanStore({ providerId: "podman", layout: "record" });
    const persist = applied.persistAppliedPlan;
    const path = join(pluginRoot, "applied-plans.json");
    const placed = control === "placed" || control === "other-endpoint" || control === "lock-entry";
    if (placed) {
      const endpoint = control === "other-endpoint" ? join(parent, "other/podman/podman.sock")
        : join(parent, "runtime/podman/podman.sock");
      // The cached writer receives a synthetic placement tuple, not an observation.
      const engineIdentity = podmanEngineIdentity({
        host: { hostname: "fixture-engine" }, store: { graphRoot: join(parent, "synthetic-store") },
      }, `unix://${endpoint}`);
      if (engineIdentity === undefined) throw new Error("Could not construct the synthetic placement.");
      const cache = makeAppliedPlanCache({
        providerId: provider, providerName: "Podman", appliedPlanState: pluginStore, engineIdentity,
        load: applied.loadAppliedPlanStrict, persist, remove: applied.removeAppliedPlan,
      });
      yield* cache.rememberPlan(plan, { complete: true }).pipe(Effect.provide(PlanSanitizer.layer));
    } else {
      yield* persist(pluginStore, plan).pipe(Effect.provide(PlanSanitizer.layer));
    }
    const decoded = yield* applied.loadAppliedPlanStrict(pluginStore, plan.id);
    if (decoded === undefined || decoded.id !== plan.id || "events" in decoded || placed !== (decoded.engineIdentity !== undefined)) {
      throw new Error("Upstream applied-state read-back did not return the expected plan.");
    }
    if (control === "lock-entry") {
      yield* Effect.promise(() => mkdir(join(pluginRoot, "locks", "active-fixture.lock"), { mode: 0o700 }));
    }
    // Optional invalid controls derive from this verified, disposable receipt.
    // Only the fixture writer changes these bytes. Stock fixtures stay verbatim.
    if (control?.startsWith("bad-")) {
      const frame = JSON.parse(yield* Effect.promise(() => readFile(path, "utf8")));
      const record = frame.data[name];
      if (control === "bad-router") record.router = {};
      if (control === "bad-endpoint") record.services[service].endpoints = [null];
      if (control === "bad-port") record.services[service].plannedPort = -1;
      if (control === "bad-listener") record.services[service].listenerAuthority.daemon = "";
      yield* Effect.promise(() => writeFile(path, JSON.stringify(frame), { flag: "w", mode: 0o600 }));
    }
    return path;
  });
  // Stock Node planning obtains account facts through os.userInfo in more
  // than one planner phase. Replace that one observation in this single-use
  // fixture process, then restore it. No stock plan fields are rewritten.
  const originalUserInfo = os.userInfo;
  Object.assign(os, { userInfo: () => syntheticAccount });
  syncBuiltinESMExports();
  try {
    return await Effect.runPromise(write.pipe(Effect.provide(PrivateFileAccessService.layer)));
  } finally {
    os.userInfo = originalUserInfo;
    syncBuiltinESMExports();
  }
};

try {
  console.log(await writeStockNode(process.argv.slice(2)));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not write the synthetic upstream receipt.");
  process.exitCode = 1;
}
