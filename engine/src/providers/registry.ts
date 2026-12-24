import { inventoryProtectsApp, protectedSlotError } from "@lando/container-runtime/applied-state";
import {
  hasResourceOwnershipRecords,
  listResourceOwnershipRecords,
} from "@lando/container-runtime/provider-assembly";
import { redactProviderError } from "@lando/redaction/provider-error";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import {
  NoProviderInstalledError,
  PluginDescriptorMismatchError,
  ProviderUnavailableError,
} from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  type AppCoordinate,
  AppId,
  type AppPlanBase,
  type AppRef,
  type PluginManifest,
  ProviderId,
  appIdentityKey,
  appliedPlanKey,
} from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  type AppliedPlanLookup,
  ConfigService,
  ContainerHelperAssets,
  Downloader,
  EventService,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  type PruneAppliedPlanTarget,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Layer, Option, Result, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { bundledPluginModules } from "../composition.ts";
import { makePublishRender } from "../lifecycle/publish-render.ts";
import { pendingStartAtRoot } from "../operations/accelerated-start-record.ts";
import { canonicalMissingAppRoot } from "../operations/app-mutation-lock.ts";
import { makeLandoPluginContext } from "../plugins/context.ts";
import { PluginContributionGraph } from "../plugins/contribution-graph.ts";
import { makePluginCapabilityIndex } from "../plugins/module-set.ts";
import { scratchIdForInstanceRoot } from "../scratch-app/identity.ts";
import { GlobalConfigSources } from "../services/config.ts";
import { resolveScopedHostEnv } from "../services/host-execution-context.ts";
import { captureHostProbeRunners } from "../subsystems/healthcheck/attempt.ts";
import { TeardownProvider } from "./app-placement.ts";
import {
  observeProviderRuntime,
  resolveAppliedPlanEvidence,
  resolveTeardownEvidence,
} from "./applied-state-resolution.ts";
import { EngineRecords, makeEngineRecords } from "./engine-records.ts";
import { hostProviderId } from "./host-provider.ts";
import { makeProviderFactory } from "./make-provider.ts";
import { makeAppliedStateProvider } from "./registry-evidence.ts";

const isPluginModule = (candidate: unknown): candidate is LandoPluginModule =>
  typeof candidate === "object" &&
  candidate !== null &&
  "name" in candidate &&
  typeof candidate.name === "string" &&
  "manifest" in candidate &&
  typeof candidate.manifest === "object" &&
  candidate.manifest !== null &&
  (!("runtimeProviders" in candidate) || candidate.runtimeProviders instanceof Map);

const extractPluginModule = (raw: unknown): LandoPluginModule | undefined => {
  if (isPluginModule(raw)) return raw;
  if (typeof raw !== "object" || raw === null) return undefined;
  if ("default" in raw && isPluginModule(raw.default)) return raw.default;
  if ("plugin" in raw && isPluginModule(raw.plugin)) return raw.plugin;
  return undefined;
};

const manifestProviderIds = (manifest: PluginManifest): ReadonlyArray<ProviderId> =>
  (manifest.contributes?.providers ?? []).map((entry) =>
    ProviderId.make(typeof entry === "string" ? entry : entry.id),
  );

const toProviderUnavailable = (cause: unknown) =>
  new ProviderUnavailableError({
    providerId: "unknown",
    operation: "list",
    message: "Unable to list runtime provider plugins.",
    cause,
    remediation:
      "Run lando doctor and repair the provider plugin manifest or import reported by the cause before retrying.",
  });

export const makeRuntimeProviderRegistry = (
  modules: ReadonlyArray<LandoPluginModule>,
  privateFileAccess: PrivateFileAccess,
) => {
  const capabilityIndex = makePluginCapabilityIndex(modules);

  return Layer.unwrap(
    Effect.gen(function* () {
      const configService = yield* ConfigService;
      const captured = yield* Effect.serviceOption(GlobalConfigSources);
      const graph = yield* Effect.serviceOption(PluginContributionGraph);
      const pluginRegistry = yield* PluginRegistry;
      const eventService = yield* Effect.serviceOption(EventService);
      const downloader = yield* Downloader;
      const containerHelperAssets = yield* ContainerHelperAssets;
      const managedFileService = yield* ManagedFileService;
      const paths = yield* PathsService;
      const capturedEnv = yield* resolveScopedHostEnv(
        captured._tag === "Some" ? captured.value.env : undefined,
      );
      const redaction = yield* Effect.serviceOption(RedactionService);
      const redactorOptions = { sourceEnv: { ...(capturedEnv ?? process.env) } };
      const errorRedactor =
        redaction._tag === "Some"
          ? yield* redaction.value.forProfile("secrets", redactorOptions)
          : createStandaloneRedactor("secrets", redactorOptions);
      const redactFailure = (error: ProviderUnavailableError) => redactProviderError(error, errorRedactor);
      const appPlanSanitizer = yield* AppPlanSanitizer;
      const stateStore = yield* StateStore;
      const journalSlots = Effect.fnUntraced(function* (root: AbsolutePath) {
        const reads = yield* Effect.forEach(["user", "global", "scratch"] as const, (kind) =>
          stateStore.open(pendingStartAtRoot(kind, root)).pipe(
            Effect.flatMap((bucket) => bucket.get),
            Effect.result,
          ),
        );
        return reads.flatMap((read) =>
          Result.isSuccess(read) &&
          read.success !== null &&
          read.success.appRoot === root &&
          read.success.phase !== "completed"
            ? [{ provider: read.success.providerId, id: AppId.make(read.success.appId) }]
            : [],
        );
      });
      const httpClient = yield* HttpClient.HttpClient;

      const providerManifests = pluginRegistry.list.pipe(
        mapFailures((cause) => redactFailure(toProviderUnavailable(cause))),
      );
      const providerIds = providerManifests.pipe(
        Effect.map((manifests) => manifests.flatMap(manifestProviderIds)),
      );

      const configuredProviderId = hostProviderId.pipe(
        Effect.provideService(ConfigService, configService),
        Effect.provide(
          captured._tag === "Some" ? Context.make(GlobalConfigSources, captured.value) : Context.empty(),
        ),
      );

      const contributionFor = Effect.fnUntraced(function* (providerId: ProviderId) {
        const manifests = yield* providerManifests;
        const providerIdText = String(providerId);
        const manifest = manifests.find((candidate) =>
          manifestProviderIds(candidate).some((installedId) => String(installedId) === providerIdText),
        );
        if (manifest === undefined) {
          return yield* Effect.fail(
            new NoProviderInstalledError({
              message: `Runtime provider ${providerIdText} is not installed.`,
            }),
          );
        }

        let module: LandoPluginModule | undefined;
        let contribution: ReturnType<NonNullable<LandoPluginModule["runtimeProviders"]>["get"]>;
        const graphPlugin = Option.isSome(graph)
          ? graph.value.plugins.find((entry) => entry.manifest.name === manifest.name)
          : undefined;
        if (graphPlugin !== undefined) {
          if (graphPlugin.loadFailure !== undefined) {
            return yield* Effect.fail(
              redactFailure(
                new ProviderUnavailableError({
                  providerId,
                  operation: "load-contribution",
                  message: graphPlugin.loadFailure.message,
                  remediation: graphPlugin.loadFailure.remediation,
                  cause: graphPlugin.loadFailure,
                }),
              ),
            );
          }
          module =
            graphPlugin.entry ??
            ("module" in graphPlugin ? extractPluginModule(graphPlugin.module) : undefined);
          contribution = module?.runtimeProviders?.get(providerId);
        } else {
          if (Result.isFailure(capabilityIndex)) return yield* Effect.die(capabilityIndex.failure);
          contribution = capabilityIndex.success.runtimeProviders.get(providerId);
          module = modules.find((candidate) => candidate.runtimeProviders?.get(providerId) === contribution);
        }
        if (contribution === undefined || module === undefined) {
          const manifestModule = module ?? modules.find((candidate) => candidate.name === manifest.name);
          const mismatch = new PluginDescriptorMismatchError({
            pluginName: manifest.name,
            kind: "providers",
            declared: [providerIdText],
            provided: [...(manifestModule?.runtimeProviders?.keys() ?? [])].map(String),
            message: `Plugin ${manifest.name} manifest and descriptor disagree for providers.`,
            remediation: `Align ${manifest.name}'s manifest providers ids with its descriptor providers ids.`,
          });
          if (
            graphPlugin?.source === "user" ||
            graphPlugin?.source === "system" ||
            graphPlugin?.source === "app"
          ) {
            return yield* Effect.fail(
              redactFailure(
                new ProviderUnavailableError({
                  providerId: providerIdText,
                  operation: "load-contribution",
                  message: `Plugin ${manifest.name} declares runtime provider ${providerIdText} in its manifest but does not export a matching runtimeProviders contribution.`,
                  remediation: `Align ${manifest.name}'s manifest providers ids with its exported runtimeProviders map, or disable/reinstall ${manifest.name}.`,
                  cause: mismatch,
                }),
              ),
            );
          }
          return yield* Effect.die(mismatch);
        }

        if (
          typeof contribution.appliedStateInventory !== "function" ||
          typeof contribution.readAppliedPlanStrict !== "function"
        ) {
          return yield* Effect.fail(
            redactFailure(
              new ProviderUnavailableError({
                providerId,
                operation: "load-contribution",
                message: `Runtime provider ${providerId} does not implement the required applied-state inventory and strict read callbacks.`,
                remediation: `Update the ${module.name} plugin to a version that implements appliedStateInventory and readAppliedPlanStrict.`,
              }),
            ),
          );
        }

        const pluginStateRoot = yield* Schema.decodeUnknownEffect(AbsolutePath)(
          paths.pluginStateDir(module.name),
        ).pipe(
          mapFailures(
            (cause) =>
              new ProviderUnavailableError({
                providerId: providerIdText,
                operation: "select",
                message: `Unable to initialize runtime provider plugin ${module.name}.`,
                remediation: `Verify the plugin state directory for ${module.name} is a valid absolute path.`,
                cause,
              }),
          ),
          mapFailures(redactFailure),
        );
        const publishRender =
          eventService._tag === "Some" && redaction._tag === "Some"
            ? makePublishRender(eventService.value, redaction.value)
            : undefined;
        const context = makeLandoPluginContext({
          id: module.name,
          managedFileService,
          stateStore,
          pluginStateRoot,
          privateFileAccess,
          httpClient,
          ...(publishRender === undefined ? {} : { publishRender }),
        });
        const resourceOwnership = contribution.resourceOwnership;
        const pruneAppliedPlan = contribution.pruneAppliedPlan;
        return {
          contribution: {
            ...contribution,
            appliedStateInventory: (ctx, scope?) =>
              contribution
                .appliedStateInventory(ctx, scope)
                .pipe(mapFailures((error) => redactProviderError(error, errorRedactor))),
            readAppliedPlanStrict: (ctx, app) =>
              contribution
                .readAppliedPlanStrict(ctx, app)
                .pipe(mapFailures((error) => redactProviderError(error, errorRedactor))),
            ...(pruneAppliedPlan === undefined
              ? {}
              : {
                  pruneAppliedPlan: (ctx, target) =>
                    pruneAppliedPlan
                      .call(contribution, ctx, target)
                      .pipe(
                        mapFailures((error) =>
                          error._tag === "StateStoreError"
                            ? error
                            : redactProviderError(error, errorRedactor),
                        ),
                      ),
                }),
            ...(resourceOwnership === undefined
              ? {}
              : {
                  resourceOwnership: (ctx, root) =>
                    resourceOwnership.call(contribution, ctx, root).pipe(mapFailures(redactFailure)),
                }),
          } satisfies typeof contribution,
          context,
          pluginStateRoot,
        };
      });

      const makeProvider = makeProviderFactory({
        hostProbeRunners: yield* captureHostProbeRunners,
        paths,
        downloader,
        containerHelperAssets,
        appPlanSanitizer,
        eventService,
        redaction,
        privateFileAccess,
        errorRedactor,
        ...(capturedEnv === undefined ? {} : { hostEnv: capturedEnv }),
      });

      const providerFor = (providerId: ProviderId, desired?: AppPlanBase) =>
        contributionFor(providerId).pipe(Effect.flatMap((descriptor) => makeProvider(descriptor, desired)));

      const activeProvider = Effect.flatMap(configuredProviderId, providerFor);

      const appliedStateProviders = Effect.gen(function* () {
        const ids = yield* providerIds;
        const selected = yield* TeardownProvider;
        if (selected !== undefined) yield* contributionFor(selected);
        return yield* Effect.forEach(
          ids.filter((id) => selected === undefined || id === selected),
          (id) =>
            contributionFor(id).pipe(
              Effect.flatMap((descriptor) =>
                makeAppliedStateProvider(id, descriptor, { makeProvider, paths }).pipe(
                  Effect.map((provider) => ({ ...provider, journalSlots })),
                ),
              ),
            ),
        );
      });

      const currentDataRoot = canonicalMissingAppRoot(paths.roots.userDataRoot).pipe(
        mapFailures(
          (cause) =>
            new ProviderUnavailableError({
              providerId: "runtime",
              operation: "data-root",
              message: "Cannot establish the current Lando data root.",
              remediation: "Restore access to the configured Lando data root before retrying cleanup.",
              cause,
            }),
        ),
      );

      const resolveAppliedPlan = Effect.fn("RuntimeProviderRegistry.resolveAppliedPlan")(function* (
        root: AbsolutePath,
        app?: Pick<AppRef, "kind" | "id">,
        lookup?: AppliedPlanLookup,
      ) {
        return yield* resolveAppliedPlanEvidence(
          root,
          yield* appliedStateProviders,
          app,
          lookup,
          yield* currentDataRoot,
        );
      });

      const resolveTeardown = Effect.fn("RuntimeProviderRegistry.resolveTeardownEvidence")(function* (
        root: AbsolutePath,
        app?: Pick<AppRef, "kind" | "id">,
      ) {
        return yield* resolveTeardownEvidence(
          root,
          yield* appliedStateProviders,
          app,
          yield* currentDataRoot,
        );
      });

      const registry = RuntimeProviderRegistry.of({
        appliedStateInventory: Effect.fn("RuntimeProviderRegistry.appliedStateInventory")(function* (
          providerId: ProviderId,
        ) {
          const { contribution, context } = yield* contributionFor(providerId);
          return yield* contribution
            .appliedStateInventory(context)
            .pipe(Effect.provideService(PathsService, paths));
        }),
        readAppliedPlanStrict: Effect.fn("RuntimeProviderRegistry.readAppliedPlanStrict")(function* (
          target: AppCoordinate & Pick<AppPlanBase, "provider">,
        ) {
          const { contribution, context } = yield* contributionFor(target.provider);
          return yield* contribution
            .readAppliedPlanStrict(context, target)
            .pipe(Effect.provideService(PathsService, paths));
        }),
        pruneAppliedPlan: Effect.fn("RuntimeProviderRegistry.pruneAppliedPlan")(function* (
          providerId: ProviderId,
          target: PruneAppliedPlanTarget,
        ) {
          const { contribution, context } = yield* contributionFor(providerId);
          if (contribution.pruneAppliedPlan === undefined) return { status: "kept" as const };
          return yield* contribution.pruneAppliedPlan(context, target);
        }),
        list: providerIds,
        hasRecordedOwnership: Effect.fn("RuntimeProviderRegistry.hasRecordedOwnership")((id: ProviderId) =>
          contributionFor(id).pipe(
            Effect.flatMap(({ pluginStateRoot }) =>
              hasResourceOwnershipRecords(id, pluginStateRoot).pipe(mapFailures(redactFailure)),
            ),
          ),
        ),
        listResourceOwnership: Effect.fn("RuntimeProviderRegistry.listResourceOwnership")((id: ProviderId) =>
          contributionFor(id).pipe(
            Effect.flatMap(({ context, pluginStateRoot }) =>
              listResourceOwnershipRecords(id, pluginStateRoot, context.stateStore).pipe(
                mapFailures(redactFailure),
              ),
            ),
          ),
        ),
        appliedPlansFor: Effect.fn("RuntimeProviderRegistry.appliedPlansFor")(function* (
          root: AbsolutePath,
          options?: {
            readonly providerId?: ProviderId;
            readonly observe?: true;
            readonly app?: AppCoordinate;
          },
        ) {
          const providerId = options?.providerId;
          const scope = options?.app === undefined ? undefined : { app: options.app };
          const ids = providerId === undefined ? yield* providerIds : [providerId];
          const recordedSlots = yield* Effect.cached(journalSlots(root));
          const plans = yield* Effect.forEach(
            ids,
            Effect.fnUntraced(function* (id) {
              const { contribution, context } = yield* contributionFor(id);
              const inventory = yield* contribution
                .appliedStateInventory(context, scope)
                .pipe(Effect.provideService(PathsService, paths));
              const matching = inventory.plans.filter(
                (plan) =>
                  plan.provider === id &&
                  plan.identity?.appRoot === root &&
                  (scope === undefined || appliedPlanKey(plan) === appliedPlanKey(scope.app)),
              );
              if (options?.observe === true || inventory.unreadable.length === 0) return matching;
              const ownership = yield* contribution.resourceOwnership?.(context, root) ??
                Effect.succeed(undefined);
              const owned =
                ownership?.appRoot === root &&
                ownership.providerId === id &&
                ownership.ownerKey === appIdentityKey("owner", root)
                  ? ownership.appIds
                  : [];
              const scratchDir = yield* canonicalMissingAppRoot(paths.scratchDir).pipe(
                mapFailures((cause) => redactFailure(toProviderUnavailable(cause))),
              );
              // One root realizes apps of one kind, so it proves the kind of every id recorded for it.
              const kind = scratchIdForInstanceRoot(scratchDir, root) === undefined ? "user" : "scratch";
              const pending = (yield* recordedSlots).filter((slot) => slot.provider === id);
              for (const appId of new Set([
                ...owned,
                ...matching.map((plan) => plan.id),
                ...pending.map((slot) => slot.id),
              ])) {
                const issue = inventory.unreadable.find((entry) =>
                  inventoryProtectsApp(entry, { id: appId, kind }),
                );
                if (issue !== undefined)
                  return yield* Effect.fail(
                    redactProviderError(protectedSlotError(id, issue, appId), errorRedactor),
                  );
              }
              return matching;
            }),
          );
          return plans.flat();
        }),
        select: Effect.fn("RuntimeProviderRegistry.select")(function* (target?: AppPlanBase | ProviderId) {
          if (target === undefined) return yield* activeProvider;
          if (typeof target === "string") return yield* providerFor(target);
          return yield* providerFor(target.provider, target);
        }),
        resourceOwnership: Effect.fn("RuntimeProviderRegistry.resourceOwnership")(
          (providerId: ProviderId, root: AbsolutePath) =>
            contributionFor(providerId).pipe(
              Effect.flatMap(
                ({ contribution, context }) =>
                  contribution.resourceOwnership?.(context, root) ?? Effect.succeed(undefined),
              ),
            ),
        ),
        resolveAppliedPlan,
        resolveTeardownEvidence: resolveTeardown,
        observeRuntime: appliedStateProviders.pipe(Effect.flatMap(observeProviderRuntime)),
      });
      // The records service shares this closure so one layer build evaluates each provider once.
      const engineRecords = makeEngineRecords({
        providers: appliedStateProviders,
        observeProviders: appliedStateProviders.pipe(Effect.flatMap(observeProviderRuntime)),
      });
      return Layer.mergeAll(
        Layer.succeed(RuntimeProviderRegistry, registry),
        Layer.succeed(EngineRecords, engineRecords),
      );
    }),
  );
};

export const makeRuntimeProviderRegistryWithPrivateFileAccess = (modules: ReadonlyArray<LandoPluginModule>) =>
  Layer.unwrap(
    Effect.map(PrivateFileAccessService, (privateFileAccess) =>
      makeRuntimeProviderRegistry(modules, privateFileAccess),
    ),
  );

export { RuntimeProviderRegistry };

export const layer = Layer.suspend(() =>
  makeRuntimeProviderRegistryWithPrivateFileAccess(bundledPluginModules()).pipe(
    Layer.provide(PrivateFileAccessService.layer),
  ),
);
