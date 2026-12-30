import { ConfigTranslatorConflictError, PluginDescriptorMismatchError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { PluginManifest } from "@lando/sdk/schema";
import type { AppFeatureDefinition, LoadedFeature, ServiceFeatureDefinition } from "@lando/sdk/services";
import { Result } from "effect";

type MapSlot =
  | "runtimeProviders"
  | "commands"
  | "configTranslators"
  | "snapshotParticipants"
  | "renderers"
  | "fileSyncEngines"
  | "templateEngines"
  | "certificateAuthorities"
  | "routerServices"
  | "secretStores"
  | "sshServices"
  | "globalServices"
  | "serviceTypes"
  | "loggers"
  | "subscriberFactoryLoaders";

type SlotMap<Slot extends MapSlot> = NonNullable<LandoPluginModule[Slot]>;
type MapKey<MapType> = MapType extends ReadonlyMap<infer Key, unknown> ? Key : never;
type MapValue<MapType> = MapType extends ReadonlyMap<unknown, infer Value> ? Value : never;
type HostMaintainer = NonNullable<LandoPluginModule["hostMaintainers"]>[number];
type DoctorCheck = NonNullable<LandoPluginModule["doctorChecks"]>[number];
type ConfigUpgradeEntry = NonNullable<LandoPluginModule["configUpgrades"]>[number];

export interface PluginCapabilityIndex {
  readonly runtimeProviders: SlotMap<"runtimeProviders">;
  readonly commands: SlotMap<"commands">;
  readonly configTranslators: SlotMap<"configTranslators">;
  readonly snapshotParticipants: SlotMap<"snapshotParticipants">;
  readonly renderers: SlotMap<"renderers">;
  readonly fileSyncEngines: SlotMap<"fileSyncEngines">;
  readonly templateEngines: SlotMap<"templateEngines">;
  readonly certificateAuthorities: SlotMap<"certificateAuthorities">;
  readonly routerServices: SlotMap<"routerServices">;
  readonly secretStores: SlotMap<"secretStores">;
  readonly sshServices: SlotMap<"sshServices">;
  readonly globalServices: SlotMap<"globalServices">;
  readonly serviceTypes: SlotMap<"serviceTypes">;
  readonly serviceFeatures: ReadonlyMap<string, LoadedFeature<ServiceFeatureDefinition>>;
  readonly appFeatures: ReadonlyMap<string, LoadedFeature<AppFeatureDefinition>>;
  readonly loggers: SlotMap<"loggers">;
  readonly subscriberFactoryLoaders: SlotMap<"subscriberFactoryLoaders">;
  readonly hostMaintainers: ReadonlyMap<string, HostMaintainer>;
  readonly doctorChecks: ReadonlyMap<string, DoctorCheck>;
  readonly configUpgrades: ReadonlyMap<string, ConfigUpgradeEntry>;
  readonly manifests: ReadonlyArray<PluginManifest>;
}

/**
 * Index failures: manifest/descriptor disagreement or a duplicate contribution
 * id. Config translator duplicates are reported as `ConfigTranslatorConflictError`
 * naming both producing plugins; no producer wins.
 */
export type PluginCapabilityIndexError = PluginDescriptorMismatchError | ConfigTranslatorConflictError;

interface ContributionRefLike {
  readonly id: string;
}

interface AddContributionsInput<Key, Value> {
  readonly target: Map<Key, Value>;
  readonly entries: Iterable<readonly [Key, Value]>;
  readonly pluginName: string;
  readonly kind: string;
}

const mutableMapFor = <Slot extends MapSlot>(): Map<MapKey<SlotMap<Slot>>, MapValue<SlotMap<Slot>>> =>
  new Map();

const idsOf = (
  contributions: ReadonlyArray<string | ContributionRefLike> | undefined,
): ReadonlyArray<string> =>
  contributions?.map((contribution) => (typeof contribution === "string" ? contribution : contribution.id)) ??
  [];

const keysOf = (contributions: ReadonlyMap<unknown, unknown> | undefined): ReadonlyArray<string> =>
  contributions === undefined ? [] : [...contributions.keys()].map(String);

const sameIds = (declared: ReadonlyArray<string>, provided: ReadonlyArray<string>): boolean => {
  const left = [...declared].sort();
  const right = [...provided].sort();
  return left.length === right.length && left.every((id, index) => id === right[index]);
};

const validateDescriptorIds = (
  module: Pick<LandoPluginModule, "name">,
  kind: string,
  declared: ReadonlyArray<string>,
  provided: ReadonlyArray<string>,
): PluginDescriptorMismatchError | undefined =>
  sameIds(declared, provided)
    ? undefined
    : new PluginDescriptorMismatchError({
        pluginName: module.name,
        kind,
        declared,
        provided,
        message: `Plugin ${module.name} manifest and descriptor disagree for ${kind}.`,
        remediation: `Align ${module.name}'s manifest ${kind} ids with its descriptor ${kind} ids.`,
      });

export const snapshotParticipantLoaders = (
  manifest: PluginManifest,
  loaders: unknown,
): Result.Result<ReadonlyMap<string, () => Promise<unknown>> | undefined, PluginDescriptorMismatchError> => {
  const declared = idsOf(manifest.contributes?.snapshotParticipants);
  const provided = loaders instanceof Map ? keysOf(loaders) : [];
  const mismatch = validateDescriptorIds(manifest, "snapshotParticipants", declared, provided);
  if (mismatch !== undefined) return Result.fail(mismatch);
  if (
    loaders === undefined ||
    (loaders instanceof Map && declared.every((id) => typeof loaders.get(id) === "function"))
  )
    return Result.succeed(loaders);
  return Result.fail(
    new PluginDescriptorMismatchError({
      pluginName: manifest.name,
      kind: "snapshotParticipants",
      declared,
      provided,
      message: `Plugin ${manifest.name} has an invalid snapshot participant registration.`,
      remediation: "Export a snapshotParticipants map with a lazy loader for every declared id.",
    }),
  );
};

const descriptorMismatch = (module: LandoPluginModule): PluginDescriptorMismatchError | undefined => {
  const contributes = module.manifest.contributes;
  const participants = snapshotParticipantLoaders(module.manifest, module.snapshotParticipants);
  return [
    validateDescriptorIds(
      module,
      "providers",
      idsOf(contributes?.providers),
      keysOf(module.runtimeProviders),
    ),
    validateDescriptorIds(module, "commands", idsOf(contributes?.commands), keysOf(module.commands)),
    validateDescriptorIds(
      module,
      "configTranslators",
      idsOf(contributes?.configTranslators),
      keysOf(module.configTranslators),
    ),
    Result.isFailure(participants) ? participants.failure : undefined,
    validateDescriptorIds(module, "renderers", idsOf(contributes?.renderers), keysOf(module.renderers)),
    validateDescriptorIds(
      module,
      "secretStores",
      idsOf(contributes?.secretStores),
      keysOf(module.secretStores),
    ),
    validateDescriptorIds(
      module,
      "fileSyncEngines",
      idsOf(contributes?.fileSyncEngines),
      keysOf(module.fileSyncEngines),
    ),
    validateDescriptorIds(
      module,
      "templateEngines",
      idsOf(contributes?.templateEngines),
      keysOf(module.templateEngines),
    ),
    validateDescriptorIds(
      module,
      "certificateAuthorities",
      idsOf(contributes?.certificateAuthorities),
      keysOf(module.certificateAuthorities),
    ),
    validateDescriptorIds(
      module,
      "routerServices",
      idsOf(contributes?.routerServices),
      keysOf(module.routerServices),
    ),
    validateDescriptorIds(
      module,
      "globalServices",
      idsOf(contributes?.globalServices),
      keysOf(module.globalServices),
    ),
    validateDescriptorIds(
      module,
      "serviceTypes",
      idsOf(contributes?.serviceTypes),
      keysOf(module.serviceTypes),
    ),
    validateDescriptorIds(
      module,
      "serviceFeatures",
      idsOf(contributes?.serviceFeatures),
      keysOf(module.serviceFeatures),
    ),
    validateDescriptorIds(module, "appFeatures", idsOf(contributes?.appFeatures), keysOf(module.appFeatures)),
    validateDescriptorIds(module, "loggers", idsOf(contributes?.loggers), keysOf(module.loggers)),
    validateDescriptorIds(
      module,
      "subscribers",
      idsOf(module.manifest.subscribers),
      keysOf(module.subscriberFactoryLoaders),
    ),
  ].find((error) => error !== undefined);
};

const addContributions = <Key, Value>(
  input: AddContributionsInput<Key, Value>,
): PluginDescriptorMismatchError | undefined => {
  for (const [id, contribution] of input.entries) {
    if (input.target.has(id)) {
      return new PluginDescriptorMismatchError({
        pluginName: input.pluginName,
        kind: input.kind,
        declared: [String(id)],
        provided: [String(id)],
        message: `Plugin ${input.pluginName} duplicates ${input.kind} id ${String(id)}.`,
        remediation: `Rename or remove the duplicate ${input.kind} contribution ${String(id)}.`,
      });
    }
    input.target.set(id, contribution);
  }
  return undefined;
};

const addConfigTranslators = (
  target: Map<string, MapValue<SlotMap<"configTranslators">>>,
  owners: Map<string, string>,
  module: LandoPluginModule,
): ConfigTranslatorConflictError | undefined => {
  for (const [id, loader] of module.configTranslators ?? []) {
    const owner = owners.get(id);
    if (owner !== undefined) {
      return new ConfigTranslatorConflictError({
        message: `Config translator id ${id} is contributed by both ${owner} and ${module.name}.`,
        id,
        translators: [owner, module.name],
        remediation: `Remove or rename the translator ${id} in one of ${owner} or ${module.name}; neither takes precedence.`,
      });
    }
    owners.set(id, module.name);
    target.set(id, loader);
  }
  return undefined;
};

const capabilityIndexCache = new WeakMap<
  ReadonlyArray<LandoPluginModule>,
  Result.Result<PluginCapabilityIndex, PluginCapabilityIndexError>
>();

export const makePluginCapabilityIndex = (
  modules: ReadonlyArray<LandoPluginModule>,
): Result.Result<PluginCapabilityIndex, PluginCapabilityIndexError> => {
  const cached = capabilityIndexCache.get(modules);
  if (cached !== undefined) return cached;
  const computed = computePluginCapabilityIndex(modules);
  capabilityIndexCache.set(modules, computed);
  return computed;
};

const computePluginCapabilityIndex = (
  modules: ReadonlyArray<LandoPluginModule>,
): Result.Result<PluginCapabilityIndex, PluginCapabilityIndexError> => {
  const runtimeProviders = mutableMapFor<"runtimeProviders">();
  const commands = mutableMapFor<"commands">();
  const configTranslators = mutableMapFor<"configTranslators">();
  const snapshotParticipants = mutableMapFor<"snapshotParticipants">();
  const configTranslatorOwners = new Map<string, string>();
  const renderers = mutableMapFor<"renderers">();
  const fileSyncEngines = mutableMapFor<"fileSyncEngines">();
  const templateEngines = mutableMapFor<"templateEngines">();
  const certificateAuthorities = mutableMapFor<"certificateAuthorities">();
  const routerServices = mutableMapFor<"routerServices">();
  const secretStores = mutableMapFor<"secretStores">();
  const sshServices = mutableMapFor<"sshServices">();
  const globalServices = mutableMapFor<"globalServices">();
  const serviceTypes = mutableMapFor<"serviceTypes">();
  const serviceFeatures = new Map<string, LoadedFeature<ServiceFeatureDefinition>>();
  const appFeatures = new Map<string, LoadedFeature<AppFeatureDefinition>>();
  const loggers = mutableMapFor<"loggers">();
  const subscriberFactoryLoaders = mutableMapFor<"subscriberFactoryLoaders">();
  const hostMaintainers = new Map<string, HostMaintainer>();
  const doctorChecks = new Map<string, DoctorCheck>();
  const configUpgrades = new Map<string, ConfigUpgradeEntry>();

  for (const module of modules) {
    const mismatch = descriptorMismatch(module);
    if (mismatch !== undefined) return Result.fail(mismatch);

    const add = <Key, Value>(
      target: Map<Key, Value>,
      entries: Iterable<readonly [Key, Value]>,
      kind: string,
    ): PluginDescriptorMismatchError | undefined =>
      addContributions({ target, entries, pluginName: module.name, kind });
    const owned = <Definition>(entries: ReadonlyMap<string, Definition> | undefined) =>
      Array.from(entries ?? [], ([id, definition]) => [id, { definition, pluginId: module.name }] as const);
    const additions = [
      add(runtimeProviders, module.runtimeProviders ?? [], "providers"),
      add(commands, module.commands ?? [], "commands"),
      add(snapshotParticipants, module.snapshotParticipants ?? [], "snapshotParticipants"),
      add(renderers, module.renderers ?? [], "renderers"),
      add(fileSyncEngines, module.fileSyncEngines ?? [], "fileSyncEngines"),
      add(templateEngines, module.templateEngines ?? [], "templateEngines"),
      add(certificateAuthorities, module.certificateAuthorities ?? [], "certificateAuthorities"),
      add(routerServices, module.routerServices ?? [], "routerServices"),
      add(secretStores, module.secretStores ?? [], "secretStores"),
      add(sshServices, module.sshServices ?? [], "sshServices"),
      add(globalServices, module.globalServices ?? [], "globalServices"),
      add(serviceTypes, module.serviceTypes ?? [], "serviceTypes"),
      add(serviceFeatures, owned(module.serviceFeatures), "serviceFeatures"),
      add(appFeatures, owned(module.appFeatures), "appFeatures"),
      add(loggers, module.loggers ?? [], "loggers"),
      add(subscriberFactoryLoaders, module.subscriberFactoryLoaders ?? [], "subscribers"),
      add(
        hostMaintainers,
        module.hostMaintainers?.map((entry) => [entry.id, entry] as const) ?? [],
        "hostMaintainers",
      ),
      add(
        doctorChecks,
        module.doctorChecks?.map((entry) => [entry.id, entry] as const) ?? [],
        "doctorChecks",
      ),
      add(
        configUpgrades,
        module.configUpgrades?.map((entry) => [entry.id, entry] as const) ?? [],
        "configUpgrades",
      ),
    ];
    const duplicate = additions.find((error) => error !== undefined);
    if (duplicate !== undefined) return Result.fail(duplicate);
    const translatorConflict = addConfigTranslators(configTranslators, configTranslatorOwners, module);
    if (translatorConflict !== undefined) return Result.fail(translatorConflict);
  }

  return Result.succeed({
    runtimeProviders,
    commands,
    configTranslators,
    snapshotParticipants,
    renderers,
    fileSyncEngines,
    templateEngines,
    certificateAuthorities,
    routerServices,
    secretStores,
    sshServices,
    globalServices,
    serviceTypes,
    serviceFeatures,
    appFeatures,
    loggers,
    subscriberFactoryLoaders,
    hostMaintainers,
    doctorChecks,
    configUpgrades,
    manifests: modules.map((module) => module.manifest),
  });
};
