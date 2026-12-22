import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, LANDO_DATA_ROOT_LABEL, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { ProviderError, ServiceRuntimeInfo } from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import type { EngineHttpApi, ProviderErrorContext } from "../engine-api.ts";
import { engineApiFailure, missingApi, parseEngineJson } from "../engine-errors.ts";
import { APP_LABEL, APP_ROOT_LABEL, SERVICE_LABEL } from "../labels.ts";
import { serviceContainerOwnershipProblem } from "../native-ownership.ts";
import { redactResponseDetails, redactorFor, withApiReason } from "../redact.ts";
import {
  containerStartedAt,
  parkedRunObservation,
  restartCountFromInspect,
  runObservationFromInspectState,
  runObservationFromListState,
} from "../run-observation.ts";
import {
  type ContainerInspect,
  mountObservationFromInspect,
  publicationObservationFromInspect,
  stopObservationFromInspect,
} from "./inspect.ts";

const Containers = Schema.Array(
  Schema.Struct({
    Id: Schema.String,
    State: Schema.optionalKey(Schema.String),
    Names: Schema.optionalKey(Schema.Array(Schema.String)),
    Labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
);

/** One engine container list call filtered by `label` entries, and by one network when given, decoded. */
export const listLabeledContainerRows = Effect.fn("RuntimeProvider.listLabeled")(function* (
  api: EngineHttpApi | undefined,
  ctx: ProviderErrorContext,
  label: ReadonlyArray<string>,
  network?: string,
): Effect.fn.Return<typeof Containers.Type, ProviderInternalError | ProviderUnavailableError> {
  const request = api?.request;
  if (request === undefined) {
    return yield* Effect.fail(
      missingApi(ctx, "list", `provider-${ctx.providerId} list requires an engine API client.`),
    );
  }
  const filters = network === undefined ? { label } : { label, network: [network] };
  const query = new URLSearchParams({ all: "true", filters: JSON.stringify(filters) });
  const input = { method: "GET", path: `/containers/json?${query}` } as const;

  const response = yield* request(input).pipe(
    mapFailures((cause) => engineApiFailure(ctx, "list", input, cause)),
  );
  if (response.status < 200 || response.status >= 300) {
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId: ctx.providerId,
        operation: "list",
        message: withApiReason(
          `provider-${ctx.providerId} list failed with HTTP ${response.status}.`,
          response,
          redactorFor(ctx),
        ),
        details: redactResponseDetails(response, redactorFor(ctx)),
        remediation: ctx.remediation,
      }),
    );
  }
  const decoded = yield* parseEngineJson(response, ctx, "list", {
    details: { status: response.status, body: response.body },
  });
  return yield* Schema.decodeUnknownEffect(Containers)(decoded).pipe(
    mapFailures(
      (cause) =>
        new ProviderInternalError({
          providerId: ctx.providerId,
          operation: "list",
          message: "Container engine returned an invalid container list.",
          remediation: ctx.remediation,
          cause,
        }),
    ),
  );
});

export const discoverLabeledContainers = Effect.fn("RuntimeProvider.discover")(function* (
  api: EngineHttpApi | undefined,
  ctx: ProviderErrorContext,
  app?: AppId,
): Effect.fn.Return<ReadonlyArray<ServiceRuntimeInfo>, ProviderError> {
  const label = app === undefined ? APP_LABEL : `${APP_LABEL}=${app}`;
  const containers = yield* listLabeledContainerRows(api, ctx, [label]);
  return containers.flatMap((container): ReadonlyArray<ServiceRuntimeInfo> => {
    const labels = container.Labels ?? {};
    const app = labels[APP_LABEL];
    const service = labels[SERVICE_LABEL];
    if (app === undefined || service === undefined) return [];
    const appRoot = labels[APP_ROOT_LABEL];
    const nativeName = container.Names?.[0]?.replace(/^\//u, "");
    return [
      {
        providerId: ProviderId.make(ctx.providerId),
        app: AppId.make(app),
        ...(appRoot === undefined ? {} : { appRoot: AbsolutePath.make(appRoot) }),
        service: ServiceName.make(service),
        containerId: container.Id,
        ...(nativeName ? { nativeName } : {}),
        ...parkedRunObservation(runObservationFromListState(container.State), labels),
        publications: { status: "unknown" },
        labels,
      },
    ];
  });
});

/**
 * Fills a discovered row no plan describes from that container's own inspection, so its mount table
 * proves what it holds and its run state is as full as a planned row's. Addressed by id: a reused
 * name would attach another container's table to it.
 */
export const observeUnplannedContainer = Effect.fn("RuntimeProvider.observeUnplanned")(function* (
  api: EngineHttpApi | undefined,
  ctx: ProviderErrorContext,
  row: ServiceRuntimeInfo & { readonly containerId: string },
): Effect.fn.Return<ServiceRuntimeInfo, ProviderError> {
  const request = api?.request;
  if (request === undefined) {
    return yield* Effect.fail(
      missingApi(ctx, "list", `provider-${ctx.providerId} list requires an engine API client.`),
    );
  }
  const input = { method: "GET", path: `/containers/${encodeURIComponent(row.containerId)}/json` } as const;
  const response = yield* request(input).pipe(
    mapFailures((cause) => engineApiFailure(ctx, "list", input, cause)),
  );
  if (response.status === 404) return { ...row, publications: { status: "missing" } };
  if (response.status < 200 || response.status >= 300) return row;
  const inspected = (yield* parseEngineJson(response, ctx, "list")) as ContainerInspect;
  const startedAt = containerStartedAt(inspected.State);
  const restartCount = restartCountFromInspect(inspected);
  const stop = stopObservationFromInspect(inspected);
  const details = {
    publications: publicationObservationFromInspect(inspected),
    mounts: mountObservationFromInspect(inspected),
    ...(typeof inspected.Image === "string" && inspected.Image.length > 0
      ? { imageIdentity: inspected.Image }
      : {}),
    ...(stop === undefined ? {} : { stop }),
    ...(restartCount === undefined ? {} : { restartCount }),
    ...(startedAt === undefined ? {} : { lastStartedAt: DateTime.toDate(startedAt) }),
  };
  const run = runObservationFromInspectState(inspected.State);
  if (run.status === "unknown") return { ...row, ...details };
  const {
    status: _status,
    exitCode: _exitCode,
    oomKilled: _oomKilled,
    health: _health,
    healthCheckedAt: _healthCheckedAt,
    parked: _parked,
    ...identity
  } = row;
  return { ...identity, ...details, ...parkedRunObservation(run, row.labels ?? {}) };
});

/**
 * A container's own `dev.lando.app-root` label is the ownership record: an interrupted apply from
 * another folder can recreate a planned app's same-named container before its plan is saved. When
 * a planned observation and a discovered one share a container id, the label's root wins.
 */
export const labelOwnedSnapshots = (
  planned: ReadonlyArray<ServiceRuntimeInfo>,
  discovered: ReadonlyArray<ServiceRuntimeInfo>,
): ReadonlyArray<ServiceRuntimeInfo> => {
  const labeledRoots = new Map(
    discovered.flatMap((snapshot) => {
      if (snapshot.containerId === undefined || snapshot.appRoot === undefined) return [];
      // A contradictory label set cannot make its own claim about the root authoritative.
      if (
        serviceContainerOwnershipProblem(snapshot.labels, {
          app: String(snapshot.app),
          appRoot: String(snapshot.appRoot),
          dataRoot: snapshot.labels?.[LANDO_DATA_ROOT_LABEL],
          service: String(snapshot.service),
          providerId: String(snapshot.providerId),
        }) !== undefined
      )
        return [];
      return [[snapshot.containerId, snapshot] as const];
    }),
  );
  return planned.map((snapshot) => {
    const labeled = snapshot.containerId === undefined ? undefined : labeledRoots.get(snapshot.containerId);
    return labeled === undefined
      ? snapshot
      : {
          ...snapshot,
          ...(labeled.appRoot === undefined ? {} : { appRoot: labeled.appRoot }),
          ...(labeled.nativeName === undefined ? {} : { nativeName: labeled.nativeName }),
        };
  });
};

export const mergeDiscoveredContainers = (
  planned: ReadonlyArray<ServiceRuntimeInfo>,
  discovered: ReadonlyArray<ServiceRuntimeInfo>,
  includeScratch: boolean,
): ReadonlyArray<ServiceRuntimeInfo> => {
  const owned = labelOwnedSnapshots(planned, discovered);
  const reported = new Set(owned.map((snapshot) => snapshot.containerId));
  return [
    ...owned,
    ...discovered.filter(
      (snapshot) =>
        !reported.has(snapshot.containerId) &&
        (includeScratch || snapshot.labels?.["dev.lando.scratch"] !== "TRUE"),
    ),
  ];
};
