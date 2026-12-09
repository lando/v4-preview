import {
  ownsAppliedGlobalService,
  resolveAppliedGlobalPlan,
} from "@lando/container-runtime/applied-global-service";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { AppPlacementError, DebuggerHostUnavailableError, GlobalAppError } from "@lando/sdk/errors";
import {
  type PortNumber,
  ProviderId,
  type ServiceName,
  canonicalBindAddress,
  landoRouterNetworkAliases,
} from "@lando/sdk/schema";
import {
  type ConfigService,
  GlobalAppService,
  PathsService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect, Layer } from "effect";

import { routerEnabled } from "../config/router-config.ts";
import {
  type EnsureGlobalServicesServices,
  ensureGlobalServicesRunning,
} from "../operations/ensure-global-services.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { prepareProvider } from "../providers/prepared.ts";
import { globalObserveProviderId, resolveGlobalPlacement, selectGlobalCreateProvider } from "./placement.ts";
import { GLOBAL_APP_ID } from "./service.ts";

export const layer = Layer.effect(
  GlobalAppService,
  Effect.gen(function* () {
    const globalApp = yield* GlobalAppService;
    const registry = yield* RuntimeProviderRegistry;
    const paths = yield* PathsService;
    const context = yield* Effect.context<EnsureGlobalServicesServices | ConfigService>();
    const observedProviderId = globalObserveProviderId.pipe(Effect.provide(context));
    const observedProvider = observedProviderId.pipe(Effect.flatMap((id) => registry.select(id)));
    const ownedServices = (onlyRunning: boolean) =>
      observedProvider.pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (provider) {
            const { root } = yield* globalApp.paths;
            const plan = yield* resolveAppliedGlobalPlan(registry, {
              appRoot: root,
              dataRoot: paths.roots.userDataRoot,
            });
            yield* requireOwningEngine(provider, "global", [plan]);
            const online = !onlyRunning || (yield* provider.getStatus).state !== "idle";
            const services =
              online && plan?.provider === provider.id
                ? (yield* provider.list({ app: plan.id })).filter((service) =>
                    ownsAppliedGlobalService(plan, service),
                  )
                : [];
            return { provider, services, plan };
          }),
        ),
      );
    const createProvider = selectGlobalCreateProvider().pipe(
      Effect.provide(context),
      Effect.map(({ provider }) => provider),
    );
    const publishEngine = Effect.fn("GlobalApp.publishEngine")(
      function* (options: { readonly ready: boolean }) {
        const provider = options.ready
          ? yield* createProvider.pipe(Effect.flatMap(prepareProvider))
          : yield* resolveGlobalPlacement().pipe(
              Effect.provide(context),
              Effect.flatMap(({ desired }) => registry.select(desired)),
            );
        return {
          providerId: ProviderId.make(provider.id),
          rootless: provider.capabilities.rootless,
          ...(provider.engineIdentity === undefined
            ? {}
            : { fingerprint: provider.engineIdentity.fingerprint }),
        };
      },
      mapFailures((cause) =>
        cause instanceof AppPlacementError
          ? cause
          : new GlobalAppError({
              message: "Unable to prepare the global service runtime for port selection.",
              operation: "ensureProviderReady",
              remediation:
                causeRemediation(cause) ??
                "Run `lando doctor` and fix the selected runtime provider, then retry.",
              cause,
            }),
      ),
    );
    const observePublishPorts = Effect.fn("GlobalApp.observePublishPorts")(
      function* (serviceId: ServiceName, ports: ReadonlyArray<PortNumber>, bindAddress?: string) {
        const { provider, services } = yield* ownedServices(false);
        const owned = new Set<number>();
        const running = new Set<number>();
        for (const service of services) {
          if (service.service !== serviceId) continue;
          // Providers without a validator cannot reserve a stopped service's configured ports.
          if (service.status !== "running" && provider.matchingPublishPorts === undefined) continue;
          const published = ports.filter(
            (port) =>
              service.publications.status === "present" &&
              service.publications.bindings.some(
                (binding) =>
                  binding.transport === "tcp" &&
                  binding.hostPort === port &&
                  (bindAddress === undefined ||
                    canonicalBindAddress(binding.bindAddress) === canonicalBindAddress(bindAddress)),
              ),
          );
          if (published.length === 0) continue;
          const verified =
            provider.matchingPublishPorts === undefined
              ? published
              : service.containerId === undefined
                ? []
                : yield* provider.matchingPublishPorts(service.containerId, published);
          for (const port of verified) {
            owned.add(port);
            if (service.status === "running") running.add(port);
          }
        }
        return {
          owned: ports.filter((port) => owned.has(port)),
          running: ports.filter((port) => running.has(port)),
        };
      },
      mapFailures(
        (cause) =>
          new GlobalAppError({
            message: "Unable to inspect Lando-owned global service ports.",
            operation: "ownedPublishPorts",
            remediation:
              causeRemediation(cause) ??
              "Run `lando doctor` and fix the selected runtime provider, then retry.",
            cause,
          }),
      ),
    );
    // Read the applied apps here, inside the caller's router lock, so a concurrent operation cannot
    // apply an older picture. Stopped apps stay members, so starting or stopping an app changes
    // nothing for the others; only a destroy or a route change moves names.
    const reconcileAppNetworks = Effect.fn("GlobalApp.reconcileAppNetworks")(
      function* (serviceId: ServiceName) {
        const { provider, services, plan } = yield* ownedServices(true);
        const reconcile = provider.reconcileAppNetworks;
        if (plan === undefined || provider.capabilities.appNetworkAttach !== true || reconcile === undefined)
          return undefined;
        const observed = services.find((service) => service.service === serviceId);
        if (observed?.containerId === undefined || observed.status !== "running") return undefined;
        const applied = (yield* provider.appliedPlans ?? Effect.succeed([])).filter(
          (app) => app.id !== GLOBAL_APP_ID && app.provider === provider.id,
        );
        const aliases = landoRouterNetworkAliases(applied.filter((app) => routerEnabled(app)));
        // With no name to answer, the router has no reason to be on any app network.
        return yield* reconcile(
          { app: plan.id, service: serviceId, plan },
          aliases.length === 0 ? [] : applied,
          aliases,
        );
      },
      mapFailures(
        (cause) =>
          new GlobalAppError({
            message: "Unable to update the global service's membership of app networks.",
            operation: "reconcileAppNetworks",
            remediation:
              causeRemediation(cause) ??
              "Run `lando doctor` and fix the selected runtime provider, then retry.",
            cause,
          }),
      ),
    );
    return GlobalAppService.of({
      ...globalApp,
      reconcileAppNetworks,
      providerId: observedProviderId.pipe(
        mapFailures(
          (cause) =>
            new GlobalAppError({
              message: "Unable to resolve the global runtime provider.",
              operation: "placement",
              remediation:
                causeRemediation(cause) ??
                "Run `lando setup` and ensure a runtime provider is selected, then retry.",
              cause,
            }),
        ),
      ),
      ensureProviderReady: publishEngine({ ready: true }).pipe(Effect.asVoid),
      publishEngine,
      occupiedPublishPorts: (ports) =>
        createProvider.pipe(
          Effect.flatMap((provider) => provider.occupiedPublishPorts?.(ports) ?? Effect.succeed([])),
          mapFailures((cause) =>
            cause instanceof AppPlacementError
              ? cause
              : new GlobalAppError({
                  message: "Unable to inspect provider-host published TCP ports.",
                  operation: "occupiedPublishPorts",
                  remediation:
                    causeRemediation(cause) ??
                    "Run `lando doctor` and fix the selected runtime provider, then retry.",
                  cause,
                }),
          ),
        ),
      observePublishPorts,
      ownedPublishPorts: (serviceId, ports) =>
        Effect.map(observePublishPorts(serviceId, ports, undefined), ({ owned }) => owned),
      restartRunningService: (serviceId) =>
        ownedServices(true).pipe(
          Effect.flatMap(
            Effect.fnUntraced(function* ({ provider, services, plan }) {
              return plan !== undefined &&
                services.some((service) => service.service === serviceId && service.status === "running")
                ? yield* provider.restart({ app: plan.id, service: serviceId, plan }).pipe(Effect.as(true))
                : false;
            }),
          ),
          mapFailures(
            (cause) =>
              new GlobalAppError({
                message: "Unable to reload the running global service.",
                operation: "restartRunningService",
                remediation:
                  causeRemediation(cause) ??
                  "Run `lando doctor` and fix the selected runtime provider, then retry.",
                cause,
              }),
          ),
        ),
      ensureRunning: (services) =>
        ensureGlobalServicesRunning({ services }).pipe(
          Effect.provide(context),
          Effect.map((result) => result.servicesStarted),
          mapFailures((cause) =>
            cause instanceof AppPlacementError || cause instanceof DebuggerHostUnavailableError
              ? cause
              : new GlobalAppError({
                  message: "Unable to ensure global services are running.",
                  operation: "ensureRunning",
                  remediation:
                    causeRemediation(cause) ??
                    "Lando tried to install and start the required global services automatically. Fix the underlying error, then retry.",
                  cause,
                }),
          ),
        ),
    });
  }),
);
