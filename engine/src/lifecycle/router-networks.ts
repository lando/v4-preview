import type { AppPlanBase } from "@lando/sdk/schema";
import { GlobalAppService, type RouterServiceShape } from "@lando/sdk/services";
import type { ProgressEmitter } from "@lando/sdk/task-progress";
import { Effect, Option, Result } from "effect";

import { publishCommandWarnings } from "../services/command-warnings.ts";
import { unavailableRouterReason } from "../subsystems/proxy/api.ts";

const CODE = "LANDO_ROUTER_APP_NETWORK_FAILED";
// A bridge that keeps refusing usually belongs to an app whose record outlived it (a deleted folder,
// a provider switch); destroying that app removes the record, its names, and the router's attachment.
const FAILED_REMEDIATION =
  "Run `lando doctor` to check the runtime provider, then start an app again to retry. If the same network keeps failing, run `lando destroy --keep-data` in the folder of the app that owns it, or `lando destroy --root <path> --keep-data` if that folder is gone.";

/**
 * Bring the router's membership of app networks in line with the applied apps on its provider:
 * every applied app's private network carries the exact route hostnames of every applied routed
 * app, and the router leaves the networks of apps that are gone. The router reads that state under
 * its mutation lock, so concurrent operations converge. `owner` names the app whose operation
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
  const publish = options.events === undefined ? undefined : { events: options.events };
  const outcome = yield* Effect.result(reconcile);
  if (Result.isFailure(outcome)) {
    yield* publishCommandWarnings(
      [
        {
          code: CODE,
          message: `The router could not update its membership of app networks, so public hostnames may not resolve, or may still resolve, from Lando containers. ${outcome.failure.message}`,
          remediation: outcome.failure.remediation,
          context: { owner: options.owner },
        },
      ],
      publish,
    );
    return;
  }
  const failed = outcome.success?.failed ?? [];
  if (failed.length === 0) return;
  yield* publishCommandWarnings(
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
});
