import { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { ProxyError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { HostPlatform } from "@lando/sdk/schema";
import {
  type CertificateAuthority,
  ConfigService,
  EventService,
  type FileSystem,
  type GlobalAppService,
  ManagedFileService,
  PathsService,
  RouterService,
  type RouterServiceShape,
  StateStore,
} from "@lando/sdk/services";
import { preparePluginStateRoot } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";

import { bundledPluginModules } from "../../composition.ts";
import { runAllAndMergeFailures } from "../../lifecycle/failure-compensation.ts";
import { makePublishRender } from "../../lifecycle/publish-render.ts";
import { indexContributions } from "../../plugins/capability-registry.ts";
import type { CertificateAuthorityResolver } from "../../plugins/certificate-authority-resolver.ts";
import { makeLandoPluginContext } from "../../plugins/context.ts";
import * as UnavailableRouterService from "./api.ts";
import * as DeferredCertificateAuthority from "./deferred-certificate-authority.ts";
import { coordinateRouterStartup } from "./global-mutation.ts";
import { selectRouterContribution } from "./selection.ts";

export type RouterServiceLayer = Layer.Layer<
  RouterService,
  ProxyError,
  CertificateAuthority | FileSystem | GlobalAppService | PathsService
>;

type InstalledRouterServices = CertificateAuthorityResolver | FileSystem | GlobalAppService | PathsService;

export interface RouterServiceRegistration {
  readonly id: string;
  readonly layer: RouterServiceLayer;
  readonly defaultFor?: {
    readonly platform?: ReadonlyArray<string> | undefined;
  };
}

export interface RouterServiceSelection {
  readonly explicit?: string;
}

interface RouterServiceRegistryShape {
  readonly list: Effect.Effect<ReadonlyArray<string>>;
  readonly select: (
    selection?: RouterServiceSelection,
  ) => Effect.Effect<RouterServiceRegistration, ProxyError>;
}

export class RouterServiceRegistry extends Context.Service<
  RouterServiceRegistry,
  RouterServiceRegistryShape
>()("@lando/engine/RouterServiceRegistry") {
  static readonly layerWith = (modules: ReadonlyArray<LandoPluginModule>) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const config = yield* ConfigService;
        const paths = yield* PathsService;
        const managedFileService = yield* ManagedFileService;
        const stateStore = yield* StateStore;
        const privateFileAccess = yield* PrivateFileAccessService;
        const httpClient = yield* HttpClient.HttpClient;
        const eventService = yield* Effect.serviceOption(EventService);
        const redaction = yield* Effect.serviceOption(RedactionService);
        const registrations = yield* registrationsFromModules(modules, {
          paths,
          managedFileService,
          stateStore,
          privateFileAccess,
          httpClient,
          ...(eventService._tag === "Some" ? { eventService: eventService.value } : {}),
          ...(redaction._tag === "Some" ? { redaction: redaction.value } : {}),
        });
        const configured = config.get("defaultRouter");
        return RouterServiceRegistry.of(
          makeRouterServiceRegistry({ registrations, configured, platform: paths.platform }),
        );
      }),
    );

  static readonly layer = Layer.suspend(() => this.layerWith(bundledPluginModules()));
}

interface MakeRouterServiceRegistryOptions {
  readonly registrations: ReadonlyArray<RouterServiceRegistration>;
  readonly configured: Effect.Effect<string | undefined, ProxyError>;
  readonly platform: HostPlatform;
}

export const makeRouterServiceRegistry = (
  options: MakeRouterServiceRegistryOptions,
): RouterServiceRegistryShape => {
  const byId = new Map(options.registrations.map((registration) => [registration.id, registration]));

  return {
    list: Effect.succeed([...byId.keys()]),
    select: Effect.fn("RouterServiceRegistry.select")(function* (selection = {}) {
      return yield* selectRouterContribution({
        contributions: options.registrations,
        configured: selection.explicit ?? (yield* options.configured),
        platform: options.platform,
      });
    }),
  };
};

const descriptorError = (cause: unknown): ProxyError =>
  new ProxyError({
    message: "Unable to discover RouterService contributions.",
    proxyId: "unknown",
    remediation:
      "Repair invalid plugin descriptors and regenerate the BUNDLED_PLUGIN_MODULES descriptor table.",
    cause,
  });

const registrationsFromModules = Effect.fnUntraced(function* (
  modules: ReadonlyArray<LandoPluginModule>,
  dependencies: {
    readonly paths: Context.Service.Shape<typeof PathsService>;
    readonly managedFileService: Context.Service.Shape<typeof ManagedFileService>;
    readonly stateStore: Context.Service.Shape<typeof StateStore>;
    readonly privateFileAccess: Context.Service.Shape<typeof PrivateFileAccessService>;
    readonly httpClient: HttpClient.HttpClient;
    readonly eventService?: Context.Service.Shape<typeof EventService>;
    readonly redaction?: Context.Service.Shape<typeof RedactionService>;
  },
): Effect.fn.Return<ReadonlyArray<RouterServiceRegistration>, ProxyError> {
  const indexed = yield* indexContributions(modules, "routerServices", descriptorError);
  const contributions = modules.flatMap(({ manifest }) =>
    (manifest.contributes?.routerServices ?? []).map((contribution) => ({ contribution, manifest })),
  );
  return yield* Effect.forEach(contributions, ({ contribution, manifest }) => {
    const provided = indexed.get(contribution.id);
    const module = modules.find((candidate) => String(candidate.manifest.name) === String(manifest.name));
    if (
      provided === undefined ||
      module === undefined ||
      module.routerServices?.get(contribution.id) !== provided
    ) {
      return Effect.fail(
        new ProxyError({
          message: `Router service descriptor does not export ${contribution.id}.`,
          proxyId: contribution.id,
          remediation: "Repair invalid plugin descriptors and regenerate the bundled plugin table.",
        }),
      );
    }
    return preparePluginStateRoot(dependencies.paths, module.name).pipe(
      mapFailures(descriptorError),
      Effect.map((pluginStateRoot) => {
        const publishRender =
          dependencies.eventService !== undefined && dependencies.redaction !== undefined
            ? makePublishRender(dependencies.eventService, dependencies.redaction)
            : undefined;
        const context = makeLandoPluginContext({
          id: module.name,
          managedFileService: dependencies.managedFileService,
          stateStore: dependencies.stateStore,
          privateFileAccess: dependencies.privateFileAccess,
          pluginStateRoot,
          httpClient: dependencies.httpClient,
          ...(publishRender === undefined ? {} : { publishRender }),
        });
        return {
          id: contribution.id,
          layer: provided.make(context),
          ...(contribution.defaultFor === undefined ? {} : { defaultFor: contribution.defaultFor }),
        };
      }),
    );
  });
});

const layerInstalled = (selected: RouterServiceRegistration) =>
  Effect.map(coordinateRouterStartup, (coordinate) =>
    Layer.effect(
      RouterService,
      Effect.gen(function* () {
        const router = yield* RouterService;
        const prepare = router.prepare;
        return RouterService.of({
          ...router,
          ...(prepare === undefined
            ? {}
            : {
                prepare: Effect.fn("RouterService.prepareWithGlobalMutation")((config) =>
                  coordinate(router.id, prepare(config)),
                ),
              }),
          setup: Effect.fn("RouterService.setupWithGlobalMutation")((config, options) =>
            coordinate(router.id, router.setup(config, options)),
          ),
        });
      }),
    ).pipe(Layer.provide(selected.layer.pipe(Layer.provide(DeferredCertificateAuthority.layer)))),
  );

/**
 * Withdraw an owner's routes through every installed router. Registrations are built only when a
 * withdrawal runs, so a broken router that is not selected cannot fail bootstrap. Every router is
 * attempted; the withdrawal fails when any of them could not be built or could not withdraw.
 */
const withdrawThroughInstalled = (registry: RouterServiceRegistryShape, ids: ReadonlyArray<string>) =>
  Effect.map(
    Effect.context<InstalledRouterServices>(),
    (captured) => (remove: (router: RouterServiceShape) => Effect.Effect<void, ProxyError>) =>
      runAllAndMergeFailures(
        ids.map((id) =>
          registry.select({ explicit: id }).pipe(
            Effect.flatMap((registration) =>
              Layer.build(registration.layer.pipe(Layer.provide(DeferredCertificateAuthority.layer))),
            ),
            Effect.flatMap((context) => remove(Context.get(context, RouterService))),
            Effect.scoped,
          ),
        ),
      ).pipe(Effect.provide(captured)),
  );

/**
 * Only selection failures become unavailable routers; selected plugin build failures still
 * fail bootstrap.
 */
export const layerSelected = Layer.unwrap(
  Effect.flatMap(RouterServiceRegistry, (registry) =>
    Effect.flatMap(registry.list, (ids) =>
      ids.length === 0
        ? Effect.succeed(UnavailableRouterService.layerUnavailable)
        : registry.select().pipe(
            Effect.matchEffect({
              onFailure: (reason) =>
                Effect.map(withdrawThroughInstalled(registry, ids), (withdraw) =>
                  UnavailableRouterService.layerUnavailableFor(
                    reason,
                    (owner) => withdraw((router) => router.removeRoutes(owner)),
                    (owner) =>
                      withdraw((router) => UnavailableRouterService.removeRouterRouteFiles(router, owner)),
                  ),
                ),
              onSuccess: layerInstalled,
            }),
          ),
    ),
  ),
);
