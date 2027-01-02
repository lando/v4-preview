import { commandAliasConflictError } from "@lando/engine/operations/reserved-aliases";
import { NotImplementedError } from "@lando/sdk/errors";
import {
  BUILT_IN_COMMAND_META,
  type BuiltInCommandMeta,
  resolveTopLevelAliases,
} from "./built-in-command-meta";
import {
  CommandRegistrationError,
  type LandoCommandSpec,
  notImplementedErrorForMeta,
} from "./spec/command-spec";

export interface BuiltInCommandEntry {
  readonly id: string;
  readonly meta: BuiltInCommandMeta;
  readonly load: () => Promise<LandoCommandSpec>;
}

type IndexedRegistration =
  | { readonly meta: Parameters<typeof resolveTopLevelAliases>[0] }
  | { readonly spec: Parameters<typeof resolveTopLevelAliases>[0] };

const registrationMeta = (entry: IndexedRegistration): Parameters<typeof resolveTopLevelAliases>[0] =>
  "meta" in entry ? entry.meta : entry.spec;

export interface BuiltInCommandIndex<T extends IndexedRegistration> {
  readonly entries: ReadonlyArray<T>;
  readonly byToken: ReadonlyMap<string, T>;
}

export const buildBuiltInCommandIndex = <T extends IndexedRegistration>(
  registrations: ReadonlyArray<readonly [string, T]>,
): BuiltInCommandIndex<T> => {
  const entries: T[] = [];
  const byToken = new Map<string, T>();
  for (const [key, entry] of [...registrations].sort(([left], [right]) => left.localeCompare(right))) {
    const meta = registrationMeta(entry);
    if (key !== meta.id) {
      throw new CommandRegistrationError({
        message: `Built-in command registry key ${key} does not match command spec id ${meta.id}.`,
        commandId: meta.id,
        remediation: `Register ${meta.id} under its canonical registry key.`,
      });
    }
    for (const token of [meta.id, ...resolveTopLevelAliases(meta)]) {
      const owner = byToken.get(token);
      if (owner !== undefined) {
        throw commandAliasConflictError(token, `command ${meta.id}`, registrationMeta(owner).id);
      }
      byToken.set(token, entry);
    }
    entries.push(entry);
  }
  return { entries: Object.freeze(entries), byToken };
};

const loadAppCheckpoint = () => import("./command-specs/app-checkpoint");
const loadAppConfig = () => import("./command-specs/app-config");
const loadAppExec = () => import("./command-specs/app-exec");
const loadAppExtensions = () => import("./command-specs/app-extensions");
const loadAppLifecycle = () => import("./command-specs/app-lifecycle");
const loadAppRemote = () => import("./command-specs/app-remote");
const loadAppShare = () => import("./command-specs/app-share");
const loadAppStorage = () => import("./command-specs/app-storage");
const loadAppWorktree = () => import("./command-specs/app-worktree");
const loadApps = () => import("./command-specs/apps");
const loadAppsInit = () => import("./command-specs/apps-init");
const loadAppsScratch = () => import("./command-specs/apps-scratch");
const loadAppsWorkspace = () => import("./command-specs/apps-workspace");
const loadMetaBasic = () => import("./command-specs/meta-basic");
const loadMetaDoctor = () => import("./command-specs/meta-doctor");
const loadMetaGlobal = () => import("./command-specs/meta-global");
const loadMetaMcp = () => import("./command-specs/meta-mcp");
const loadMetaPlugin = () => import("./command-specs/meta-plugin");
const loadTemplates = () => import("./command-specs/templates");
const loadMetaRecipes = () => import("./command-specs/meta-recipes");
const loadMetaSetup = () => import("./command-specs/meta-setup");

const SPEC_LOADERS: Readonly<Record<string, () => Promise<LandoCommandSpec>>> = {
  "app:agent:skills:install": () => loadAppExtensions().then((m) => m.appAgentSkillsInstallSpec),
  "app:agent:skills:remove": () => loadAppExtensions().then((m) => m.appAgentSkillsRemoveSpec),
  "app:agent:skills:update": () => loadAppExtensions().then((m) => m.appAgentSkillsUpdateSpec),
  "app:cache:refresh": () => loadAppLifecycle().then((m) => m.appCacheRefreshSpec),
  "app:check": () => loadAppLifecycle().then((m) => m.checkSpec),
  "app:checkpoint:create": () => loadAppCheckpoint().then((m) => m.checkpointCreateSpec),
  "app:checkpoint:list": () => loadAppCheckpoint().then((m) => m.checkpointListSpec),
  "app:checkpoint:prune": () => loadAppCheckpoint().then((m) => m.checkpointPruneSpec),
  "app:checkpoint:remove": () => loadAppCheckpoint().then((m) => m.checkpointRemoveSpec),
  "app:checkpoint:restore": () => loadAppCheckpoint().then((m) => m.checkpointRestoreSpec),
  "app:config": () => loadAppConfig().then((m) => m.appConfigSpec),
  "app:config:describe": () => loadAppConfig().then((m) => m.appConfigDescribeSpec),
  "app:config:edit": () => loadAppConfig().then((m) => m.appConfigEditSpec),
  "app:config:explain": () => loadAppConfig().then((m) => m.appConfigExplainSpec),
  "app:config:lint": () => loadAppConfig().then((m) => m.appConfigLintSpec),
  "app:config:migrate": () => loadAppConfig().then((m) => m.appConfigMigrateSpec),
  "app:config:set": () => loadAppConfig().then((m) => m.appConfigSetSpec),
  "app:config:translate": () => loadAppConfig().then((m) => m.appConfigTranslateSpec),
  "app:config:unset": () => loadAppConfig().then((m) => m.appConfigUnsetSpec),
  "app:config:validate": () => loadAppConfig().then((m) => m.appConfigValidateSpec),
  "app:destroy": () => import("./command-specs/app-destroy").then((m) => m.destroySpec),
  "app:exec": () => loadAppExec().then((m) => m.execSpec),
  "app:includes:update": () => loadAppExtensions().then((m) => m.appIncludesUpdateSpec),
  "app:includes:verify": () => loadAppExtensions().then((m) => m.appIncludesVerifySpec),
  "app:info": () => loadAppLifecycle().then((m) => m.infoSpec),
  "app:logs": () => loadAppExec().then((m) => m.logsSpec),
  "app:open": () => loadAppLifecycle().then((m) => m.openSpec),
  "app:pull": () => loadAppRemote().then((m) => m.pullSpec),
  "app:push": () => loadAppRemote().then((m) => m.pushSpec),
  "app:rebuild": () => loadAppLifecycle().then((m) => m.rebuildSpec),
  "app:remote:add": () => loadAppRemote().then((m) => m.remoteAddSpec),
  "app:remote:env:list": () => loadAppRemote().then((m) => m.remoteEnvListSpec),
  "app:remote:list": () => loadAppRemote().then((m) => m.remoteListSpec),
  "app:remote:remove": () => loadAppRemote().then((m) => m.remoteRemoveSpec),
  "app:remote:setup": () => loadAppRemote().then((m) => m.remoteSetupSpec),
  "app:remote:test": () => loadAppRemote().then((m) => m.remoteTestSpec),
  "app:restart": () => loadAppLifecycle().then((m) => m.restartSpec),
  "app:share": () => loadAppShare().then((m) => m.shareSpec),
  "app:share:list": () => loadAppShare().then((m) => m.shareListSpec),
  "app:share:stop": () => loadAppShare().then((m) => m.shareStopSpec),
  "app:shell": () => loadAppExec().then((m) => m.appShellSpec),
  "app:ssh": () => loadAppExec().then((m) => m.sshSpec),
  "app:start": () => loadAppLifecycle().then((m) => m.startSpec),
  "app:trust": () => import("./command-specs/app-trust").then((m) => m.appTrustSpec),
  "app:stop": () => loadAppLifecycle().then((m) => m.stopSpec),
  "app:storage:list": () => loadAppStorage().then((m) => m.storageListSpec),
  "app:storage:prune": () => loadAppStorage().then((m) => m.storagePruneSpec),
  "app:storage:reset": () => loadAppStorage().then((m) => m.storageResetSpec),
  "app:worktree:create": () => loadAppWorktree().then((m) => m.worktreeCreateSpec),
  "app:worktree:destroy": () => loadAppWorktree().then((m) => m.worktreeDestroySpec),
  "app:worktree:list": () => loadAppWorktree().then((m) => m.worktreeListSpec),
  "apps:gc": () => loadApps().then((m) => m.appsGcSpec),
  "apps:create": () => loadTemplates().then((m) => m.createSpec),
  "meta:templates:list": () => loadTemplates().then((m) => m.listSpec),
  "meta:templates:describe": () => loadTemplates().then((m) => m.describeSpec),
  "meta:templates:trust": () => import("./command-specs/template-trust").then((m) => m.templateTrustSpec),
  "meta:templates:validate": () => loadTemplates().then((m) => m.validateSpec),
  "apps:init": () => loadAppsInit().then((m) => m.initSpec),
  "apps:list": () => loadApps().then((m) => m.listSpec),
  "apps:poweroff": () => loadApps().then((m) => m.poweroffSpec),
  "apps:scratch:destroy": () => loadAppsScratch().then((m) => m.appsScratchDestroySpec),
  "apps:scratch:gc": () => loadAppsScratch().then((m) => m.appsScratchGcSpec),
  "apps:scratch:info": () => loadAppsScratch().then((m) => m.appsScratchInfoSpec),
  "apps:scratch:list": () => loadAppsScratch().then((m) => m.appsScratchListSpec),
  "apps:scratch:logs": () => loadAppsScratch().then((m) => m.appsScratchLogsSpec),
  "apps:scratch:run": () => loadAppsScratch().then((m) => m.appsScratchRunSpec),
  "apps:scratch:start": () => loadAppsScratch().then((m) => m.appsScratchStartSpec),
  "apps:scratch:stop": () => loadAppsScratch().then((m) => m.appsScratchStopSpec),
  "apps:workspace:budget": () => loadAppsWorkspace().then((m) => m.workspaceBudgetSpec),
  "apps:workspace:create": () => loadAppsWorkspace().then((m) => m.workspaceCreateSpec),
  "apps:workspace:export": () => loadAppsWorkspace().then((m) => m.workspaceExportSpec),
  "apps:workspace:fetch": () => loadAppsWorkspace().then((m) => m.workspaceFetchSpec),
  "apps:workspace:list": () => loadAppsWorkspace().then((m) => m.workspaceListSpec),
  "apps:workspace:remove": () => loadAppsWorkspace().then((m) => m.workspaceRemoveSpec),
  "apps:workspace:start": () => loadAppsWorkspace().then((m) => m.workspaceStartSpec),
  "apps:workspace:status": () => loadAppsWorkspace().then((m) => m.workspaceStatusSpec),
  "apps:workspace:stop": () => loadAppsWorkspace().then((m) => m.workspaceStopSpec),
  "meta:bun": () => loadMetaBasic().then((m) => m.metaBunSpec),
  "meta:completion": () => loadMetaBasic().then((m) => m.completionSpec),
  "meta:config": () => loadMetaBasic().then((m) => m.metaConfigSpec),
  "meta:doctor": () => loadMetaDoctor().then((m) => m.metaDoctorSpec),
  "meta:events:follow": () => loadMetaBasic().then((m) => m.metaEventsFollowSpec),
  "meta:global:config": () => loadMetaGlobal().then((m) => m.metaGlobalConfigSpec),
  "meta:global:config:describe": () => loadMetaGlobal().then((m) => m.metaGlobalConfigDescribeSpec),
  "meta:global:config:edit": () => loadMetaGlobal().then((m) => m.metaGlobalConfigEditSpec),
  "meta:global:config:set": () => loadMetaGlobal().then((m) => m.metaGlobalConfigSetSpec),
  "meta:global:config:unset": () => loadMetaGlobal().then((m) => m.metaGlobalConfigUnsetSpec),
  "meta:global:config:validate": () => loadMetaGlobal().then((m) => m.metaGlobalConfigValidateSpec),
  "meta:global:destroy": () => loadMetaGlobal().then((m) => m.metaGlobalDestroySpec),
  "meta:global:disable": () => loadMetaGlobal().then((m) => m.metaGlobalDisableSpec),
  "meta:global:enable": () => loadMetaGlobal().then((m) => m.metaGlobalEnableSpec),
  "meta:global:info": () => loadMetaGlobal().then((m) => m.metaGlobalInfoSpec),
  "meta:global:list": () => loadMetaGlobal().then((m) => m.metaGlobalListSpec),
  "meta:global:logs": () => loadMetaGlobal().then((m) => m.globalLogsSpec),
  "meta:global:rebuild": () => loadMetaGlobal().then((m) => m.metaGlobalRebuildSpec),
  "meta:global:reconcile": () => loadMetaGlobal().then((m) => m.metaGlobalReconcileSpec),
  "meta:global:restart": () => loadMetaGlobal().then((m) => m.metaGlobalRestartSpec),
  "meta:global:start": () => loadMetaGlobal().then((m) => m.metaGlobalStartSpec),
  "meta:global:status": () => loadMetaGlobal().then((m) => m.metaGlobalStatusSpec),
  "meta:global:stop": () => loadMetaGlobal().then((m) => m.metaGlobalStopSpec),
  "meta:mcp": () => loadMetaMcp().then((m) => m.metaMcpSpec),
  "meta:install": () => import("./command-specs/meta-install").then((m) => m.installSpec),
  "meta:plugin:add": () => loadMetaPlugin().then((m) => m.pluginAddSpec),
  "meta:plugin:build": () => loadMetaPlugin().then((m) => m.pluginBuildSpec),
  "meta:plugin:link": () => loadMetaPlugin().then((m) => m.pluginLinkSpec),
  "meta:plugin:publish": () => loadMetaPlugin().then((m) => m.pluginPublishSpec),
  "meta:plugin:remove": () => loadMetaPlugin().then((m) => m.pluginRemoveSpec),
  "meta:plugin:test": () => loadMetaPlugin().then((m) => m.pluginTestSpec),
  "meta:plugin:trust": () => loadMetaPlugin().then((m) => m.pluginTrustSpec),
  "meta:plugin:trust-authoring-root": () => loadMetaPlugin().then((m) => m.pluginTrustAuthoringRootSpec),
  "meta:plugin:unlink": () => loadMetaPlugin().then((m) => m.pluginUnlinkSpec),
  "meta:recipes:describe": () => loadMetaRecipes().then((m) => m.metaRecipesDescribeSpec),
  "meta:recipes:list": () => loadMetaRecipes().then((m) => m.metaRecipesListSpec),
  "meta:recipes:validate": () => loadMetaRecipes().then((m) => m.metaRecipesValidateSpec),
  "meta:setup": () => loadMetaSetup().then((m) => m.setupSpec),
  "meta:shellenv": () => loadMetaBasic().then((m) => m.shellenvSpec),
  "meta:snapshots:forget": () => loadMetaBasic().then((m) => m.metaSnapshotsForgetSpec),
  "meta:snapshots:gc": () => loadMetaBasic().then((m) => m.metaSnapshotsGcSpec),
  "meta:sources:gc": () => loadMetaBasic().then((m) => m.metaSourcesGcSpec),
  "meta:uninstall": () => loadMetaBasic().then((m) => m.metaUninstallSpec),
  "meta:update": () => loadMetaBasic().then((m) => m.updateSpec),
  "meta:version": () => loadMetaBasic().then((m) => m.versionSpec),
  "meta:x": () => loadMetaBasic().then((m) => m.metaXSpec),
};

const loadedSpecCache = new Map<string, Promise<LandoCommandSpec>>();

const makeLazyEntry = (meta: BuiltInCommandMeta): BuiltInCommandEntry => {
  const loader = SPEC_LOADERS[meta.id];
  if (loader === undefined) {
    throw new CommandRegistrationError({
      message: `Built-in command ${meta.id} has metadata in built-in-command-meta.ts but no loader in built-in-command-registry.ts.`,
      commandId: meta.id,
      remediation: `Add a loader entry for ${meta.id} in SPEC_LOADERS.`,
    });
  }
  return Object.freeze({
    id: meta.id,
    meta,
    load: () => {
      const cached = loadedSpecCache.get(meta.id);
      if (cached !== undefined) return cached;
      const promise = loader();
      loadedSpecCache.set(meta.id, promise);
      return promise;
    },
  });
};

export const builtInCommandCatalog: Readonly<Record<string, BuiltInCommandEntry>> = Object.freeze(
  Object.fromEntries(
    BUILT_IN_COMMAND_META.map((meta) => {
      const entry = makeLazyEntry(meta);
      return [entry.id, entry] as const;
    }),
  ),
);

const builtInCommandIndex = buildBuiltInCommandIndex(Object.entries(builtInCommandCatalog));

export const builtInCommandEntries: ReadonlyArray<BuiltInCommandEntry> = builtInCommandIndex.entries;

export const unavailableBuiltInCommandIds: ReadonlyArray<string> = builtInCommandEntries
  .filter((entry) => entry.meta.unavailable !== undefined)
  .map((entry) => entry.id);

export const isBuiltInCommandImplemented = (commandId: string): boolean => {
  const meta = builtInCommandCatalog[commandId]?.meta;
  return meta !== undefined && meta.unavailable === undefined && meta.embeddingExempt === undefined;
};

export const resolveBuiltInCommand = (token: string | undefined): BuiltInCommandEntry | undefined =>
  token === undefined ? undefined : builtInCommandIndex.byToken.get(token);

export const loadAllBuiltInCommandSpecs = (): Promise<
  ReadonlyArray<{ readonly entry: BuiltInCommandEntry; readonly spec: LandoCommandSpec }>
> => Promise.all(builtInCommandEntries.map(async (entry) => ({ entry, spec: await entry.load() })));

export const builtInEntryForSpec = (spec: LandoCommandSpec): BuiltInCommandEntry =>
  Object.freeze({
    id: spec.id,
    meta: spec as unknown as BuiltInCommandMeta,
    load: () => Promise.resolve(spec),
  });

export const suggestCommandForSuffix = (
  token: string,
  pluginCommandIds: ReadonlyArray<string> = [],
): string | undefined => {
  const matchesSuffix = (id: string): boolean => {
    const separator = id.indexOf(":");
    return separator >= 0 && id.slice(separator + 1) === token;
  };
  const matches = new Set<string>();
  for (const entry of builtInCommandEntries) {
    if (matchesSuffix(entry.id)) matches.add(entry.id);
  }
  for (const id of pluginCommandIds) {
    if (matchesSuffix(id)) matches.add(id);
  }
  if (matches.size !== 1) return undefined;
  const [match] = matches;
  return match === undefined || unavailableBuiltInCommandIds.includes(match) ? undefined : match;
};

export const notImplementedErrorForCommand = (commandId: string): NotImplementedError => {
  const entry = builtInCommandCatalog[commandId];
  return entry === undefined
    ? new NotImplementedError({
        message: `Command ${commandId} is not implemented.`,
        commandId,
        remediation: "This command is not available. Run `lando --help` to see available commands.",
      })
    : notImplementedErrorForMeta(entry.meta);
};
