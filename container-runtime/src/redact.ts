import { redactProviderDetails } from "@lando/redaction/provider-details";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import type { Redactor } from "@lando/sdk/secrets";
import { Context, Effect, Option, type Schema } from "effect";
import type { ProviderErrorContext } from "./engine-api.ts";

/** Prefer the retained redactor; otherwise use ctx.env, never process.env. */
export const redactorFor = (ctx: ProviderErrorContext): Redactor =>
  ctx.redactor ?? createStandaloneRedactor("secrets", { sourceEnv: ctx.env });

/** Host-boundary standalone secrets redactor from an explicit env snapshot. Never reads process.env. */
export const standaloneSecretsRedactor = (
  sourceEnv: Readonly<Record<string, string | undefined>>,
  options?: {
    readonly authoritativeTokens?: Iterable<string>;
    readonly redactionTokens?: Iterable<string>;
    readonly wholeTokenValues?: Iterable<string>;
  },
): Redactor =>
  createStandaloneRedactor("secrets", {
    sourceEnv,
    ...(options?.authoritativeTokens === undefined
      ? {}
      : { authoritativeTokens: options.authoritativeTokens }),
    ...(options?.redactionTokens === undefined ? {} : { redactionTokens: options.redactionTokens }),
    ...(options?.wholeTokenValues === undefined ? {} : { wholeTokenValues: options.wholeTokenValues }),
  });

export const runtimeDiagnosticContext = Effect.fnUntraced(function* (ctx: ProviderErrorContext) {
  const service = yield* Effect.serviceOption(RedactionService);
  const options = { sourceEnv: ctx.env };
  const redactor = Option.isSome(service)
    ? yield* service.value.forProfile("secrets", options)
    : redactorFor(ctx);
  const forTokens: NonNullable<ProviderErrorContext["redactorFor"]> = (tokens) =>
    Option.isSome(service)
      ? service.value.forProfile("secrets", { ...options, ...tokens })
      : Effect.sync(() => createStandaloneRedactor("secrets", { ...options, ...tokens }));
  return { ...ctx, redactor, redactorFor: forTokens };
});

/** A container's own values: masked wherever they appear, or only as whole words. */
export interface ContainerLogTokens {
  readonly authoritativeTokens: ReadonlyArray<string>;
  readonly wholeTokenValues: ReadonlyArray<string>;
}

/**
 * Engine-supplied start-failure log redactor: one matcher over the operation's values and the given
 * container's own. Two redactors in sequence would let the first rewrite part of a longer value only
 * the second knows, and the rest would be printed. No default empty env: callers must provide via
 * Effect.provideService, or captureServiceLogTail builds one from the provider context.
 */
export class StartFailureLogRedactor extends Context.Service<
  StartFailureLogRedactor,
  (own: ContainerLogTokens) => Effect.Effect<Redactor>
>()("@lando/container-runtime/StartFailureLogRedactor") {}

export const redactString = (value: string, redactor: Redactor): string => redactor.redactString(value);

export const redactDetails = redactProviderDetails;

export const httpResponseDetails = (response: {
  readonly status: number;
  readonly body: string;
}): { readonly status: number; readonly body: string } => ({
  status: response.status,
  body: response.body,
});

/** The HTTP status in failure details, as written by `httpResponseDetails` or a failed stream request. */
export const httpStatusOf = (details: unknown): number | undefined => {
  if (typeof details !== "object" || details === null || !("status" in details)) return undefined;
  return typeof details.status === "number" ? details.status : undefined;
};

export const redactResponseDetails = (
  response: {
    readonly status: number;
    readonly body: string;
  },
  redactor: Redactor,
): Schema.Json => redactDetails(httpResponseDetails(response), redactor);

export const apiReasonFromBody = (details: unknown, redactor: Redactor): string | undefined => {
  if (typeof details !== "object" || details === null || !("body" in details)) return undefined;
  const body = details.body;
  if (typeof body !== "string" || body.trim().length === 0) return undefined;
  let reason: string | undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null) {
      const candidate = "message" in parsed ? parsed.message : undefined;
      const fallback = "cause" in parsed ? parsed.cause : undefined;
      if (typeof candidate === "string" && candidate.trim().length > 0) reason = candidate.trim();
      else if (typeof fallback === "string" && fallback.trim().length > 0) reason = fallback.trim();
    }
  } catch {
    return undefined;
  }
  return reason === undefined ? undefined : redactString(reason, redactor);
};

export const withApiReason = (message: string, details: unknown, redactor: Redactor): string => {
  const reason = apiReasonFromBody(details, redactor);
  return reason === undefined ? message : `${message} ${reason}`;
};
