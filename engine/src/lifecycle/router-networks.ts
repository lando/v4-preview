import type { AppPlanBase, ServiceContainerChange, ServiceName } from "@lando/sdk/schema";
import {
  type AppNetworkReconcile,
  ConfigService,
  GlobalAppService,
  PathsService,
  PluginRegistry,
  type RouterServiceShape,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import type { ProgressEmitter } from "@lando/sdk/task-progress";
import { Effect, Option, Result } from "effect";

import { reconcileGlobalServiceAppNetworks } from "../global-app/app-networks.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { unavailableRouterReason } from "../subsystems/proxy/api.ts";
import { selectRouterContribution } from "../subsystems/proxy/selection.ts";

const CODE = "LANDO_ROUTER_APP_NETWORK_FAILED";
// A bridge that keeps refusing usually belongs to an app whose record outlived it (a deleted folder,
// a provider switch); destroying that app removes the record, its names, and the router's attachment.
const FAILED_REMEDIATION =
  "Run `lando doctor` to check the runtime provider, then start an app again to retry. If the same network keeps failing, run `lando destroy --keep-data` in the folder of the app that owns it, or `lando destroy --root <path> --keep-data` if that folder is gone.";

const publishReconcileOutcome = (
  outcome: Result.Result<
    AppNetworkReconcile | undefined,
    { readonly message: string; readonly remediation?: string | undefined }
  >,
  options: { readonly owner: string; readonly events?: ProgressEmitter },
) => {
  const publish = options.events === undefined ? undefined : { events: options.events };
  if (Result.isFailure(outcome)) {
    return publishCommandWarnings(
      [
        {
          code: CODE,
          message: `The router could not update its membership of app networks, so public hostnames may not resolve, or may still resolve, from Lando containers. ${outcome.failure.message}`,
          ...(outcome.failure.remediation === undefined ? {} : { remediation: outcome.failure.remediation }),
          context: { owner: options.owner },
        },
      ],
      publish,
    );
  }
  const failed = outcome.success?.failed ?? [];
  if (failed.length === 0) return Effect.void;
  return publishCommandWarnings(
    [
      {
        code: CODE,
        message: `The router could not update ${failed.length === 1 ? "one app network" : `${failed.length} app networks`}, so public hostnames may not resolve, or may still resolve, from those apps' containers. ${failed.map(({ network, reason }) => `${network}: ${reason}`).join("; ")}`,
        remediation: FAILED_REMEDIATION,
        context: { owner: options.owner, networks: failed.map(({ network }) => network).join(",") },
      },
    ],
    publish,
  );
};

const actionNeedsAppNetworkRejoin = (action: ServiceContainerChange["action"] | undefined): boolean => {
  switch (action) {
    case "kept":
      return false;
    // An app may have been destroyed, or an earlier rejoin missed, while this container was stopped.
    case "started":
    case "created":
    case "replaced":
    case undefined:
      return true;
  }
};

/**
 * Rejoin applied apps' networks when a global apply created, replaced or started a service backing
 * the selected router. Runs right after apply succeeds, before readiness or route publication, using
 * the provider and recorded global plan already in hand. Warnings are published outside the leaf
 * membership lock and never fail the command.
 */
export const rejoinAppliedRouterAppNetworks = Effect.fn("Lifecycle.rejoinAppliedRouterAppNetworks")(
  function* (input: {
    readonly provider: Pick<
      RuntimeProviderShape,
      "id" | "capabilities" | "appliedPlans" | "reconcileAppNetworks"
    >;
    readonly plan: AppPlanBase;
    readonly appliedServices: ReadonlyArray<ServiceName>;
    readonly changes?: Readonly<Record<string, ServiceContainerChange>> | undefined;
  }) {
    if (
      input.provider.capabilities.appNetworkAttach !== true ||
      input.provider.reconcileAppNetworks === undefined
    )
      return;
    const needsRejoin = input.appliedServices.filter((service) =>
      actionNeedsAppNetworkRejoin(input.changes?.[service]?.action),
    );
    if (needsRejoin.length === 0) return;
    const plugins = yield* PluginRegistry;
    const config = yield* Effect.serviceOption(ConfigService);
    const settings = yield* Effect.result(
      Effect.all({
        manifests: plugins.list,
        configured: Option.isSome(config)
          ? config.value.get("defaultRouterService")
          : Effect.succeed(undefined),
      }),
    );
    if (Result.isFailure(settings)) {
      yield* publishReconcileOutcome(Result.fail(settings.failure), { owner: String(input.plan.id) });
      return;
    }
    const paths = yield* PathsService;
    const selected = yield* selectRouterContribution({
      contributions: settings.success.manifests.flatMap(
        (manifest) => manifest.contributes?.routerServices ?? [],
      ),
      configured: settings.success.configured,
      platform: paths.platform,
    }).pipe(Effect.option);
    if (Option.isNone(selected)) return;
    const backing = new Set(selected.value.requires?.globalServices ?? []);
    const routerServices = needsRejoin.filter((service) => backing.has(String(service)));
    for (const service of routerServices) {
      const outcome = yield* Effect.result(
        reconcileGlobalServiceAppNetworks(input.provider, input.plan, service),
      );
      yield* publishReconcileOutcome(outcome, { owner: String(input.plan.id) });
    }
  },
);

/**
 * Bring the router's membership of app networks in line with the applied apps on its provider:
 * every applied app's private network carries the exact route hostnames of every applied routed
 * app, and the router leaves the networks of apps that are gone. The desired state is read under
 * the leaf membership lock, so concurrent operations converge. `owner` names the app whose operation
 * triggered this in any warning; `trigger` skips the work for an app on another provider.
 * In-container public names add to an operation that already succeeded, so problems only warn.
 */
export const reconcileRouterAppNetworks = Effect.fn("Lifecycle.reconcileRouterAppNetworks")(function* (
  router: RouterServiceShape,
  options: {
    readonly owner: string;
    readonly trigger?: Pick<AppPlanBase, "provider">;
    readonly events?: ProgressEmitter;
  },
) {
  const reconcile = router.reconcileAppNetworks;
  if (reconcile === undefined || unavailableRouterReason(router) !== undefined) return;
  if (options.trigger !== undefined) {
    const globalApp = yield* Effect.serviceOption(GlobalAppService);
    const providerId = Option.isSome(globalApp)
      ? yield* Effect.result(globalApp.value.providerId)
      : undefined;
    if (
      providerId !== undefined &&
      Result.isSuccess(providerId) &&
      providerId.success !== options.trigger.provider
    )
      return;
  }
  const outcome = yield* Effect.result(reconcile);
  yield* publishReconcileOutcome(outcome, options);
});
