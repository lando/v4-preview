import { engineEndpointDisplay, isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import type { EngineIdentity } from "@lando/sdk/schema";
import { Cause, Effect, Result } from "effect";
import { removeRuntimeContainer } from "./container-removal.ts";
import { makePurgeCandidates, purgeKinds } from "./data-root-purge-candidates.ts";
import { makeDataRootPurgeImages } from "./data-root-purge-images.ts";
import type { EngineHttpApi, EngineHttpRequest, ProviderErrorContext } from "./engine-api.ts";
import { isSuccessStatus } from "./engine-api.ts";
import { apiResponseFailure, missingApi, missingRequest } from "./engine-errors.ts";
import { APP_LABEL, APP_ROOT_LABEL, VOLUME_INSTANCE_LABEL } from "./labels.ts";
import { redactString, redactorFor } from "./redact.ts";
import { readDataRootAdoptionReceipts } from "./resource-ownership-records.ts";
import { withinStopDeadline } from "./stop-container.ts";

const operation = "uninstall.purge";
export type DataRootPurgeOptions = {
  readonly endpoint: string;
  readonly dataRoot: string;
  readonly buildStore: string;
  readonly pluginId: string;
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
  options: DataRootPurgeOptions & {
    readonly storage?: { readonly identity: EngineIdentity | undefined };
  },
) {
  const endpoint = redactString(engineEndpointDisplay(options.endpoint), redactorFor(ctx));
  const ownership = yield* readDataRootAdoptionReceipts(ctx.providerId, {
    ...options,
    identity: options.storage?.identity,
  });
  const send = api.request;
  if (!send) return yield* missingApi(ctx, operation);
  const probe = yield* send({ method: "GET", path: "/_ping" }).pipe(
    Effect.timeout("2 seconds"),
    Effect.result,
  );
  if (Result.isFailure(probe) || !isSuccessStatus(probe.success.status)) {
    const pingFailure = Result.isSuccess(probe)
      ? ("http-error" as const)
      : Cause.isTimeoutError(probe.failure)
        ? ("timeout" as const)
        : ("request-failed" as const);
    return {
      kind: "skipped",
      endpoint,
      reason: Result.isSuccess(probe)
        ? `HTTP ${probe.success.status}`
        : pingFailure === "timeout"
          ? "Engine ping timed out."
          : "Engine ping request failed.",
      proofFailure: { provider: ctx.providerId, probe: "/_ping", reason: pingFailure },
    } as const;
  }

  const invalid = (message: string) => missingRequest(ctx, operation, message);
  const read = Effect.fnUntraced(function* (input: EngineHttpRequest, absentOk = false) {
    const response = yield* send(input);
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
    {
      read,
      invalid,
      reserveMarker:
        options.storage?.identity === undefined || isPodmanStorageIdentity(options.storage.identity),
    },
  );
  const imagePurge = makeDataRootPurgeImages(api, ctx, {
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

  const scopeIsEmpty = Effect.gen(function* () {
    for (const kind of purgeKinds) {
      if ((yield* listCandidates(kind)).size > 0) return false;
    }
    return !(yield* imagePurge.hasCandidates);
  }).pipe(Effect.catch(() => Effect.succeed(false)));

  const sweep = Effect.fn("DataRootPurge.sweep")(function* () {
    if (options.storage !== undefined && options.storage.identity === undefined) {
      // A setup-only root can retire after read-only discovery confirms there is nothing to sweep.
      const empty = yield* scopeIsEmpty;
      return {
        endpoint,
        removed: [],
        retained: empty
          ? []
          : [
              "Engine storage identity could not be verified; no resources were removed. Check that the connection reaches the intended store and rerun `lando uninstall --purge --dry-run`. If the store has no identity marker, back up the data and manually review its resources, or use `lando uninstall --keep-data` to leave them in place.",
            ],
        failed: [],
        outsideScope: 0,
      };
    }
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
              const outcome = yield* withinStopDeadline(
                send({ method: "POST", path: `/containers/${encodeURIComponent(ref)}/stop` }),
                found.stopGrace,
              );
              if (outcome._tag === "TimedOut")
                return yield* invalid(`${outcome.message} It was not removed.`);
              const stopped = outcome.value;
              if (stopped.status === 404) return;
              if (!isSuccessStatus(stopped.status) && stopped.status !== 304) {
                return yield* apiResponseFailure(ctx, operation, stopped, `Cannot stop ${resource}.`);
              }
              if (yield* removeRuntimeContainer(api, ref, { ...ctx, operation })) removed.push(resource);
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
