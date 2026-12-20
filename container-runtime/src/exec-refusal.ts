import type { ServiceRunObservation } from "@lando/sdk/schema";
import { Effect, Option, Schema } from "effect";
import { type EngineHttpApi, isSuccessStatus } from "./engine-api.ts";
import { runObservationFromInspectState } from "./run-observation.ts";

/** The container-inspect `State` fields that decide whether a container can run a command. */
export const InspectState = Schema.Struct({
  Status: Schema.optionalKey(Schema.String),
  Running: Schema.optionalKey(Schema.Boolean),
  Paused: Schema.optionalKey(Schema.Boolean),
  Restarting: Schema.optionalKey(Schema.Boolean),
  StartedAt: Schema.optionalKey(Schema.String),
});

/** The container-inspect `Mounts` fields that prove a creation-time bind. Engines omit `Source` and `RW` on tmpfs and some volume entries. */
export const InspectMounts = Schema.Array(
  Schema.Struct({
    Type: Schema.optionalKey(Schema.String),
    Source: Schema.optionalKey(Schema.String),
    Destination: Schema.String,
    RW: Schema.optionalKey(Schema.Boolean),
  }),
);

const decodeInspectedContainer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      Id: Schema.optionalKey(Schema.String),
      State: Schema.optionalKey(InspectState),
      Mounts: Schema.optionalKey(InspectMounts),
    }),
  ),
);

/** States in which the container runs nothing until `lando start` starts it. */
export type NotRunningState = Extract<ServiceRunObservation["status"], "created" | "exited" | "dead">;

export const notRunningState = (status: ServiceRunObservation["status"]): NotRunningState | undefined => {
  switch (status) {
    case "created":
    case "exited":
    case "dead":
      return status;
    case "absent":
    case "running":
    case "paused":
    case "restarting":
    case "removing":
    case "unknown":
      return undefined;
    default:
      return status satisfies never;
  }
};

/**
 * Whether a container can take an exec, judged from one inspection. `not-running` means starting
 * the app is the remedy; `inconclusive` covers a running, paused, or restarting container and any
 * inspection that failed or could not be decoded, and keeps the inspected id and mounts when there
 * were some.
 */
export type ExecTargetObservation =
  | { readonly _tag: "not-running"; readonly containerState: "absent" | NotRunningState }
  | {
      readonly _tag: "inconclusive";
      readonly containerId?: string;
      readonly mounts?: typeof InspectMounts.Type;
    };

const INCONCLUSIVE: ExecTargetObservation = { _tag: "inconclusive" };

const observationFromInspect = (response: {
  readonly status: number;
  readonly body: string;
}): ExecTargetObservation => {
  if (response.status === 404) return { _tag: "not-running", containerState: "absent" };
  if (!isSuccessStatus(response.status)) return INCONCLUSIVE;
  const decoded = decodeInspectedContainer(response.body);
  if (Option.isNone(decoded)) return INCONCLUSIVE;
  const state = notRunningState(runObservationFromInspectState(decoded.value.State).status);
  if (state !== undefined) return { _tag: "not-running", containerState: state };
  const { Id: id, Mounts: mounts } = decoded.value;
  return id === undefined || id.length === 0
    ? INCONCLUSIVE
    : { _tag: "inconclusive", containerId: id, ...(mounts === undefined ? {} : { mounts }) };
};

/**
 * One `GET /containers/<ref>/json`. Never fails: engines disagree on the status that refuses exec
 * create on a stopped container (Docker 409, Podman 500), so callers classify by this observed
 * state instead of by the refusal's status code or body.
 */
export const observeExecTarget = (
  api: EngineHttpApi,
  container: string,
): Effect.Effect<ExecTargetObservation> =>
  api.request === undefined
    ? Effect.succeed(INCONCLUSIVE)
    : api.request({ method: "GET", path: `/containers/${encodeURIComponent(container)}/json` }).pipe(
        Effect.map(observationFromInspect),
        Effect.catch(() => Effect.succeed(INCONCLUSIVE)),
      );
