import { mapFailures } from "@lando/sdk/command-result";
import { type ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type ServiceName,
  landoAppNetworkName,
  landoServiceNetworkAttachments,
} from "@lando/sdk/schema";
import type { AppNetworkReconcile, ProviderError } from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";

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

type AttachmentOperation = "reconcileAppNetworks" | "bringDown.network";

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

/** One network the container is on, as the engine's container inspect reports it. */
type Endpoint = {
  readonly name: string;
  readonly networkId: string | undefined;
  readonly aliases: ReadonlyArray<string>;
};

const NetworkLabels = Schema.Struct({
  Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
});

const OPERATION = "reconcileAppNetworks";
const OWNERSHIP_INSPECT_CONCURRENCY = 4;

/** The container's network endpoints. An unreadable inspect fails rather than reading as "on no network". */
const observeEndpoints = Effect.fnUntraced(function* (deps: AttachmentDeps, containerId: string) {
  const response = yield* send(deps, OPERATION, {
    method: "GET",
    path: `/containers/${encodeURIComponent(containerId)}/json`,
  });
  if (response.status !== 200)
    return yield* failure(
      deps.ctx,
      OPERATION,
      `provider-${deps.ctx.providerId} container inspect failed.`,
      response,
    );
  const decoded = Schema.decodeUnknownOption(ContainerNetworks)(
    yield* parseEngineJson(response, deps.ctx, OPERATION),
  );
  if (Option.isNone(decoded))
    return yield* failure(
      deps.ctx,
      OPERATION,
      `provider-${deps.ctx.providerId} returned an unreadable container network inspect.`,
      response,
    );
  return Object.entries(decoded.value.NetworkSettings?.Networks ?? {}).map(
    ([name, endpoint]): Endpoint => ({
      name,
      networkId: endpoint.NetworkID ?? undefined,
      aliases: endpoint.Aliases ?? [],
    }),
  );
});

/** The Lando app that owns a network the container is on, or undefined for a network Lando does not own. */
const networkOwnerApp = Effect.fnUntraced(function* (deps: AttachmentDeps, reference: string) {
  const response = yield* send(deps, OPERATION, {
    method: "GET",
    path: `/networks/${encodeURIComponent(reference)}`,
  });
  if (response.status === 404) return undefined;
  if (response.status !== 200)
    return yield* failure(
      deps.ctx,
      OPERATION,
      `provider-${deps.ctx.providerId} network inspect failed.`,
      response,
    );
  const parsed = yield* parseEngineJson(response, deps.ctx, OPERATION);
  const decoded = Schema.decodeUnknownOption(NetworkLabels)(Array.isArray(parsed) ? parsed[0] : parsed);
  return Option.isSome(decoded) ? decoded.value.Labels?.[APP_LABEL] : undefined;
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

const connect = Effect.fnUntraced(function* (
  deps: AttachmentDeps,
  networkId: string,
  containerId: string,
  aliases: ReadonlyArray<string>,
) {
  const response = yield* send(deps, OPERATION, networkConnectRequest(networkId, containerId, aliases));
  if (!isNetworkConnected(response))
    return yield* failure(
      deps.ctx,
      OPERATION,
      `provider-${deps.ctx.providerId} network connect failed with HTTP ${response.status}.`,
      response,
    );
});

/**
 * Make `service` of `plan` a member of exactly the private networks of `apps`, each with exactly
 * `aliases`, from one inspect of its container, in three passes: join the networks it is missing,
 * then reconnect those whose aliases differ (engines cannot edit aliases in place; the engine's own
 * aliases, the container name and short id, are not drift), then leave every other Lando app network
 * it is on. A reconnect is a plain connect, so the container may get a new address on that network
 * and callers that cached the old one must resolve the name again; requesting the old address would
 * persist it on the container, and another container may hold it by the next start. Each network is
 * handled on its own: a refused step is reported as failed and the rest still converge. Networks the
 * service's own plan attaches it to are never touched, so the router's shared-network endpoint and
 * its backend connections survive. Only networks labelled as another app's are left, so an
 * unlabelled legacy app bridge the router once joined stays until that app is destroyed, when
 * bring-down disconnects it.
 *
 * On Podman an app bridge is created with route metric 50 and the shared network keeps netavark's
 * default of 100, so the container's default route follows the newest app bridge it joined.
 * Netavark sets the bridge's rp_filter to loose (2) for this asymmetric case and backends stay
 * on-link, so routing still works; it does couple the router's egress to that app's lifetime.
 * Docker keeps the gateway on the router's create-time endpoint, which carries `GwPriority: 1`.
 */
export const reconcileAppNetworks = Effect.fn("RuntimeProvider.reconcileAppNetworks")(function* (
  deps: AttachmentDeps,
  plan: AppPlanBase,
  service: ServiceName,
  apps: ReadonlyArray<AppPlanBase>,
  aliases: ReadonlyArray<string>,
): Effect.fn.Return<AppNetworkReconcile, ProviderError> {
  const failed: Array<AppNetworkReconcile["failed"][number]> = [];
  const done = (): AppNetworkReconcile => ({ failed });
  const planned = plan.services[service];
  if (planned === undefined) return done();
  const own = new Set(landoServiceNetworkAttachments(plan, planned).map(({ name }) => name));
  const containerId = yield* inspectOwnedNativeId(
    deps.api,
    {
      kind: "container",
      name: serviceContainerName(plan, service),
      labels: containerOwnershipLabels(plan, service),
    },
    deps.ctx,
  );
  if (containerId === undefined) return done();
  const endpoints = yield* observeEndpoints(deps, containerId);
  const step = <A>(network: string, effect: Effect.Effect<A, ProviderError>) =>
    effect.pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch((error: ProviderError) =>
        Effect.sync(() => {
          failed.push({ network, reason: error.message });
          return { ok: false as const };
        }),
      ),
    );
  const candidates = apps.flatMap((app) => {
    const name = landoAppNetworkName(app);
    return name === undefined || own.has(name) ? [] : [{ app, name }];
  });
  // Inspect concurrently, then consume results in input order. Writes on the router stay serial.
  const inspected = yield* Effect.forEach(
    candidates,
    ({ app, name }) =>
      Effect.result(
        inspectOwnedNativeId(
          deps.api,
          {
            kind: "network",
            name,
            labels: networkOwnershipLabels(app),
            legacy: app.identity?.dataRoot === undefined ? "accept" : "reject",
          },
          deps.ctx,
        ),
      ).pipe(Effect.map((owned) => ({ name, owned }))),
    { concurrency: OWNERSHIP_INSPECT_CONCURRENCY },
  );
  const desired = new Map<string, string>();
  const protectedNames = new Set(own);
  const ownIds = new Set(
    endpoints.flatMap(({ name, networkId }) => (own.has(name) && networkId !== undefined ? [networkId] : [])),
  );
  for (const { name, owned } of inspected) {
    if (Result.isFailure(owned)) {
      failed.push({ network: name, reason: owned.failure.message });
      // An unreadable bridge keeps its attachment.
      protectedNames.add(name);
    } else if (owned.success !== undefined) {
      protectedNames.add(name);
      if (!ownIds.has(owned.success) && !desired.has(owned.success)) desired.set(owned.success, name);
    }
  }
  const byName = new Map(endpoints.map((endpoint) => [endpoint.name, endpoint]));
  const byId = new Map(endpoints.map((endpoint) => [endpoint.networkId, endpoint]));
  const engineAliases = new Set([serviceContainerName(plan, service), containerId.slice(0, 12)]);
  const wanted = new Set(aliases);
  const changed: Array<{ name: string; networkId: string }> = [];
  // Join missing networks first: they have no gap, so a starting app's own bridge is ready soonest.
  for (const [networkId, name] of desired) {
    const endpoint = byId.get(networkId) ?? byName.get(name);
    if (endpoint === undefined) {
      yield* step(name, connect(deps, networkId, containerId, aliases));
      continue;
    }
    const current = new Set(endpoint.aliases);
    const drift = endpoint.aliases.some((alias) => !wanted.has(alias) && !engineAliases.has(alias));
    if (drift || !aliases.every((alias) => current.has(alias))) changed.push({ name, networkId });
  }
  for (const network of changed) {
    const left = yield* step(network.name, disconnect(deps, OPERATION, network.networkId, containerId));
    if (left.ok) yield* step(network.name, connect(deps, network.networkId, containerId, aliases));
  }
  for (const endpoint of endpoints) {
    if (
      protectedNames.has(endpoint.name) ||
      (endpoint.networkId !== undefined &&
        (ownIds.has(endpoint.networkId) || desired.has(endpoint.networkId)))
    )
      continue;
    const reference = endpoint.networkId ?? endpoint.name;
    const owner = yield* step(endpoint.name, networkOwnerApp(deps, reference));
    // Only another app's Lando network is one this operation could have joined.
    if (!owner.ok || owner.value === undefined || owner.value === String(plan.id)) continue;
    yield* step(endpoint.name, disconnect(deps, OPERATION, reference, containerId));
  }
  return done();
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
    plan: AppPlanBase,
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
