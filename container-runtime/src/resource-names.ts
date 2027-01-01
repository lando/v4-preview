import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { DoctorResourceNameQuery } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { isReservedVolume } from "./app-volume-reservation.ts";
import {
  type EngineHttpApi,
  type EngineHttpRequest,
  type ProviderErrorContext,
  isSuccessStatus,
} from "./engine-api.ts";
import { encodeEngineFilters } from "./engine-json.ts";

const Labels = Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String)));
const Volumes = Schema.Struct({
  Volumes: Schema.NullOr(Schema.Array(Schema.Struct({ Name: Schema.String, Labels }))),
});
const Containers = Schema.Array(Schema.Struct({ Names: Schema.Array(Schema.String), Labels }));

export const inspectEngineResourceNames = Effect.fn("RuntimeProvider.inspectResourceNames")(function* (
  api: EngineHttpApi,
  query: DoctorResourceNameQuery,
  ctx: ProviderErrorContext,
  podman = false,
) {
  const errorFields = { ...ctx, operation: "inspectResourceNames" };
  const checked = yield* Schema.decodeUnknownEffect(DoctorResourceNameQuery)(query).pipe(
    mapFailures(() => new ProviderInternalError({ ...errorFields, message: "Invalid resource name query." })),
  );
  if (api.request === undefined) {
    return yield* Effect.fail(
      new ProviderUnavailableError({ ...errorFields, message: "Engine request transport is unavailable." }),
    );
  }
  const filters = encodeEngineFilters({
    ...(checked.namePrefix === undefined ? {} : { name: [checked.namePrefix] }),
    ...(checked.label === undefined ? {} : { label: [`${checked.label.key}=${checked.label.value}`] }),
  });
  const paths = {
    volume: `/volumes?filters=${filters}`,
    container: `/containers/json?all=true&filters=${filters}`,
  } as const;
  const request: EngineHttpRequest = { method: "GET", path: paths[checked.kind] };
  const response = yield* api.request(request);
  if (!isSuccessStatus(response.status)) {
    return yield* Effect.fail(
      new ProviderUnavailableError({
        ...errorFields,
        message: `Engine resource inspection returned HTTP ${response.status}.`,
      }),
    );
  }
  const malformed = () =>
    new ProviderInternalError({
      ...errorFields,
      message: "Engine resource inspection returned malformed JSON data.",
    });
  const resources = yield* (
    checked.kind === "volume"
      ? Schema.decodeUnknownEffect(Schema.fromJsonString(Volumes))(response.body).pipe(
          Effect.map((body) =>
            (body.Volumes ?? []).map((volume) => ({ names: [volume.Name], labels: volume.Labels ?? {} })),
          ),
        )
      : Schema.decodeUnknownEffect(Schema.fromJsonString(Containers))(response.body).pipe(
          Effect.map((body) =>
            body.map((container) => ({
              names: container.Names.map((name) => name.replace(/^\//u, "")),
              labels: container.Labels ?? {},
            })),
          ),
        )
  ).pipe(mapFailures(malformed));
  const names = resources
    .filter(
      ({ labels }) =>
        !Object.keys(labels).some((key) => key.startsWith("dev.lando.")) &&
        (checked.label === undefined || labels[checked.label.key] === checked.label.value),
    )
    .flatMap((resource) => resource.names)
    .filter((name) => checked.namePrefix === undefined || name.startsWith(checked.namePrefix));
  const visible =
    checked.kind === "volume"
      ? yield* Effect.filter(names, (name) =>
          isReservedVolume({ api, providerId: ctx.providerId, podman }, name).pipe(
            Effect.map((reserved) => !reserved),
          ),
        )
      : names;
  return [...new Set(visible)].sort().slice(0, checked.limit);
});
