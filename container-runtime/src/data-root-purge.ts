import { mapFailures } from "@lando/sdk/command-result";
import { engineEndpointDisplay } from "@lando/sdk/engine-placement";
import { Effect, Result } from "effect";
import { removeRuntimeContainer } from "./container-removal.ts";
import { type IsPhysicalNetworkName, makePurgeCandidates, purgeKinds } from "./data-root-purge-candidates.ts";
import { makeDataRootPurgeImages } from "./data-root-purge-images.ts";
import type { EngineHttpApi, EngineHttpRequest, ProviderErrorContext } from "./engine-api.ts";
import { isSuccessStatus } from "./engine-api.ts";
import { apiResponseFailure, missingApi, missingRequest } from "./engine-errors.ts";
import { APP_LABEL, APP_ROOT_LABEL, VOLUME_INSTANCE_LABEL } from "./labels.ts";
import { redactString, redactorFor } from "./redact.ts";
import { readDataRootAdoptionReceipts } from "./resource-ownership-records.ts";
import { stopTimedOutMessage, withinStopDeadline } from "./stop-container.ts";

const operation = "uninstall.purge";
export type DataRootPurgeOptions = {
  readonly endpoint: string;
  readonly dataRoot: string;
  readonly buildStore: string;
  readonly pluginId: string;
  readonly isPhysicalNetworkName?: IsPhysicalNetworkName;
};

/**
 * Read and validate recorded ownership without probing or listing the engine. A caller that
 * removes a verified machine whole uses this so unreadable records still block purge.
 */
export const preflightDataRootPurgeRecords = Effect.fn("DataRootPurge.preflightRecords")(function* (
  ctx: ProviderErrorContext,
  options: Pick<DataRootPurgeOptions, "dataRoot" | "endpoint" | "pluginId"> & {
    readonly reason: string;
  },
) {
  const endpoint = redactString(engineEndpointDisplay(options.endpoint), redactorFor(ctx));
  yield* readDataRootAdoptionReceipts(ctx.providerId, options);
  return { kind: "skipped" as const, endpoint, reason: options.reason };
});

export const preflightDataRootPurge = Effect.fn("DataRootPurge.preflight")(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  options: DataRootPurgeOptions,
) {
  const endpoint = redactString(engineEndpointDisplay(options.endpoint), redactorFor(ctx));
  const ownership = yield* readDataRootAdoptionReceipts(ctx.providerId, options);
  const send = api.request;
  if (!send) return yield* missingApi(ctx, operation);
  const probe = yield* send({ method: "GET", path: "/_ping" }).pipe(
    Effect.timeout("2 seconds"),
    Effect.result,
  );
  if (Result.isFailure(probe) || !isSuccessStatus(probe.success.status)) {
    const reason = Result.isFailure(probe) ? probe.failure.message : `HTTP ${probe.success.status}`;
    return { kind: "skipped" as const, endpoint, reason };
  }

  const invalid = (message: string) => missingRequest(ctx, operation, message);
  const request = (input: EngineHttpRequest) =>
    send(input).pipe(
      Effect.timeout("60 seconds"),
      mapFailures((error) =>
        error._tag === "TimeoutError" ? invalid(`Engine request timed out: ${input.path}`) : error,
      ),
    );
  const boundedApi = { request };
  const read = Effect.fnUntraced(function* (input: EngineHttpRequest, absentOk = false) {
    const response = yield* request(input);
    if (!isSuccessStatus(response.status) && !(absentOk && response.status === 404)) {
      return yield* apiResponseFailure(
        ctx,
        operation,
        response,
        `Engine request returned HTTP ${response.status}: ${input.path}`,
      );
    }
    return response;
  });
  const { list, listCandidates, countOutsideScope, inspect, owns, shared, coherent } = makePurgeCandidates(
    ownership,
    ctx.providerId,
    { read, invalid },
    options.isPhysicalNetworkName,
  );
  const imagePurge = makeDataRootPurgeImages(boundedApi, ctx, {
    buildStore: options.buildStore,
    read,
    listUsers: (id) => list("container", { ancestor: [id] }),
  });
  const counts = { container: 0, network: 0, volume: 0, image: 0 };
  const apps = new Map<string, { readonly appId: string; readonly appRoot: string }>();
  let syncPresent = false;
  for (const kind of purgeKinds) {
    for (const ref of yield* listCandidates(kind)) {
      const found = yield* inspect(kind, ref);
      if (!found || !owns(found)) continue;
      if (found.labels["dev.lando.sync.kind"] !== undefined) syncPresent = true;
      if (!coherent(found)) continue;
      counts[kind]++;
      const appId = found.labels[APP_LABEL];
      const appRoot = found.labels[APP_ROOT_LABEL];
      if (kind === "container" && appId && appRoot) apps.set(appRoot, { appId, appRoot });
    }
  }
  counts.image = (yield* imagePurge.images).length;

  const sweep = Effect.fn("DataRootPurge.sweep")(function* () {
    const removed: string[] = [];
    const retained: string[] = [];
    const failed: string[] = [];
    let outsideScope = 0;
    const record = Effect.fnUntraced(function* (
      resource: string,
      action: Effect.Effect<void, { readonly message: string }>,
    ) {
      const result = yield* Effect.result(action);
      if (Result.isFailure(result)) failed.push(`${resource}: ${result.failure.message}`);
    });
    for (const kind of purgeKinds) {
      yield* record(
        `${kind} discovery`,
        Effect.gen(function* () {
          const candidates = yield* listCandidates(kind);
          outsideScope += yield* countOutsideScope(kind, candidates);
          const bridges: string[] = [];
          const remove = Effect.fnUntraced(function* (ref: string, bridge = false) {
            const resource = `${kind} ${ref}`;
            const found = yield* inspect(kind, ref);
            if (!found) return;
            if (!owns(found)) {
              outsideScope++;
              return;
            }
            if (!coherent(found)) {
              retained.push(`${resource}: structural ownership unverified`);
              return;
            }
            if (kind === "network" && shared(found) && !bridge) {
              bridges.push(ref);
              return;
            }
            if (bridge) {
              const attached = yield* list("container", { network: [ref] });
              if (!shared(found) || found.attached || attached.length > 0) {
                retained.push(`${resource}: shared network changed or has attached endpoints`);
                return;
              }
            }
            if (kind === "container") {
              // Sent without the flat request limit, which would cut off a longer grace period.
              const outcome = yield* withinStopDeadline(
                send({ method: "POST", path: `/containers/${encodeURIComponent(ref)}/stop` }),
                found.stopGrace,
              );
              if (outcome._tag === "TimedOut")
                return yield* invalid(`${stopTimedOutMessage(outcome.seconds)} It was not removed.`);
              const stopped = outcome.value;
              if (stopped.status === 404) return;
              if (!isSuccessStatus(stopped.status) && stopped.status !== 304) {
                return yield* apiResponseFailure(ctx, operation, stopped, `Cannot stop ${resource}.`);
              }
              if (yield* removeRuntimeContainer(boundedApi, ref, { ...ctx, operation }))
                removed.push(resource);
              return;
            }
            if (kind === "volume") {
              const fresh = yield* inspect(kind, ref);
              if (!fresh) return;
              if (
                !owns(fresh) ||
                !coherent(fresh) ||
                fresh.labels[VOLUME_INSTANCE_LABEL] !== found.labels[VOLUME_INSTANCE_LABEL] ||
                Object.entries(found.labels).some(([key, value]) => fresh.labels[key] !== value)
              ) {
                retained.push(`${resource}: volume generation or ownership changed`);
                return;
              }
            }
            const deleted = yield* read(
              { method: "DELETE", path: `/${kind}s/${encodeURIComponent(ref)}` },
              true,
            );
            if (deleted.status !== 404) removed.push(resource);
          });
          for (const ref of candidates) yield* record(`${kind} ${ref}`, remove(ref));
          for (const ref of bridges) yield* record(`${kind} ${ref}`, remove(ref, true));
        }),
      );
    }
    yield* record(
      "image discovery",
      Effect.gen(function* () {
        const images = yield* imagePurge.sweep();
        removed.push(...images.removed);
        retained.push(...images.retained);
        failed.push(...images.failed);
      }),
    );
    return { endpoint, removed, retained, failed, outsideScope };
  });
  return { kind: "reachable" as const, endpoint, counts, apps: [...apps.values()], syncPresent, sweep };
});
