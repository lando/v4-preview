import { classifyLoweredEnvRedaction } from "@lando/redaction/plan-values";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { planAppIdentity } from "@lando/sdk/schema";
import { HOST_PROXY_CREDENTIAL_ENV_NAMES } from "@lando/sdk/secrets";
import type { AppEnvironmentValue, ProviderError, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Redacted, Schema } from "effect";
import type { EngineHttpApi, EngineHttpRequest, ProviderErrorContext } from "./engine-api.ts";
import { missingApi } from "./engine-errors.ts";
import { APP_LABEL, APP_ROOT_LABEL, REDACTED_ENV_LABEL, SERVICE_LABEL } from "./labels.ts";

export const LabeledContainers = Schema.Array(
  Schema.Struct({
    Id: Schema.String,
    Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  }),
);
const Container = Schema.Struct({
  Config: Schema.Struct({
    Env: Schema.NullOr(Schema.Array(Schema.String)),
    Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  }),
});
const RedactedEnvNames = Schema.fromJsonString(Schema.Array(Schema.String));

interface EngineRead {
  readonly operation: string;
  readonly subject: string;
}
const ENVIRONMENT_READ: EngineRead = { operation: "readAppEnvironment", subject: "app environment" };

export const malformedRead = (ctx: ProviderErrorContext, { operation, subject }: EngineRead) =>
  new ProviderInternalError({
    providerId: ctx.providerId,
    operation,
    message: `Container engine returned invalid ${subject} metadata.`,
    remediation: ctx.remediation,
  });
const malformedEnvironment = (ctx: ProviderErrorContext) => malformedRead(ctx, ENVIRONMENT_READ);

/** Parsed body of one engine read, or `undefined` when the engine has no such object. */
export const engineReader =
  (
    request: NonNullable<EngineHttpApi["request"]>,
    ctx: ProviderErrorContext,
    { operation, subject }: EngineRead = ENVIRONMENT_READ,
  ) =>
  (path: EngineHttpRequest["path"]) =>
    request({ method: "GET", path }).pipe(
      mapFailures(
        () =>
          new ProviderUnavailableError({
            providerId: ctx.providerId,
            operation,
            message: `Could not read ${subject} from the container engine.`,
            remediation: ctx.remediation,
          }),
      ),
      Effect.flatMap((response): Effect.Effect<unknown, ProviderError> => {
        if (response.status === 404) return Effect.succeed(undefined);
        if (response.status < 200 || response.status >= 300)
          return Effect.fail(
            new ProviderUnavailableError({
              providerId: ctx.providerId,
              operation,
              message: `Container engine ${subject} read failed with HTTP ${response.status}.`,
              remediation: ctx.remediation,
            }),
          );
        return Effect.try({
          try: (): unknown => JSON.parse(response.body),
          catch: () => malformedRead(ctx, { operation, subject }),
        });
      }),
    );

const environmentEntries = (env: ReadonlyArray<string>): ReadonlyArray<readonly [string, string]> =>
  env.flatMap((entry) => {
    const split = entry.indexOf("=");
    return split > 0 && entry.length > split + 1 ? [[entry.slice(0, split), entry.slice(split + 1)]] : [];
  });

/**
 * The secret values one container was created with, judged from the container alone: the variables
 * its label names, the host-proxy credentials, and what the environment itself gives away, less the
 * literals a plan already classifies. A container that no longer exists has none.
 */
export const readContainerSecrets = Effect.fnUntraced(function* (
  api: EngineHttpApi | undefined,
  ctx: ProviderErrorContext,
  container: string,
  knownLiterals?: ReadonlySet<string>,
): Effect.fn.Return<ReadonlyArray<string>, ProviderError> {
  if (api?.request === undefined) return yield* Effect.fail(missingApi(ctx, "readAppEnvironment"));
  const malformed = () => malformedEnvironment(ctx);
  const inspected = yield* engineReader(
    api.request,
    ctx,
  )(`/containers/${encodeURIComponent(container)}/json`);
  if (inspected === undefined) return [];
  const { Config } = yield* Schema.decodeUnknownEffect(Container)(inspected).pipe(mapFailures(malformed));
  const named = yield* Schema.decodeUnknownEffect(RedactedEnvNames)(
    Config.Labels?.[REDACTED_ENV_LABEL] ?? "[]",
  ).pipe(mapFailures(malformed));
  const names = new Set([...named, ...HOST_PROXY_CREDENTIAL_ENV_NAMES]);
  const entries = environmentEntries(Config.Env ?? []);
  const values = new Set(entries.flatMap(([name, value]) => (names.has(name) ? [value] : [])));
  const literals = classifyLoweredEnvRedaction(Object.fromEntries(entries), {
    ...(knownLiterals === undefined ? {} : { publicValues: knownLiterals }),
  });
  for (const value of literals.substring) values.add(value);
  return [...values];
});

// Container environments are immutable; a fresh list evicts removed identities for this provider/app.
const environments = new Map<
  string,
  { readonly app: string; readonly provider: string; readonly env: ReadonlyArray<string> }
>();

export const readAppEnvironment = Effect.fn("RuntimeProvider.readAppEnvironment")(function* (
  target: Parameters<RuntimeProviderShape["readAppEnvironment"]>[0],
  names: Readonly<Record<string, ReadonlyArray<string>>>,
  options: { readonly api: EngineHttpApi | undefined; readonly ctx: ProviderErrorContext },
): Effect.fn.Return<ReadonlyArray<AppEnvironmentValue>, ProviderError> {
  const { ctx } = options;
  if (target.containerId !== undefined)
    return (yield* readContainerSecrets(options.api, ctx, target.containerId, target.knownLiterals)).map(
      (value) => ({ value: Redacted.make(value) }),
    );
  const request = options.api?.request;
  if (request === undefined) return yield* Effect.fail(missingApi(ctx, "readAppEnvironment"));
  const get = engineReader(request, ctx);
  const malformed = () => malformedEnvironment(ctx);
  const evict = (keep: ReadonlySet<string>) => {
    for (const [id, entry] of environments) {
      if (entry.app === target.app && entry.provider === ctx.providerId && !keep.has(id))
        environments.delete(id);
    }
  };
  // A read that requests nothing needs no engine read; dropping every cached entry for the app
  // keeps the skip from retaining a removed container's environment.
  if (Object.values(names).every((keys) => keys.length === 0)) {
    evict(new Set());
    return [];
  }
  const query = new URLSearchParams({
    all: "true",
    filters: JSON.stringify({ label: [`${APP_LABEL}=${target.app}`] }),
  });
  const body = yield* get(`/containers/json?${query}`);
  const containers = yield* Schema.decodeUnknownEffect(LabeledContainers)(body).pipe(mapFailures(malformed));
  const current = new Set(
    containers
      .filter((container) => container.Labels?.[APP_LABEL] === target.app)
      .map((container) => container.Id),
  );
  evict(current);
  const values: AppEnvironmentValue[] = [];
  for (const container of containers) {
    const labels = container.Labels;
    if (labels?.[APP_LABEL] !== target.app) continue;
    if (target.plan !== undefined && labels[APP_ROOT_LABEL] !== planAppIdentity(target.plan).appRoot)
      continue;
    const service = labels[SERVICE_LABEL];
    const requested = service === undefined || !Object.hasOwn(names, service) ? undefined : names[service];
    if (service === undefined || requested === undefined || requested.length === 0) continue;
    let cached = environments.get(container.Id);
    if (cached === undefined) {
      const inspected = yield* get(`/containers/${encodeURIComponent(container.Id)}/json`);
      if (inspected === undefined) continue;
      const config = yield* Schema.decodeUnknownEffect(Container)(inspected).pipe(mapFailures(malformed));
      cached = { app: target.app, provider: ctx.providerId, env: config.Config.Env ?? [] };
      environments.set(container.Id, cached);
    }
    const keys = new Set(requested);
    for (const [name, value] of environmentEntries(cached.env))
      if (keys.has(name)) values.push({ value: Redacted.make(value), variable: { service, name } });
  }
  return values;
});
