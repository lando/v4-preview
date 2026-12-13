import { validatePluginManifest } from "@lando/engine/operations/plugin-install";
import {
  type PluginUpdateInventoryItem,
  type PluginUpdateMetadata,
  type PluginUpdatePlanRow,
  type PluginUpdateRunner,
  checkCoreReplacement,
  guardCoreReplacement,
  planUpdates,
} from "@lando/engine/operations/update";
import {
  type InstalledPluginRegistryEntry,
  readInstalledPluginRegistry,
} from "@lando/engine/plugins/installed-registry";
import { makeLandoPaths } from "@lando/paths";
import {
  type ConfigError,
  type NotImplementedError,
  ProcessExecError,
  ProcessTimeoutError,
} from "@lando/sdk/errors";
import type { PluginManifest } from "@lando/sdk/schema";
import {
  ConfigService,
  PluginTrustStore,
  ProcessRunner,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import { type NpmRegistryTransport, type SourceStore, makeSourceStore } from "@lando/source-acquisition";
import { parseGitLocator } from "@lando/source-acquisition/locator";
import type { NpmPackument } from "@lando/source-acquisition/npm";
import { Cause, Effect, Exit } from "effect";
import { retainedSourceTransports } from "../../recipes/runtime-sources";
import { pluginAdd } from "./plugin-add";
import { resolveGitUpdate } from "./plugin-git";

export interface PluginUpdateAdapterOptions {
  readonly pluginsRoot?: string;
  readonly userDataRoot?: string;
  readonly cacheRoot?: string;
  readonly registryUrl?: string;
  /** Packument reads for planning; also used as acquisition transport fallback. */
  readonly registryClient?: NpmRegistryTransport;
  readonly sources?: SourceStore;
  readonly stateStore?: StateStoreShape;
  /** Explicit, invocation-local approvals of plugin-name@full-commit. */
  readonly trustGit?: readonly string[];
}

const advertisedMetadata = (packument: NpmPackument): PluginUpdateMetadata => {
  const versions: Record<string, PluginUpdateMetadata["versions"][string]> = {};
  for (const [publishedVersion, npmVersion] of Object.entries(packument.versions ?? {})) {
    const advertised = npmVersion.landoPlugin;
    const name = advertised?.name ?? npmVersion.name;
    const version = advertised?.version ?? npmVersion.version;
    if (name === undefined || version === undefined || advertised?.requires === undefined) continue;
    versions[publishedVersion] = { name, version, requires: advertised.requires };
  }
  return { distTags: packument["dist-tags"] ?? {}, versions };
};

const loadManifest = (path: string): Effect.Effect<PluginManifest | undefined> =>
  Effect.tryPromise(() => validatePluginManifest(path)).pipe(
    Effect.map(({ manifest }) => manifest),
    Effect.catch(() => Effect.succeed(undefined)),
  );

const inventoryFor = Effect.fnUntraced(function* (
  pluginsRoot: string,
  trustStore: typeof PluginTrustStore.Service,
  registryClient: NpmRegistryTransport,
  sources: SourceStore,
  trustGit: readonly string[],
  resolveMetadata = true,
): Effect.fn.Return<
  ReadonlyArray<PluginUpdateInventoryItem & { readonly activation: InstalledPluginRegistryEntry }>
> {
  const registry = yield* Effect.promise(() => readInstalledPluginRegistry(pluginsRoot));
  return yield* Effect.forEach(
    Object.values(registry),
    (entry) =>
      Effect.gen(function* () {
        const manifest = yield* loadManifest(entry.path);
        const base = {
          activation: entry,
          name: entry.name,
          currentVersion: entry.version,
          ...(manifest?.requires === undefined ? {} : { currentRequires: manifest.requires }),
          ...(entry.source === undefined ? {} : { source: entry.source }),
          ...(manifest?.bundled === undefined ? {} : { bundled: manifest.bundled }),
        };
        const mayResolve = resolveMetadata && entry.source !== "linked" && manifest?.bundled !== true;
        if (entry.git !== undefined) {
          const locator = parseGitLocator(entry.git.spec);
          const currentCommit = entry.git.commit;
          const target =
            mayResolve && locator !== undefined
              ? yield* resolveGitUpdate(sources, locator, pluginsRoot, currentCommit, manifest)
              : undefined;
          return {
            ...base,
            requestedSelector: locator?.ref ?? "HEAD",
            git: { currentCommit, ...(target === undefined ? {} : { target }) },
            trusted: target !== undefined && trustGit.includes(`${entry.name}@${target.commit}`),
          };
        }
        const trusted = yield* trustStore
          .isPluginTrusted(entry.name)
          .pipe(Effect.catch(() => Effect.succeed(false)));
        const packument =
          mayResolve && entry.requestedSelector !== undefined && trusted
            ? yield* Effect.tryPromise(() => registryClient.packument(entry.name)).pipe(
                Effect.catch(() => Effect.succeed(undefined)),
              )
            : undefined;
        return {
          ...base,
          ...(entry.requestedSelector === undefined ? {} : { requestedSelector: entry.requestedSelector }),
          trusted,
          ...(packument === undefined ? {} : { metadata: advertisedMetadata(packument) }),
        };
      }),
    { concurrency: "unbounded" },
  );
});

export const makePluginUpdateRunner = Effect.fnUntraced(function* (
  options: PluginUpdateAdapterOptions = {},
): Effect.fn.Return<
  PluginUpdateRunner,
  ConfigError | NotImplementedError,
  ConfigService | PluginTrustStore | ProcessRunner | StateStore
> {
  const config = yield* ConfigService;
  const trustStore = yield* PluginTrustStore;
  const runner = yield* ProcessRunner;
  const context = yield* Effect.context<ProcessRunner | StateStore>();
  let userDataRoot = options.userDataRoot;
  if (userDataRoot === undefined) userDataRoot = yield* config.get("userDataRoot");
  const paths = makeLandoPaths(
    userDataRoot === undefined ? {} : { userDataRoot, sources: { user: false, env: false } },
  );
  const pluginsRoot = options.pluginsRoot ?? paths.pluginsDir;
  const registryUrl = options.registryUrl;
  const bundle = yield* retainedSourceTransports(registryUrl);
  const registryClient = options.registryClient ?? bundle.npmRegistryClient;
  const sources =
    options.sources ??
    makeSourceStore({
      stateStore: options.stateStore ?? (yield* StateStore),
      transports: { ...bundle.transports, npmRegistry: registryClient },
    });

  return (input) =>
    Effect.gen(function* () {
      const inventory = yield* inventoryFor(
        pluginsRoot,
        trustStore,
        registryClient,
        sources,
        options.trustGit ?? [],
        input.upgradePlugins !== false,
      );
      const plan = planUpdates({
        currentCoreVersion: input.currentCoreVersion,
        targetCoreVersion: input.targetCoreVersion,
        selection: input.upgradePlugins === false ? "core" : input.combined ? "all" : "plugins",
        plugins: inventory,
      });
      const plannedRows = plan.rows.filter((row): row is PluginUpdatePlanRow => row.kind === "plugin");
      const plannedBlockCore = plan.rows.some((row) => row.kind === "core" && row.status === "blocked");
      if (input.dryRun) {
        return {
          rows: plannedRows,
          updatedPlugins: [],
          blockCore: plannedBlockCore,
          hasFailures: plan.hasFailures,
        };
      }

      const updatedPlugins: string[] = [];
      const rows: PluginUpdatePlanRow[] = [];
      const byName = new Map(inventory.map((item) => [item.name, item]));
      const expectedRegistry = Object.fromEntries(inventory.map((item) => [item.name, item.activation]));
      for (const row of plannedRows) {
        if (row.status !== "update" || row.targetVersion === undefined || row.selector === undefined) {
          rows.push(row);
          continue;
        }
        const item = byName.get(row.name);
        const git = item?.activation.git;
        const advertised =
          git === undefined ? item?.metadata?.versions[row.targetVersion] : item?.git?.target?.manifest;
        if (
          item === undefined ||
          advertised === undefined ||
          (git !== undefined && row.targetCommit === undefined)
        ) {
          rows.push({ ...row, status: "failed", reason: "metadata-unavailable" });
          continue;
        }
        const addEffect = pluginAdd({
          ...(git !== undefined && row.targetCommit !== undefined
            ? { spec: git.spec, expectedGitCommit: row.targetCommit, trust: true }
            : { spec: `${row.name}@${row.targetVersion}`, requestedSelector: row.selector }),
          pluginsRoot,
          ...(options.cacheRoot === undefined ? {} : { cacheRoot: options.cacheRoot }),
          sources,
          trustStore: new Set(),
          expectedManifest: advertised,
          expectedActivation: item.activation,
          expectedRegistry,
          nonInteractive: true,
        }).pipe(
          Effect.provideService(ConfigService, config),
          Effect.provideService(PluginTrustStore, trustStore),
          Effect.provideService(ProcessRunner, runner),
          Effect.provide(context),
        );
        const exit = yield* Effect.exit(addEffect);
        if (Exit.isSuccess(exit)) {
          expectedRegistry[row.name] = {
            name: exit.value.pluginName,
            version: exit.value.pluginVersion,
            path: exit.value.entry,
            source: "installed",
            ...(git !== undefined && row.targetCommit !== undefined
              ? { git: { spec: git.spec, commit: row.targetCommit } }
              : { requestedSelector: row.selector }),
          };
          updatedPlugins.push(row.name);
          rows.push(row);
        } else {
          const failure = Cause.findErrorOption(exit.cause);
          if (
            failure._tag === "Some" &&
            (failure.value instanceof ProcessExecError || failure.value instanceof ProcessTimeoutError)
          ) {
            return yield* Effect.failCause(exit.cause);
          }
          rows.push({ ...row, status: "failed", reason: "apply-failed" });
        }
      }
      const coreReplacementPrecondition = {
        pluginsRoot,
        currentCoreVersion: input.currentCoreVersion,
        targetCoreVersion: input.targetCoreVersion,
      };
      const blockCore =
        input.combined && (yield* Effect.isFailure(checkCoreReplacement(coreReplacementPrecondition)));
      return {
        rows,
        updatedPlugins,
        blockCore,
        hasFailures: blockCore || plan.hasFailures || rows.some((row) => row.status === "failed"),
        coreReplacementPrecondition,
        guardCoreReplacement: (body) => guardCoreReplacement(coreReplacementPrecondition, body),
      };
    });
});
