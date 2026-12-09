import { mapFailures } from "@lando/sdk/command-result";
import { type ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type ServiceName,
  landoAppNetworkName,
  landoServiceNetworkAttachments,
} from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { Effect, Option, Schema } from "effect";

import { serviceContainerName } from "../container-name.ts";
import type {
  EngineHttpApi,
  EngineHttpRequest,
  EngineHttpResponse,
  ProviderErrorContext,
} from "../engine-api.ts";
import { engineApiFailure, missingApi, parseEngineJson } from "../engine-errors.ts";
import { APP_LABEL } from "../labels.ts";
import {
  containerOwnershipLabels,
  inspectOwnedNativeId,
  networkOwnershipLabels,
} from "../native-ownership.ts";
import { redactDetails, redactorFor, withApiReason } from "../redact.ts";
import { listLabeledContainerRows } from "./discover.ts";
import {
  isNetworkConnected,
  isNetworkDisconnected,
  networkConnectRequest,
  networkDisconnectRequest,
} from "./network-connect.ts";

type AttachmentOperation = "attachAppNetwork" | "detachAppNetwork" | "bringDown.network";

interface AttachmentDeps {
  readonly api: EngineHttpApi;
  readonly ctx: ProviderErrorContext;
}

const ContainerNetworks = Schema.Struct({
  Id: Schema.String,
  NetworkSettings: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        Networks: Schema.optionalKey(
          Schema.NullOr(
            Schema.Record(
              Schema.String,
              Schema.Struct({
                NetworkID: Schema.optionalKey(Schema.NullOr(Schema.String)),
                Aliases: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
              }),
            ),
          ),
        ),
      }),
    ),
  ),
});

const failure = (
  ctx: ProviderErrorContext,
  operation: AttachmentOperation,
  message: string,
  response: EngineHttpResponse,
) =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation,
    message: withApiReason(message, response, redactorFor(ctx)),
    remediation: ctx.remediation,
    details: redactDetails({ status: response.status, body: response.body }, redactorFor(ctx)),
  });

const send = (deps: AttachmentDeps, operation: AttachmentOperation, request: EngineHttpRequest) =>
  deps.api.request === undefined
    ? Effect.fail(missingApi(deps.ctx, operation))
    : deps.api
        .request(request)
        .pipe(mapFailures((cause) => engineApiFailure(deps.ctx, operation, request, cause)));

/**
 * The verified native ids an attachment change acts on: the service's own container and the app's
 * private network. Undefined when either is absent, the app has no private network, or the service's
 * own plan already attaches it there, because that attachment belongs to the service's lifecycle.
 */
const resolveAttachment = Effect.fnUntraced(function* (
  deps: AttachmentDeps,
  plan: AppPlan,
  service: ServiceName,
  app: AppPlan,
) {
  const network = landoAppNetworkName(app);
  const planned = plan.services[service];
  if (network === undefined || planned === undefined) return undefined;
  if (landoServiceNetworkAttachments(plan, planned).some((attachment) => attachment.name === network))
    return undefined;
  const containerId = yield* inspectOwnedNativeId(
    deps.api,
    {
      kind: "container",
      name: serviceContainerName(plan, service),
      labels: containerOwnershipLabels(plan, service),
    },
    deps.ctx,
  );
  if (containerId === undefined) return undefined;
  const networkId = yield* inspectOwnedNativeId(
    deps.api,
    {
      kind: "network",
      name: network,
      labels: networkOwnershipLabels(app),
      legacy: app.identity?.dataRoot === undefined ? "accept" : "reject",
    },
    deps.ctx,
  );
  if (networkId === undefined) return undefined;
  return { network, networkId, containerId };
});

/** Aliases the container carries on the network, or undefined when it is not attached there. */
const observedAliases = Effect.fnUntraced(function* (
  deps: AttachmentDeps,
  operation: AttachmentOperation,
  target: { readonly network: string; readonly networkId: string; readonly containerId: string },
) {
  const response = yield* send(deps, operation, {
    method: "GET",
    path: `/containers/${encodeURIComponent(target.containerId)}/json`,
  });
  if (response.status !== 200)
    return yield* failure(
      deps.ctx,
      operation,
      `provider-${deps.ctx.providerId} container inspect failed.`,
      response,
    );
  // An unreadable inspect must not read as "not attached": the connect would then report "already
  // connected" and leave stale aliases unnoticed.
  const decoded = Schema.decodeUnknownOption(ContainerNetworks)(
    yield* parseEngineJson(response, deps.ctx, operation),
  );
  if (Option.isNone(decoded))
    return yield* failure(
      deps.ctx,
      operation,
      `provider-${deps.ctx.providerId} returned an unreadable container network inspect.`,
      response,
    );
  const networks = decoded.value.NetworkSettings?.Networks ?? {};
  const entry = Object.entries(networks).find(
    ([name, endpoint]) => name === target.network || endpoint.NetworkID === target.networkId,
  );
  return entry === undefined ? undefined : (entry[1].Aliases ?? []);
});

const disconnect = Effect.fnUntraced(function* (
  deps: AttachmentDeps,
  operation: AttachmentOperation,
  networkId: string,
  containerId: string,
) {
  const response = yield* send(deps, operation, networkDisconnectRequest(networkId, containerId));
  if (!isNetworkDisconnected(response))
    return yield* failure(
      deps.ctx,
      operation,
      `provider-${deps.ctx.providerId} network disconnect failed.`,
      response,
    );
});

/**
 * Join `service` of `plan` to `app`'s private network with exactly `aliases`. An attachment that
 * already carries them is left alone; one with different aliases is reconnected, since engines
 * cannot edit aliases in place. The engine's own aliases (container name and short id) are not drift.
 *
 * On Podman the app bridge is created with route metric 50 and the shared network keeps netavark's
 * default of 100, so the joined container's default route moves to the newest app bridge until it
 * leaves. Netavark sets the bridge's rp_filter to loose (2) for this asymmetric case and backends
 * stay on-link, so routing still works; it does couple the router's egress to that app's lifetime.
 * Docker keeps the gateway on the router's create-time endpoint, which carries `GwPriority: 1`.
 */
export const attachAppNetwork = Effect.fn("RuntimeProvider.attachAppNetwork")(function* (
  deps: AttachmentDeps,
  plan: AppPlan,
  service: ServiceName,
  app: AppPlan,
  aliases: ReadonlyArray<string>,
): Effect.fn.Return<void, ProviderError> {
  const target = yield* resolveAttachment(deps, plan, service, app);
  if (target === undefined) return;
  const observed = yield* observedAliases(deps, "attachAppNetwork", target);
  if (observed !== undefined) {
    const containerName = serviceContainerName(plan, service);
    const desired = new Set(aliases);
    const current = new Set(observed);
    const drift = observed.some(
      (alias) => !desired.has(alias) && alias !== containerName && alias !== target.containerId.slice(0, 12),
    );
    if (!drift && aliases.every((alias) => current.has(alias))) return;
    yield* disconnect(deps, "attachAppNetwork", target.networkId, target.containerId);
  }
  const response = yield* send(
    deps,
    "attachAppNetwork",
    networkConnectRequest(target.networkId, target.containerId, aliases),
  );
  if (!isNetworkConnected(response))
    return yield* failure(
      deps.ctx,
      "attachAppNetwork",
      `provider-${deps.ctx.providerId} network connect failed with HTTP ${response.status}.`,
      response,
    );
});

/** Leave `app`'s private network; an absent container, network, or attachment is already the goal. */
export const detachAppNetwork = Effect.fn("RuntimeProvider.detachAppNetwork")(function* (
  deps: AttachmentDeps,
  plan: AppPlan,
  service: ServiceName,
  app: AppPlan,
): Effect.fn.Return<void, ProviderError> {
  const target = yield* resolveAttachment(deps, plan, service, app);
  if (target === undefined) return;
  if ((yield* observedAliases(deps, "detachAppNetwork", target)) === undefined) return;
  yield* disconnect(deps, "detachAppNetwork", target.networkId, target.containerId);
});

/** Apps' container label value for Lando's global app, whose router is the only container that joins app networks. */
const GLOBAL_APP_LABEL_VALUE = "global";

/**
 * Before an app's private network is deleted, disconnect the global app's containers still on it:
 * an app-network attachment puts the router there, and an engine refuses to delete a network that
 * still has endpoints. Another app's container that joined through its own authored external
 * network is left alone, so that removal still fails loudly instead of silently cutting it off.
 */
export const disconnectGlobalAppContainers = Effect.fn("RuntimeProvider.disconnectGlobalAppContainers")(
  function* (
    deps: AttachmentDeps,
    plan: AppPlan,
    networkId: string,
  ): Effect.fn.Return<void, ProviderUnavailableError | ProviderInternalError> {
    if (plan.id === GLOBAL_APP_LABEL_VALUE) return;
    const rows = yield* listLabeledContainerRows(
      deps.api,
      deps.ctx,
      [`${APP_LABEL}=${GLOBAL_APP_LABEL_VALUE}`],
      networkId,
    );
    for (const row of rows) {
      if (row.Id.length === 0) continue;
      yield* disconnect(deps, "bringDown.network", networkId, row.Id);
    }
  },
);
