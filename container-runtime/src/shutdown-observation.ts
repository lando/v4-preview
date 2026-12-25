import { taggedErrorJson } from "@lando/sdk/command-result";
import { type ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { ServiceShutdownObservation } from "@lando/sdk/schema";
import { Effect, Option, Schema } from "effect";
import type { EngineHttpApi, ProviderErrorContext } from "./engine-api.ts";
import { missingApi } from "./engine-errors.ts";
import { type StopGrace, stopGraceFromInspect } from "./podman/inspect-stop.ts";
import { redactorFor } from "./redact.ts";

export type ShutdownIdentity = Pick<
  ServiceShutdownObservation,
  "appId" | "providerId" | "service" | "containerId"
>;

const State = Schema.Struct({
  Status: Schema.optionalKey(Schema.Unknown),
  Running: Schema.optionalKey(Schema.Unknown),
  ExitCode: Schema.optionalKey(Schema.Unknown),
  OOMKilled: Schema.optionalKey(Schema.Unknown),
});
const Inspect = Schema.fromJsonString(
  Schema.Struct({
    State: Schema.optionalKey(Schema.Unknown),
    Config: Schema.optionalKey(Schema.Unknown),
  }),
);

interface ShutdownInspection {
  readonly observation: ServiceShutdownObservation;
  /** The grace this inspection reported; `unread` when it failed. */
  readonly stopGrace: StopGrace;
}

export const absentShutdown = (identity: ShutdownIdentity): ServiceShutdownObservation => ({
  ...identity,
  status: "unknown",
  reason: "container-absent",
});

/**
 * Reads what one container's stop did, within five seconds. A read before the stop passes
 * `patient`: its grace decides how long the stop may take, so only a silent engine cuts it short.
 */
export const observeShutdown = Effect.fn("ShutdownObservation.inspect")(function* (
  identity: ShutdownIdentity & { readonly containerId: string },
  options: { readonly api: EngineHttpApi; readonly ctx: ProviderErrorContext; readonly patient?: boolean },
): Effect.fn.Return<ShutdownInspection> {
  const inspect = Effect.gen(function* (): Effect.fn.Return<
    ShutdownInspection,
    ProviderUnavailableError | ProviderInternalError
  > {
    const request = options.api.request;
    if (request === undefined) return yield* Effect.fail(missingApi(options.ctx, "shutdown.inspect"));
    const response = yield* request({
      method: "GET",
      path: `/containers/${encodeURIComponent(identity.containerId)}/json`,
    });
    if (response.status === 404)
      return { observation: absentShutdown(identity), stopGrace: { kind: "unread" } };
    if (response.status !== 200)
      return yield* Effect.fail(
        new ProviderUnavailableError({
          providerId: options.ctx.providerId,
          operation: "shutdown.inspect",
          message: `Container shutdown inspection failed with HTTP ${response.status}.`,
          remediation: options.ctx.remediation,
        }),
      );
    const decoded = Schema.decodeUnknownOption(Inspect)(response.body);
    const state = Option.getOrUndefined(
      Option.flatMap(decoded, ({ State: bodyState }) => Schema.decodeUnknownOption(State)(bodyState)),
    );
    const stopGrace = stopGraceFromInspect(Option.getOrUndefined(decoded));
    const base = {
      ...identity,
      ...(typeof state?.OOMKilled === "boolean" ? { oomKilled: state.OOMKilled } : {}),
    };
    if (state === undefined || (state.Running !== true && typeof state.Status !== "string"))
      return { stopGrace, observation: { ...base, status: "unknown", reason: "state-unavailable" } };
    // Created containers commonly report ExitCode=0 without ever having run.
    if (
      state.Running === true ||
      (state.Status !== "exited" && state.Status !== "stopped" && state.Status !== "dead")
    ) {
      return { stopGrace, observation: { ...base, status: "unknown", reason: "not-exited" } };
    }
    return {
      stopGrace,
      observation: {
        ...base,
        status: "exited",
        ...(typeof state.ExitCode === "number" && Number.isInteger(state.ExitCode)
          ? { exitCode: state.ExitCode }
          : {}),
      },
    };
  });
  const bounded = inspect.pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: options.ctx.providerId,
            operation: "shutdown.inspect",
            message: "Container shutdown inspection timed out.",
            remediation: options.ctx.remediation,
          }),
        ),
    }),
  );
  return yield* (options.patient === true ? inspect : bounded).pipe(
    Effect.catch((error) => {
      const diagnostic = taggedErrorJson(error);
      const redactor = redactorFor(options.ctx);
      // Only canonical identity/message/remediation cross this boundary, never transport details.
      return Effect.succeed({
        stopGrace: { kind: "unread" },
        observation: {
          ...identity,
          status: "unknown",
          reason: "inspect-failed",
          diagnostic: {
            _tag: diagnostic._tag,
            message: redactor.redactString(diagnostic.message),
            remediation: redactor.redactString(diagnostic.remediation),
          },
        },
      } satisfies ShutdownInspection);
    }),
  );
});
