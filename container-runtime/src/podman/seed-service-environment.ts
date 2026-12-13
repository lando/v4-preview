import { basename, dirname } from "node:path/posix";
import { mapFailures } from "@lando/sdk/command-result";
import type { ServiceStartError } from "@lando/sdk/errors";
import { type ServicePlan, mountTargetCovers } from "@lando/sdk/schema";
import { Clock, Effect, Option, Schema } from "effect";
import type { EngineHttpApi } from "../engine-api.ts";
import { isSuccessStatus } from "../engine-api.ts";
import {
  SERVICE_ENVIRONMENT_SNAPSHOT_TARGET,
  encodeServiceEnvironmentSnapshot,
} from "../service-environment-snapshot.ts";
import { TAR_BLOCK_SIZE, encodeUstarHeader, padToBlock } from "../tar.ts";

const InspectedState = Schema.Struct({
  Running: Schema.optionalKey(Schema.Boolean),
  Status: Schema.optionalKey(Schema.String),
  StartedAt: Schema.optionalKey(Schema.String),
});

const decodeInspect = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      State: InspectedState,
      Config: Schema.Struct({ Env: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))) }),
      HostConfig: Schema.optionalKey(Schema.Struct({ ReadonlyRootfs: Schema.optionalKey(Schema.Boolean) })),
      Mounts: Schema.optionalKey(
        Schema.NullOr(Schema.Array(Schema.Struct({ Destination: Schema.optionalKey(Schema.String) }))),
      ),
    }),
  ),
);

const zeroStart = /^0001-01-01T00:00:00(?:\.0+)?Z$/u;

export const isUnstartedServiceContainer = (inspect: unknown): boolean => {
  const state = Schema.decodeUnknownOption(Schema.Struct({ State: InspectedState }))(inspect);
  return (
    Option.isSome(state) &&
    state.value.State.Running !== true &&
    state.value.State.Status !== "running" &&
    zeroStart.test(state.value.State.StartedAt ?? "")
  );
};

const targetDir = dirname(SERVICE_ENVIRONMENT_SNAPSHOT_TARGET);

type SeedOptions = {
  readonly service: ServicePlan;
  readonly identity: string;
  readonly request: NonNullable<EngineHttpApi["request"]>;
  readonly failure: (message: string) => ServiceStartError;
};

// Both the inspection and the upload may contain secrets. Never attach a
// response body, a schema error or a transport cause to these failures.
export const seedServiceEnvironment = Effect.fnUntraced(function* (options: SeedOptions) {
  const { service, identity, request, failure } = options;
  const ref = encodeURIComponent(identity);
  const inspected = yield* request({ method: "GET", path: `/containers/${ref}/json` }).pipe(
    mapFailures(() => failure("The container environment could not be inspected.")),
  );
  if (!isSuccessStatus(inspected.status))
    return yield* failure(`The container environment could not be inspected (HTTP ${inspected.status}).`);
  const parsed = decodeInspect(inspected.body);
  if (Option.isNone(parsed)) return yield* failure("The container environment inspection was invalid.");
  const { State: state, Config: config, HostConfig: host, Mounts: mounts } = parsed.value;
  const environment = config.Env;
  if (
    host?.ReadonlyRootfs === true ||
    state.Running === true ||
    state.Status === "running" ||
    (state.StartedAt !== undefined && !zeroStart.test(state.StartedAt)) ||
    // Image-declared volumes are not in the service plan.
    mounts?.some(
      ({ Destination: target }) =>
        target !== undefined && mountTargetCovers(target, SERVICE_ENVIRONMENT_SNAPSHOT_TARGET),
    ) === true ||
    environment === undefined ||
    environment === null
  )
    return;

  const mtime = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const archive = yield* Effect.try({
    try: () => {
      const bytes = new TextEncoder().encode(encodeServiceEnvironmentSnapshot(environment));
      const tar = new Uint8Array(TAR_BLOCK_SIZE * 3 + bytes.length + padToBlock(bytes.length));
      tar.set(
        encodeUstarHeader({
          name: basename(SERVICE_ENVIRONMENT_SNAPSHOT_TARGET),
          typeflag: "0",
          mode: 0o400,
          mtime,
          uid: service.projectUser?.uid ?? 0,
          gid: service.projectUser?.gid ?? 0,
          size: bytes.length,
        }),
      );
      tar.set(bytes, TAR_BLOCK_SIZE);
      return tar;
    },
    catch: () => failure("The service environment could not be packaged."),
  });
  const response = yield* request({
    method: "PUT",
    path: `/containers/${ref}/archive?path=${encodeURIComponent(targetDir)}`,
    headers: { "Content-Type": "application/x-tar" },
    stdin: (async function* () {
      yield archive;
    })(),
  }).pipe(mapFailures(() => failure("The service environment could not be installed.")));
  // Images with no /etc cannot use the profile hook.
  if (!isSuccessStatus(response.status) && response.status !== 404)
    return yield* failure(`The service environment could not be installed (HTTP ${response.status}).`);
});
