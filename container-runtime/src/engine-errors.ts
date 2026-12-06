import {
  ProviderInternalError,
  ProviderUnavailableError,
  ServiceExecError,
  ServiceNotFoundError,
} from "@lando/sdk/errors";
import type { ServiceSelector } from "@lando/sdk/services";
import { Effect } from "effect";

import type { EngineHttpRequest, EngineHttpResponse, ProviderErrorContext } from "./engine-api.ts";
import type { NotRunningState } from "./exec-refusal.ts";
import { redactDetails, redactResponseDetails, redactString, redactorFor, withApiReason } from "./redact.ts";
import { ContainerTransportError } from "./transport.ts";

export const missingApi = (
  ctx: ProviderErrorContext,
  operation: string,
  message = `provider-${ctx.providerId} ${operation} requires an engine API client.`,
): ProviderUnavailableError =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation,
    message,
    remediation: ctx.remediation,
  });

export const missingService = (ctx: ProviderErrorContext, target: ServiceSelector, operation: string) =>
  new ServiceNotFoundError({
    providerId: ctx.providerId,
    operation,
    service: target.service,
    message: `Service ${target.service} is not present in the app plan.`,
    remediation: `Add service ${target.service} to the Landofile or correct the service name, then re-run the command.`,
  });

/** A stopped, created, or absent service container cannot run a command until the app starts. */
export const serviceNotRunning = (
  ctx: ProviderErrorContext,
  service: ServiceSelector["service"],
  containerState: "absent" | NotRunningState,
) =>
  new ServiceExecError({
    providerId: ctx.providerId,
    operation: "exec",
    service,
    message: `Service ${service} is not running.`,
    details: { containerState },
    remediation: "Run `lando start`, then retry.",
  });

export const missingRequest = (ctx: ProviderErrorContext, operation: string, message: string) =>
  new ProviderInternalError({ providerId: ctx.providerId, operation, message, remediation: ctx.remediation });

export const apiResponseFailure = (
  ctx: ProviderErrorContext,
  operation: string,
  response: EngineHttpResponse,
  message: string,
) =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation,
    message: redactString(
      withApiReason(message, { body: response.body }, redactorFor(ctx)),
      redactorFor(ctx),
    ),
    details: redactResponseDetails(response, redactorFor(ctx)),
    remediation: ctx.remediation,
  });

export const transportFailure = (
  ctx: ProviderErrorContext,
  operation: string,
  cause: ContainerTransportError,
): ProviderUnavailableError | ProviderInternalError => {
  const input = {
    providerId: ctx.providerId,
    operation,
    message: redactString(withApiReason(cause.message, cause.details, redactorFor(ctx)), redactorFor(ctx)),
    ...(cause.details === undefined ? {} : { details: redactDetails(cause.details, redactorFor(ctx)) }),
    remediation: cause.kind === "connect" ? (ctx.unreachableRemediation ?? ctx.remediation) : ctx.remediation,
    cause,
  };
  return cause.kind === "parse" ? new ProviderInternalError(input) : new ProviderUnavailableError(input);
};

export const engineApiFailure = (
  ctx: ProviderErrorContext,
  operation: string,
  request: EngineHttpRequest,
  cause: unknown,
): ProviderUnavailableError | ProviderInternalError => {
  if (cause instanceof ProviderUnavailableError || cause instanceof ProviderInternalError) return cause;
  if (cause instanceof ContainerTransportError) return transportFailure(ctx, operation, cause);
  return new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation,
    message: "Failed to call the container engine API.",
    details: redactDetails({ method: request.method, path: request.path }, redactorFor(ctx)),
    remediation: ctx.remediation,
    cause,
  });
};

export const parseEngineJson = (
  response: EngineHttpResponse,
  ctx: ProviderErrorContext,
  operation: string,
  options?: { readonly message?: string; readonly details?: unknown; readonly remediation?: string },
): Effect.Effect<unknown, ProviderInternalError> =>
  Effect.try({
    try: (): unknown => (response.body.length === 0 ? {} : JSON.parse(response.body)),
    catch: (cause) =>
      new ProviderInternalError({
        providerId: ctx.providerId,
        operation,
        message: options?.message ?? `provider-${ctx.providerId} API returned invalid JSON.`,
        ...(options?.details === undefined
          ? {}
          : { details: redactDetails(options.details, redactorFor(ctx)) }),
        remediation: options?.remediation ?? ctx.remediation,
        cause,
      }),
  });
