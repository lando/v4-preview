import {
  ProviderInternalError,
  ProviderUnavailableError,
  ServiceExecError,
  ServiceNotFoundError,
} from "@lando/sdk/errors";
import type { AppPlanBase } from "@lando/sdk/schema";
import type { ServiceSelector } from "@lando/sdk/services";
import { Effect } from "effect";

import { startupLogsCommand, startupRetryCommand } from "./data-version-diagnostic.ts";
import type { EngineHttpRequest, EngineHttpResponse, ProviderErrorContext } from "./engine-api.ts";
import type { NotRunningContainer } from "./exec-refusal.ts";
import { redactDetails, redactResponseDetails, redactString, redactorFor, withApiReason } from "./redact.ts";
import { ContainerTransportError, isPermissionDenied } from "./transport-error.ts";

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

/**
 * A stopped, created, or absent service container cannot run a command until the app starts. One
 * whose command failed would stop again, so its logs come before the retry.
 */
export const serviceNotRunning = (
  ctx: ProviderErrorContext,
  { plan, service }: { readonly plan: AppPlanBase; readonly service: ServiceSelector["service"] },
  { failed, ...observed }: NotRunningContainer,
) => {
  const start = startupRetryCommand(plan);
  const logs = `Run \`${startupLogsCommand(plan, service)}\` to see why its command exited`;
  const newScratch = `A stopped scratch app can't be started again. Create a new one with \`lando scratch:start --fork\` or \`lando scratch:start --from <recipe>\`, and remove this one with \`lando scratch:destroy ${plan.id}\`.`;
  return new ServiceExecError({
    providerId: ctx.providerId,
    operation: "exec",
    service,
    message: `Service ${service} is not running${failed ? `: its command exited with code ${observed.exitCode}` : ""}.`,
    details: observed,
    remediation:
      start === undefined
        ? `${failed ? `${logs}. ` : ""}${newScratch}`
        : failed
          ? `${logs}, then run \`${start}\` and retry.`
          : `Run \`${start}\`, then retry.`,
  });
};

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

const connectRemediation = (ctx: ProviderErrorContext, cause: ContainerTransportError): string =>
  (isPermissionDenied(cause.cause) ? ctx.socketAccessRemediation : undefined) ??
  ctx.unreachableRemediation ??
  ctx.remediation;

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
    remediation: cause.kind === "connect" ? connectRemediation(ctx, cause) : ctx.remediation,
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
