import {
  observeAppliedGlobalService,
  resolveAppliedGlobalPlan,
} from "@lando/container-runtime/applied-global-service";
import { redactString, standaloneSecretsRedactor } from "@lando/container-runtime/redact";
import { mapFailures } from "@lando/sdk/command-result";
import {
  CaError,
  FileNotFoundError,
  ProxyApplyError,
  ProxyError,
  ProxySetupError,
  RouterWatcherError,
} from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import { AppId, type AppRouteOwner, type ProxyConfig, type RoutePlan, ServiceName } from "@lando/sdk/schema";
import {
  CertificateAuthority,
  EventService,
  FileSystem,
  GlobalAppService,
  PathsService,
  ProcessRunner,
  RouterService,
  type RouterServiceShape,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { DateTime, Effect, Layer, Option, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";

import { makeRouteApplication } from "./apply-routes.ts";
import { ensureDashboardFile } from "./dashboard.ts";
import { deferredRouter } from "./deferred-router.ts";
import { renderTraefikFallbackConfig } from "./diagnostics.ts";
import { migrateLegacyRoutes } from "./legacy-routes.ts";
import { stopLoopbackForwarder, userForwarderHost } from "./loopback-forwarder-host.ts";
import { planLoopbackForwarder } from "./loopback-forwarder-plan.ts";
import { FORWARDER_PORTS } from "./loopback-forwarder-plist.ts";
import { makeRouteObserver } from "./observe-routes.ts";
import { fingerprintsEqual } from "./port-acquisition-helpers.ts";
import {
  bestEffortInspection,
  containerPublishCandidates,
  dataRootStateOf,
} from "./port-acquisition-holders.ts";
import { readAcquisitionState, writeAcquisitionState } from "./port-acquisition-state.ts";
import {
  approvedPortHelperRemoval,
  cutoverPortHelper,
  planPortHelperRemoval,
} from "./port-helper-removal.ts";
import { portSelectionFromState } from "./port-selection.ts";
import {
  ROUTE_FILE_PREFIX,
  ROUTE_FILE_SUFFIX,
  acquisitionStateFile,
  dashboardConfigFile,
  defaultDomainFile,
  defaultTlsFile,
  dynamicConfigDir,
  fallbackConfigFile,
  joinFor,
  routeFile,
  routingStateFile,
  watcherDiagnosticFile,
} from "./proxy-paths.ts";
import {
  advertisedPorts,
  assertAdvertisedForward,
  mapSetupError,
  publishAcquisitionNotices,
  publishHelperWarning,
} from "./proxy-setup.ts";
import type {
  ContainerPortHolder,
  DataRootState,
  PublishPortHolderReadInput,
  TraefikProxyDependencies,
  TraefikRouterLists,
  TraefikRouterPin,
} from "./proxy-types.ts";
import { isOwnerRouteFileName } from "./route-file-metadata.ts";
import { requireOwnedRouteFile } from "./route-file-ownership.ts";
import { invalidateAcknowledgement, routeReloadLockKey } from "./route-reload-state.ts";
import { advertisedRouterBindAddress, normalizeRouterBindAddress } from "./router-bind-address.ts";
import { type AuthorityPorts, DEFAULT_AUTHORITY_PORTS, authoritiesFor } from "./routing.ts";
import { writeSecretAtomic } from "./secret-file.ts";
import { serveRouterPorts } from "./serve-router-ports.ts";
import { isSocketProxyInstalled, stopSockets } from "./socket-proxy-install.ts";
import { planSocketHelper, socketHelperProposal } from "./socket-proxy-plan.ts";
import { liveSocketProxy } from "./socket-proxy-setup.ts";
import { observeTraefikState, persistedStatus, traefikStateFromRun } from "./status.ts";
import { normalizeDefaultDomain, removeAllCertificates, removeAppCertificates } from "./tls.ts";
import { clearWatcherDiagnostic, writeWatcherDiagnostic } from "./watcher-diagnostic-state.ts";
import {
  WATCHER_FAILURE_SUMMARIES,
  boundWatcherDetail,
  classifyWatcherFailure,
  watcherHostLabel,
  watcherRemediationText,
  watcherRemediations,
} from "./watcher-diagnostics.ts";

export { renderTraefikDynamicConfig } from "./routing.ts";

const TRAEFIK_PROXY_ID = "traefik";
const TRAEFIK_SERVICE = ServiceName.make(TRAEFIK_PROXY_ID);
const ROUTER_IDENTITY = {
  id: TRAEFIK_PROXY_ID,
  capabilities: { wildcardHostnames: true, tls: true, pathPrefixes: true },
};
const TRAEFIK_DYNAMIC_CONFIG_SOURCE = "./proxy-traefik/dynamic";

const observeWatcherStartup = Effect.fn("TraefikRouter.observeWatcherStartup")(function* (
  dependencies: TraefikProxyDependencies,
) {
  if (dependencies.readTraefikLogs === undefined) return;
  const observation = Option.getOrUndefined(yield* Effect.option(dependencies.readTraefikLogs()));
  if (observation === undefined) return;
  const hit = classifyWatcherFailure(observation.text);
  if (hit === undefined) {
    yield* clearWatcherDiagnostic(dependencies.fileSystem, dependencies.paths);
    return;
  }
  const fallbackRedactor = standaloneSecretsRedactor({ ...process.env });
  const redact = dependencies.redactDiagnostic ?? ((value: string) => redactString(value, fallbackRedactor));
  const detail = boundWatcherDetail(redact(hit.detail));
  const watcherHost = watcherHostLabel({
    providerId: observation.providerId,
    platform: dependencies.paths.platform,
  });
  const error = new RouterWatcherError({
    message: `The Traefik router could not watch its route files on ${watcherHost}: ${WATCHER_FAILURE_SUMMARIES[hit.failureClass]}.`,
    proxyId: TRAEFIK_PROXY_ID,
    failureClass: hit.failureClass,
    watcherHost,
    detail,
    remediation: watcherRemediationText(
      watcherRemediations(hit.failureClass, watcherHost, dependencies.paths.platform),
    ),
  });
  yield* writeWatcherDiagnostic(dependencies.fileSystem, dependencies.paths, {
    version: 1,
    observedAt: DateTime.formatIso(yield* DateTime.now),
    providerId: observation.providerId,
    watcherHost,
    failureClass: hit.failureClass,
    detail,
  }).pipe(Effect.catch(() => Effect.void));
  return yield* Effect.fail(error);
});

const confirmRouterAcquisition = Effect.fnUntraced(function* (dependencies: TraefikProxyDependencies) {
  const state = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
  if (
    state === undefined ||
    dependencies.readTraefikPublications === undefined ||
    (state.appliedFingerprint !== undefined && fingerprintsEqual(state.fingerprint, state.appliedFingerprint))
  )
    return;
  const observed = yield* dependencies.readTraefikPublications().pipe(
    Effect.timeout("5 seconds"),
    Effect.catch(() => Effect.succeed({ status: "unknown" as const })),
  );
  if (observed.status !== "present") return;
  const bindAddress = advertisedRouterBindAddress(state);
  const expected = [
    { port: 80, hostPort: state.bindHttpPort ?? state.httpPort },
    { port: 443, hostPort: state.bindHttpsPort ?? state.httpsPort },
  ];
  if (
    !expected.every((target) => {
      const bindings = observed.bindings.filter(
        (binding) => binding.transport === "tcp" && binding.port === target.port,
      );
      return (
        bindings.length > 0 &&
        bindings.every(
          (binding) =>
            binding.hostPort === target.hostPort &&
            normalizeRouterBindAddress(binding.bindAddress) === bindAddress,
        )
      );
    })
  )
    return;
  yield* writeAcquisitionState(dependencies.fileSystem, dependencies.paths, {
    ...state,
    appliedFingerprint: state.fingerprint,
  });
});

const finalizeRouterStartup = Effect.fn("TraefikRouter.finalizeRouterStartup")(function* (
  dependencies: TraefikProxyDependencies,
  advertised: AuthorityPorts,
  context: "setup" | "revalidation",
) {
  if (context === "revalidation") {
    const state = yield* observeTraefikState(dependencies);
    if (state === "stopped") {
      return yield* dependencies.fileSystem
        .remove(routingStateFile(dependencies.paths))
        .pipe(
          Effect.catch((cause) => (cause instanceof FileNotFoundError ? Effect.void : Effect.fail(cause))),
        );
    }
    if (state !== "running") return;
  }
  const ready = yield* assertAdvertisedForward(dependencies, advertised, context);
  yield* observeWatcherStartup(dependencies);
  if (ready) yield* confirmRouterAcquisition(dependencies);
  yield* dependencies.fileSystem.writeAtomic(
    fallbackConfigFile(dependencies.paths),
    renderTraefikFallbackConfig(),
  );
  if (!ready) return;
  yield* dependencies.fileSystem.writeAtomic(
    routingStateFile(dependencies.paths),
    [`http://127.0.0.1:${advertised.http}`, `https://127.0.0.1:${advertised.https}`].join("\n"),
  );
});

const applyError = (app: AppId, cause: unknown): ProxyApplyError =>
  cause instanceof ProxyApplyError
    ? cause
    : new ProxyApplyError({
        message: `Traefik route application failed for ${String(app)}.`,
        proxyId: TRAEFIK_PROXY_ID,
        app: String(app),
        remediation:
          cause instanceof CaError
            ? "Run `lando setup` and resolve the active CertificateAuthority failure, then retry."
            : "Check the global app route-config directory permissions and retry.",
        cause,
      });

const proxyError = (operation: string, cause: unknown): ProxyError =>
  new ProxyError({
    message: `Traefik router ${operation} failed.`,
    proxyId: TRAEFIK_PROXY_ID,
    remediation: "Check the global Traefik service and its route-config directory, then retry.",
    cause,
  });

const mapStartupRevalidationError = (cause: unknown): ProxyError | RouterWatcherError =>
  cause instanceof RouterWatcherError ? cause : proxyError("startup revalidation", cause);

const resolveLiveSocketProxy = Effect.gen(function* () {
  const paths = yield* Effect.serviceOption(PathsService);
  const processRunner = yield* Effect.serviceOption(ProcessRunner);
  if (paths._tag === "None") return undefined;
  return liveSocketProxy({
    userDataRoot: paths.value.roots.userDataRoot,
    processRunner: processRunner._tag === "Some" ? processRunner.value : undefined,
  });
});

const resolveSocketProxy = (dependencies: TraefikProxyDependencies) =>
  dependencies.socketProxy !== undefined ? Effect.succeed(dependencies.socketProxy) : resolveLiveSocketProxy;

const releaseHelperSockets = Effect.fnUntraced(function* (dependencies: TraefikProxyDependencies) {
  const { loopbackForwarder, paths } = dependencies;
  if (loopbackForwarder !== undefined && paths.userDataRoot !== undefined) {
    const stopped = yield* stopLoopbackForwarder(loopbackForwarder, paths.userDataRoot).pipe(
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!stopped)
      yield* publishHelperWarning(
        dependencies,
        {
          kind: "helper",
          reason: "stop-failed",
          message:
            "Lando could not unload the macOS loopback forwarder. Its listeners might still be active.",
          remediation: "Inspect the forwarder with `lando doctor`, then run `lando setup` to repair it.",
        },
        { httpPort: String(FORWARDER_PORTS.http), httpsPort: String(FORWARDER_PORTS.https) },
      );
    return;
  }
  const previous = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
  if (previous?.mode !== "socket-helper" || previous.helperInstalled !== true) return;
  const socketProxy = yield* resolveSocketProxy(dependencies);
  if (socketProxy === undefined) return;
  if (!(yield* isSocketProxyInstalled(socketProxy))) return;
  yield* stopSockets(socketProxy);
});

const routerListsFromConfig = (router: NonNullable<ProxyConfig["router"]>): TraefikRouterLists => ({
  ...(router.bindAddress === undefined ? {} : { bindAddress: router.bindAddress }),
  ...(router.httpPort === undefined ? {} : { httpPort: router.httpPort }),
  ...(router.httpsPort === undefined ? {} : { httpsPort: router.httpsPort }),
  ...(router.httpFallbacks === undefined ? {} : { httpFallbacks: router.httpFallbacks }),
  ...(router.httpsFallbacks === undefined ? {} : { httpsFallbacks: router.httpsFallbacks }),
});

const routerPinFromConfig = (pin: NonNullable<ProxyConfig["routerPin"]>): TraefikRouterPin => ({
  ...(pin.httpPort === undefined ? {} : { httpPort: pin.httpPort }),
  ...(pin.httpsPort === undefined ? {} : { httpsPort: pin.httpsPort }),
});

export const makeTraefikRouterService = (
  dependencies: TraefikProxyDependencies,
): RouterServiceShape & {
  readonly readAppliedRoutes: (owner: AppRouteOwner) => Effect.Effect<ReadonlyArray<RoutePlan>>;
} => {
  const routes = new Map<string, ReadonlyArray<RoutePlan>>();
  const pendingReload = new Set<string>();
  const applyRoutes = makeRouteApplication(dependencies, routes, pendingReload);
  const reloadWindowsRouter = Effect.fn("TraefikRouter.reloadWindowsRouter")(function* (appKey: string) {
    if (dependencies.paths.platform !== "win32") {
      pendingReload.delete(appKey);
      return;
    }
    const restart = dependencies.globalApp.restartRunningService;
    if (restart === undefined) {
      return yield* Effect.fail(new Error("Global app runtime cannot reload the Windows Traefik router."));
    }
    yield* restart(ServiceName.make(TRAEFIK_PROXY_ID));
    pendingReload.delete(appKey);
  });
  let authorityPorts: AuthorityPorts | undefined;
  const guardRouterMutation = <A, E>(operation: Effect.Effect<A, E>) =>
    dependencies.stateStore.withLock(routeReloadLockKey(), operation, {
      wait: "operation",
      resource: "the router configuration",
    });
  const { loopbackForwarder, paths } = dependencies;
  const root = paths.platform === "darwin" ? paths.userDataRoot : undefined;
  const mac =
    loopbackForwarder === undefined || root === undefined ? undefined : { host: loopbackForwarder, root };

  const acquire = Effect.fn("TraefikRouter.acquirePorts")(function* (
    config: ProxyConfig,
    options?: Parameters<RouterServiceShape["setup"]>[1],
  ) {
    const engine =
      dependencies.globalApp.publishEngine === undefined
        ? yield* (dependencies.globalApp.ensureProviderReady ?? Effect.void).pipe(Effect.as(undefined))
        : yield* dependencies.globalApp.publishEngine({ ready: true });
    yield* dependencies.fileSystem.mkdir(dynamicConfigDir(dependencies.paths));
    const domain = normalizeDefaultDomain(config.defaultDomain);
    const socketProxy = yield* resolveSocketProxy(dependencies);
    const intent = options?.intent ?? "ensure";
    const previous = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
    const acquisition = {
      ...dependencies,
      ...(socketProxy === undefined
        ? {}
        : {
            socketProxy: {
              ...socketProxy,
              intent,
              ...(options?.hostChanges === undefined ? {} : { hostChanges: options.hostChanges }),
            },
          }),
      ...(config.router === undefined ? {} : { router: routerListsFromConfig(config.router) }),
      ...(config.routerPin === undefined ? {} : { routerPin: routerPinFromConfig(config.routerPin) }),
    };
    const remove =
      config.portHelper === false && intent === "configure"
        ? approvedPortHelperRemoval(paths.platform, options?.hostChanges)
        : undefined;
    const selection = serveRouterPorts(acquisition, {
      engine,
      ...(intent !== "configure" || options?.hostChanges === undefined
        ? {}
        : { forwarderApproval: options.hostChanges }),
      rescan: options?.reacquirePorts === true,
      helperPolicy: config.portHelper !== false ? "enabled" : remove === undefined ? "retain" : "bypass",
      prepareConfig: Effect.gen(function* () {
        yield* migrateLegacyRoutes(dependencies);
        yield* dependencies.fileSystem.writeAtomic(defaultDomainFile(dependencies.paths), `${domain}\n`);
        yield* ensureDashboardFile(dependencies, domain);
      }),
    });
    const decision =
      remove === undefined
        ? yield* selection
        : yield* cutoverPortHelper(acquisition, { select: selection, remove });
    const advertised = advertisedPorts(decision);
    authorityPorts = advertised;
    yield* publishAcquisitionNotices(dependencies, { previous, decision, intent });
    return advertised;
  });
  return {
    ...RouterService.of({
      ...ROUTER_IDENTITY,
      portSelection: Effect.map(
        Effect.suspend(() => readAcquisitionState(dependencies.fileSystem, dependencies.paths)),
        portSelectionFromState,
      ),
      observeRoutes: makeRouteObserver(dependencies, pendingReload),
      // Only a recorded acquisition proves the ports; a guessed default could name the wrong port.
      routeAuthorities: Effect.fn("RouterService.routeAuthorities")(function* (routes) {
        const acquisition = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
        return acquisition === undefined
          ? []
          : authoritiesFor(routes, { http: acquisition.httpPort, https: acquisition.httpsPort });
      }),
      prepare: Effect.fn("RouterService.prepare")(
        (config) => guardRouterMutation(acquire(config).pipe(Effect.asVoid)),
        mapFailures((cause) => {
          const mapped = mapSetupError(cause);
          return mapped instanceof RouterWatcherError
            ? new ProxySetupError({
                message: "Traefik ingress preparation failed.",
                proxyId: TRAEFIK_PROXY_ID,
                remediation: mapped.remediation,
                cause: mapped,
              })
            : mapped;
        }),
      ),
      planHostChanges: Effect.fn("RouterService.planHostChanges")(
        function* (config) {
          if (config.portHelper === false) {
            const socketProxy = yield* resolveSocketProxy(dependencies);
            return yield* planPortHelperRemoval({
              ...dependencies,
              ...(socketProxy === undefined ? {} : { socketProxy }),
            });
          }
          if (mac !== undefined) {
            const proposal = yield* planLoopbackForwarder({
              ...mac,
              dependencies: {
                ...dependencies,
                ...(config.router === undefined ? {} : { router: routerListsFromConfig(config.router) }),
              },
            }).pipe(Effect.catch(() => Effect.succeed(undefined)));
            return proposal === undefined ? [] : [proposal];
          }
          const socketProxy = yield* resolveSocketProxy(dependencies);
          if (socketProxy === undefined) return [];
          const planning = {
            ...dependencies,
            socketProxy: { ...socketProxy, intent: "configure" as const },
            ...(config.router === undefined ? {} : { router: routerListsFromConfig(config.router) }),
            ...(config.routerPin === undefined ? {} : { routerPin: routerPinFromConfig(config.routerPin) }),
          };
          const plan = yield* planSocketHelper(planning);
          return plan === undefined ? [] : [socketHelperProposal(planning, plan)];
        },
        mapFailures((cause) => proxyError("host-change planning", cause)),
      ),
      setup: Effect.fn("RouterService.setup")(
        (config, options) =>
          guardRouterMutation(
            Effect.gen(function* () {
              const advertised = yield* acquire(config, options);
              yield* finalizeRouterStartup(dependencies, advertised, "setup");
            }),
          ),
        mapFailures(mapSetupError),
      ),
      revalidateStartup: Effect.fn("RouterService.revalidateStartup")(
        () =>
          guardRouterMutation(
            Effect.gen(function* () {
              const state = yield* readAcquisitionState(dependencies.fileSystem, dependencies.paths);
              const advertised =
                state === undefined
                  ? (authorityPorts ?? DEFAULT_AUTHORITY_PORTS)
                  : { http: state.httpPort, https: state.httpsPort };
              authorityPorts = advertised;
              yield* finalizeRouterStartup(dependencies, advertised, "revalidation");
            }),
          ),
        mapFailures(mapStartupRevalidationError),
      )(),
      applyRoutes: Effect.fn("RouterService.applyRoutes")(
        (nextRoutes, app) => {
          const apply = applyRoutes(nextRoutes, app).pipe(
            Effect.tap(() =>
              nextRoutes.length === 0 ? Effect.void : confirmRouterAcquisition(dependencies),
            ),
          );
          return guardRouterMutation(apply);
        },
        (effect, _nextRoutes, owner) => effect.pipe(mapFailures((cause) => applyError(owner.id, cause))),
      ),
      removeRoutes: Effect.fn("RouterService.removeRoutes")(
        (owner) => {
          const remove = Effect.gen(function* () {
            yield* requireOwnedRouteFile(dependencies, owner);
            const appKey = owner.ownerKey;
            const file = routeFile(dependencies.paths, owner);
            const hadRouteFile = yield* dependencies.fileSystem.exists(file);
            if (dependencies.paths.platform === "win32") {
              yield* invalidateAcknowledgement(dependencies.stateStore, appKey);
            }
            yield* Effect.uninterruptible(dependencies.fileSystem.remove(file));
            yield* removeAppCertificates(dependencies, owner);
            routes.delete(appKey);
            if (hadRouteFile) pendingReload.add(appKey);
            if (pendingReload.has(appKey)) yield* reloadWindowsRouter(appKey);
          });
          return guardRouterMutation(remove);
        },
        mapFailures((cause) => proxyError("route removal", cause)),
      ),
      // The global app reads the applied apps inside this lock, so concurrent operations cannot
      // apply an older picture of which apps exist.
      reconcileAppNetworks: Effect.fn("RouterService.reconcileAppNetworks")(
        () =>
          guardRouterMutation(
            Effect.suspend(
              () =>
                dependencies.globalApp.reconcileAppNetworks?.(TRAEFIK_SERVICE) ?? Effect.succeed(undefined),
            ),
          ),
        mapFailures((cause) => proxyError("app network membership", cause)),
      )(),
      status: Effect.fn("RouterService.status")(
        function* () {
          return yield* persistedStatus(dependencies);
        },
        mapFailures((cause) => proxyError("status", cause)),
      )(),
      stop: Effect.fn("RouterService.stop")(
        () => {
          const stop = Effect.gen(function* () {
            yield* releaseHelperSockets(dependencies);
            const directory = dynamicConfigDir(dependencies.paths);
            if (yield* dependencies.fileSystem.exists(directory)) {
              const files = yield* dependencies.fileSystem.readDir(directory);
              yield* Effect.forEach(
                files.filter(
                  (file) => file.startsWith(ROUTE_FILE_PREFIX) && file.endsWith(ROUTE_FILE_SUFFIX),
                ),
                (file) =>
                  Effect.gen(function* () {
                    const ownerKey = file.slice(ROUTE_FILE_PREFIX.length, -ROUTE_FILE_SUFFIX.length);
                    if (dependencies.paths.platform === "win32" && isOwnerRouteFileName(file)) {
                      yield* invalidateAcknowledgement(dependencies.stateStore, ownerKey);
                    }
                    yield* dependencies.fileSystem.remove(joinFor(dependencies.paths)(directory, file));
                  }),
                { discard: true },
              );
            }
            yield* dependencies.fileSystem.remove(routingStateFile(dependencies.paths));
            // Withdrawing routes does not stop the container or release its port pair.
            if ((yield* observeTraefikState(dependencies)) === "stopped") {
              yield* dependencies.fileSystem.remove(acquisitionStateFile(dependencies.paths));
            }
            yield* dependencies.fileSystem.remove(defaultDomainFile(dependencies.paths));
            yield* dependencies.fileSystem.remove(defaultTlsFile(dependencies.paths));
            yield* dependencies.fileSystem.remove(dashboardConfigFile(dependencies.paths));
            yield* dependencies.fileSystem.remove(fallbackConfigFile(dependencies.paths));
            yield* dependencies.fileSystem.remove(watcherDiagnosticFile(dependencies.paths));
            yield* removeAllCertificates(dependencies);
            routes.clear();
          });
          return guardRouterMutation(stop);
        },
        mapFailures((cause) => proxyError("stop", cause)),
      )(),
    }),
    readAppliedRoutes: (owner: AppRouteOwner) => Effect.succeed(routes.get(owner.ownerKey) ?? []),
  };
};

export const layer = (stateStore: PluginStateStore) =>
  Layer.effect(
    RouterService,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem;
      const paths = yield* PathsService;
      const globalApp = yield* GlobalAppService;
      const certificateAuthority = yield* CertificateAuthority;
      const events = yield* Effect.serviceOption(EventService);
      const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
      const socketProxy = yield* resolveLiveSocketProxy;
      const runner = yield* Effect.serviceOption(ProcessRunner);
      const loopbackForwarder =
        paths.platform === "darwin" ? userForwarderHost(Option.getOrUndefined(runner)) : undefined;
      const httpClient = yield* HttpClient.HttpClient;
      return yield* deferredRouter(
        ROUTER_IDENTITY,
        globalApp.paths.pipe(
          mapFailures(
            (cause) =>
              new ProxyError({
                message: "Unable to resolve the global router's storage root.",
                proxyId: TRAEFIK_PROXY_ID,
                remediation: cause.remediation,
                cause,
              }),
          ),
          Effect.map(({ root: globalRoot }) =>
            makeTraefikRouterService({
              httpClient,
              certificateAuthority,
              fileSystem: {
                ...fileSystem,
                writeSecretAtomic: (path, content) =>
                  Effect.uninterruptible(Effect.tryPromise(() => writeSecretAtomic(path, content))),
              },
              paths: {
                platform: paths.platform,
                globalAppRoot: globalRoot,
                userDataRoot: paths.roots.userDataRoot,
              },
              globalApp,
              stateStore,
              ...(socketProxy === undefined ? {} : { socketProxy }),
              ...(loopbackForwarder === undefined ? {} : { loopbackForwarder }),
              ...(events._tag === "Some" ? { events: events.value } : {}),
              ...Option.match(registry, {
                onNone: () => ({}),
                onSome: (registry) => {
                  const applied = Effect.flatMap(globalApp.paths, ({ root: appRoot }) =>
                    resolveAppliedGlobalPlan(registry, { appRoot, dataRoot: paths.roots.userDataRoot }),
                  );
                  const traefik = ServiceName.make("traefik");
                  const readPublishPortHolders = Effect.fn("TraefikRouter.readPublishPortHolders")(function* (
                    input: PublishPortHolderReadInput,
                  ): Effect.fn.Return<ReadonlyArray<ContainerPortHolder>, unknown> {
                    if (input.ports.length === 0) return [];
                    const providerId = input.engine?.providerId ?? (yield* globalApp.providerId);
                    const provider = yield* registry.select(providerId);
                    const requestedFingerprint = input.engine?.fingerprint;
                    const providerFingerprint = provider.engineIdentity?.fingerprint;
                    if (
                      requestedFingerprint !== undefined &&
                      providerFingerprint !== undefined &&
                      requestedFingerprint !== providerFingerprint
                    )
                      return [];
                    const rows = yield* provider.list({ includeUnplanned: true, includeScratch: true });
                    const candidates = containerPublishCandidates({
                      rows,
                      ports: input.ports,
                      bindAddress: input.bindAddress,
                    });
                    const endpoint = provider.engineIdentity?.endpoint;
                    const localFilesystemEngine =
                      endpoint !== undefined &&
                      (endpoint.startsWith("/") ||
                        endpoint.startsWith("unix:///") ||
                        endpoint.startsWith("\\\\.\\pipe\\") ||
                        /^npipe:\/\/\/{0,2}\.\/pipe\//u.test(endpoint));
                    const states = new Map<string, DataRootState>();
                    const holders: Array<ContainerPortHolder> = [];
                    for (const candidate of candidates) {
                      const dataRoot = candidate.dataRoot;
                      let dataRootState: DataRootState = "unknown";
                      if (dataRoot !== undefined && localFilesystemEngine) {
                        const cached = states.get(dataRoot);
                        if (cached !== undefined) {
                          dataRootState = cached;
                        } else {
                          dataRootState = yield* dataRootStateOf(dataRoot, paths.platform);
                          states.set(dataRoot, dataRootState);
                        }
                      }
                      holders.push({ ...candidate, dataRootState });
                    }
                    return holders;
                  });
                  return {
                    readPublishPortHolders: (input: PublishPortHolderReadInput) =>
                      readPublishPortHolders(input).pipe(
                        Effect.timeout("5 seconds"),
                        bestEffortInspection,
                        Effect.map((holders): ReadonlyArray<ContainerPortHolder> => holders ?? []),
                      ),
                    readTraefikState: Effect.fn("TraefikRouter.readTraefikState")(function* () {
                      const plan = yield* applied;
                      if (plan === undefined) return "stopped" as const;
                      const state = yield* observeAppliedGlobalService(registry, plan, traefik).pipe(
                        Effect.match({
                          onFailure: () => "unknown" as const,
                          onSuccess: (owned) =>
                            owned === undefined
                              ? ("stopped" as const)
                              : traefikStateFromRun(owned.observed.status),
                        }),
                      );
                      return state === "unknown" ? ({ state, providerId: plan.provider } as const) : state;
                    }),
                    readTraefikPublications: Effect.fn("TraefikRouter.readTraefikPublications")(function* () {
                      const owned = yield* observeAppliedGlobalService(registry, yield* applied, traefik);
                      return owned?.observed.status === "running"
                        ? owned.observed.publications
                        : { status: "unknown" as const };
                    }),
                    readTraefikLogs: Effect.fn("TraefikRouter.readTraefikLogs")(function* () {
                      const provider = yield* registry.select(yield* globalApp.providerId);
                      if (provider.capabilities.serviceLogs !== true) {
                        return yield* Effect.fail(
                          proxyError("log observation", "Service logs are unavailable."),
                        );
                      }
                      const chunks = yield* provider
                        .logs(
                          { app: AppId.make("global"), service: ServiceName.make("traefik") },
                          { follow: false, tail: 200 },
                        )
                        .pipe(Stream.runCollect);
                      return {
                        providerId: provider.id,
                        text: Array.from(chunks, (chunk) => chunk.line).join("\n"),
                      };
                    }),
                  };
                },
              }),
            }),
          ),
        ),
      );
    }),
  );

export { TRAEFIK_DYNAMIC_CONFIG_SOURCE };
