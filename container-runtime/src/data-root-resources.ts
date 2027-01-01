import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type DataRootResource,
  type DataRootResourceRemoval,
  LANDO_DATA_ROOT_LABEL,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { isReservedVolume } from "./app-volume-reservation.ts";
import { removeRuntimeContainer } from "./container-removal.ts";
import {
  type EngineHttpApi,
  type EngineHttpRequest,
  type EngineHttpResponse,
  type ProviderErrorContext,
  isSuccessStatus,
} from "./engine-api.ts";
import { apiResponseFailure } from "./engine-errors.ts";
import { encodeEngineFilters } from "./engine-json.ts";
import { APP_LABEL, SERVICE_LABEL } from "./labels.ts";
import { decodeNativeObservation } from "./native-ownership.ts";
import { type StopGrace, stopGraceFromInspectBody } from "./podman/inspect-stop.ts";
import { withinStopDeadline } from "./stop-container.ts";

export type EngineDataRootResource =
  | (DataRootResource & { readonly kind: "container"; readonly state?: string })
  | (DataRootResource & { readonly kind: "network" })
  | (Omit<DataRootResource, "kind"> & { readonly kind: "volume" });

const LIST_OPERATION = "listDataRootResources";
const REMOVE_OPERATION = "removeDataRootResource";

const Labels = Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String)));
const ContainerRows = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      Id: Schema.NonEmptyString,
      Names: Schema.optionalKey(Schema.Array(Schema.String)),
      State: Schema.optionalKey(Schema.String),
      Labels,
    }),
  ),
);
const NetworkRows = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      Id: Schema.NonEmptyString,
      Name: Schema.NonEmptyString,
      Labels,
    }),
  ),
);
const VolumeRows = Schema.fromJsonString(
  Schema.Struct({
    Volumes: Schema.optionalKey(
      Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            Name: Schema.NonEmptyString,
            Labels,
          }),
        ),
      ),
    ),
  }),
);

const malformed = (ctx: ProviderErrorContext, operation: string, message: string) =>
  new ProviderInternalError({
    providerId: ctx.providerId,
    operation,
    message,
    remediation: ctx.remediation,
  });

const unavailable = (ctx: ProviderErrorContext, operation: string) =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation,
    message: "Engine request transport is unavailable.",
    remediation: ctx.remediation,
  });

export const makeDataRootResources = (
  api: Pick<EngineHttpApi, "request">,
  ctx: ProviderErrorContext,
  podman = false,
) => {
  const reservation = { api, providerId: ctx.providerId, podman };
  const send = (
    input: EngineHttpRequest,
  ): Effect.Effect<EngineHttpResponse, ProviderUnavailableError | ProviderInternalError> =>
    api.request === undefined ? Effect.fail(unavailable(ctx, LIST_OPERATION)) : api.request(input);

  const list = (
    kinds: ReadonlyArray<EngineDataRootResource["kind"]>,
    options?: { readonly dataRoot?: string },
  ) =>
    Effect.gen(function* () {
      if (api.request === undefined) return yield* Effect.fail(unavailable(ctx, LIST_OPERATION));
      const filters = encodeEngineFilters({
        label: [
          options?.dataRoot === undefined
            ? LANDO_DATA_ROOT_LABEL
            : `${LANDO_DATA_ROOT_LABEL}=${options.dataRoot}`,
        ],
      });
      const wanted = new Set(kinds);
      const resources: EngineDataRootResource[] = [];
      if (wanted.has("container")) {
        const response = yield* send({ method: "GET", path: `/containers/json?all=true&filters=${filters}` });
        if (!isSuccessStatus(response.status))
          return yield* Effect.fail(
            apiResponseFailure(ctx, LIST_OPERATION, response, `List returned HTTP ${response.status}.`),
          );
        const rows = yield* Schema.decodeUnknownEffect(ContainerRows)(response.body).pipe(
          mapFailures(() => malformed(ctx, LIST_OPERATION, "Engine returned malformed container data.")),
        );
        for (const row of rows) {
          const dataRoot = row.Labels?.[LANDO_DATA_ROOT_LABEL];
          if (dataRoot === undefined || dataRoot.length === 0) continue;
          const name = row.Names?.[0]?.replace(/^\//u, "") ?? row.Id;
          resources.push({
            kind: "container",
            id: row.Id,
            name: name.length > 0 ? name : row.Id,
            dataRoot,
            ...(row.Labels?.[APP_LABEL] === undefined ? {} : { app: row.Labels[APP_LABEL] }),
            ...(row.Labels?.[SERVICE_LABEL] === undefined ? {} : { service: row.Labels[SERVICE_LABEL] }),
            running: row.State === "running",
            ...(row.State === undefined ? {} : { state: row.State }),
          });
        }
      }
      if (wanted.has("network")) {
        const response = yield* send({ method: "GET", path: `/networks?filters=${filters}` });
        if (!isSuccessStatus(response.status))
          return yield* Effect.fail(
            apiResponseFailure(ctx, LIST_OPERATION, response, `List returned HTTP ${response.status}.`),
          );
        const rows = yield* Schema.decodeUnknownEffect(NetworkRows)(response.body).pipe(
          mapFailures(() => malformed(ctx, LIST_OPERATION, "Engine returned malformed network data.")),
        );
        for (const row of rows) {
          const dataRoot = row.Labels?.[LANDO_DATA_ROOT_LABEL];
          if (dataRoot === undefined || dataRoot.length === 0) continue;
          resources.push({
            kind: "network",
            id: row.Id,
            name: row.Name,
            dataRoot,
            ...(row.Labels?.[APP_LABEL] === undefined ? {} : { app: row.Labels[APP_LABEL] }),
            ...(row.Labels?.[SERVICE_LABEL] === undefined ? {} : { service: row.Labels[SERVICE_LABEL] }),
          });
        }
      }
      if (wanted.has("volume")) {
        const response = yield* send({ method: "GET", path: `/volumes?filters=${filters}` });
        if (!isSuccessStatus(response.status))
          return yield* Effect.fail(
            apiResponseFailure(ctx, LIST_OPERATION, response, `List returned HTTP ${response.status}.`),
          );
        const body = yield* Schema.decodeUnknownEffect(VolumeRows)(response.body).pipe(
          mapFailures(() => malformed(ctx, LIST_OPERATION, "Engine returned malformed volume data.")),
        );
        for (const row of body.Volumes ?? []) {
          if (yield* isReservedVolume(reservation, row.Name)) continue;
          const dataRoot = row.Labels?.[LANDO_DATA_ROOT_LABEL];
          if (dataRoot === undefined || dataRoot.length === 0) continue;
          resources.push({
            kind: "volume",
            id: row.Name,
            name: row.Name,
            dataRoot,
            ...(row.Labels?.[APP_LABEL] === undefined ? {} : { app: row.Labels[APP_LABEL] }),
            ...(row.Labels?.[SERVICE_LABEL] === undefined ? {} : { service: row.Labels[SERVICE_LABEL] }),
          });
        }
      }
      return resources;
    });

  const inspect = (
    resource: EngineDataRootResource,
  ): Effect.Effect<
    "absent" | "changed" | { readonly stopGrace: StopGrace },
    ProviderUnavailableError | ProviderInternalError
  > =>
    Effect.gen(function* () {
      const path =
        resource.kind === "container"
          ? (`/containers/${encodeURIComponent(resource.id)}/json` as const)
          : resource.kind === "network"
            ? (`/networks/${encodeURIComponent(resource.id)}` as const)
            : (`/volumes/${encodeURIComponent(resource.id)}` as const);
      const response = yield* send({ method: "GET", path });
      if (response.status === 404) return "absent";
      if (!isSuccessStatus(response.status))
        return yield* Effect.fail(
          apiResponseFailure(ctx, REMOVE_OPERATION, response, `Inspect returned HTTP ${response.status}.`),
        );
      const observed = decodeNativeObservation(response.body);
      if (observed === undefined)
        return yield* Effect.fail(
          malformed(ctx, REMOVE_OPERATION, "Engine returned malformed inspect data."),
        );
      const labels = observed.Config?.Labels ?? observed.Labels ?? observed.labels ?? {};
      const observedName = observed.Name ?? observed.name;
      const name = resource.kind === "container" ? observedName?.replace(/^\//u, "") : observedName;
      const id = resource.kind === "volume" ? observedName : (observed.Id ?? observed.ID ?? observed.id);
      if (id !== resource.id || name !== resource.name || labels[LANDO_DATA_ROOT_LABEL] !== resource.dataRoot)
        return "changed";
      return { stopGrace: stopGraceFromInspectBody(response.body) };
    });

  const remove = (
    resource: EngineDataRootResource,
    stillOrphaned: Effect.Effect<boolean>,
  ): Effect.Effect<DataRootResourceRemoval, ProviderUnavailableError | ProviderInternalError> =>
    Effect.gen(function* () {
      if (api.request === undefined) return yield* Effect.fail(unavailable(ctx, REMOVE_OPERATION));
      if (resource.kind === "volume" && (yield* isReservedVolume(reservation, resource.id))) return "changed";
      const inspected = yield* inspect(resource);
      if (typeof inspected === "string") return inspected;
      if (!(yield* stillOrphaned)) return "changed";
      switch (resource.kind) {
        case "container": {
          const outcome = yield* withinStopDeadline(
            send({ method: "POST", path: `/containers/${encodeURIComponent(resource.id)}/stop` }),
            inspected.stopGrace,
          );
          if (outcome._tag === "TimedOut")
            return yield* new ProviderUnavailableError({
              providerId: ctx.providerId,
              operation: REMOVE_OPERATION,
              message: `${outcome.message} It was not removed.`,
              remediation: ctx.remediation,
              details: { containerId: resource.id, stopDeadlineSeconds: outcome.seconds },
            });
          const stopped = outcome.value;
          if (stopped.status === 404) return "absent";
          if (!isSuccessStatus(stopped.status) && stopped.status !== 304)
            return yield* Effect.fail(
              apiResponseFailure(ctx, REMOVE_OPERATION, stopped, `Stop returned HTTP ${stopped.status}.`),
            );
          const removed = yield* removeRuntimeContainer({ request: api.request }, resource.id, {
            ...ctx,
            operation: REMOVE_OPERATION,
          });
          return removed ? "removed" : "absent";
        }
        case "network":
        case "volume": {
          const response = yield* send({
            method: "DELETE",
            path: `/${resource.kind}s/${encodeURIComponent(resource.id)}`,
          });
          if (response.status === 404) return "absent";
          if (!isSuccessStatus(response.status))
            return yield* Effect.fail(
              apiResponseFailure(ctx, REMOVE_OPERATION, response, `Remove returned HTTP ${response.status}.`),
            );
          return "removed";
        }
        default: {
          const exhaustive: never = resource;
          return exhaustive;
        }
      }
    });

  return { list, remove };
};
