import { maskedByName } from "@lando/redaction/container-values";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  LANDO_DATA_ROOT_LABEL,
  PortablePath,
  ServiceName,
  planAppIdentity,
} from "@lando/sdk/schema";
import type {
  AppSelector,
  ContainerSecrets,
  ContainerSecretsRequest,
  ProviderError,
} from "@lando/sdk/services";
import { Effect, Redacted, Schema } from "effect";
import { CONTAINER_SECRETS_READ, readSecretFile } from "./app-secret-files.ts";
import { serviceContainerName } from "./container-name.ts";
import type { EngineHttpApi, EngineHttpRequest, ProviderErrorContext } from "./engine-api.ts";
import { missingApi } from "./engine-errors.ts";
import { inspectImageConfig } from "./image-config.ts";
import {
  APP_LABEL,
  APP_ROOT_LABEL,
  REDACTED_ENV_LABEL,
  ROLE_LABEL,
  SECRET_FILES_LABEL,
  SERVICE_LABEL,
} from "./labels.ts";

const PARALLEL_READS = 8;

type Labels = Readonly<Record<string, string>>;
const Labels = Schema.NullOr(Schema.Record(Schema.String, Schema.String));
const Listed = Schema.Array(
  Schema.Struct({
    Id: Schema.String,
    Names: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
    Labels: Schema.optionalKey(Labels),
  }),
);
const Inspected = Schema.Struct({
  Config: Schema.Struct({
    Env: Schema.NullOr(Schema.Array(Schema.String)),
    Labels: Schema.optionalKey(Labels),
  }),
  Image: Schema.optionalKey(Schema.String),
  State: Schema.optionalKey(Schema.Struct({ StartedAt: Schema.optionalKey(Schema.String) })),
});
const VariableNames = Schema.fromJsonString(Schema.Array(Schema.String));
const FileTargets = Schema.fromJsonString(Schema.Array(PortablePath));

const malformed = (ctx: ProviderErrorContext) =>
  new ProviderInternalError({
    providerId: ctx.providerId,
    operation: CONTAINER_SECRETS_READ,
    message: "Container engine returned invalid container metadata.",
    remediation: ctx.remediation,
  });

/** Parsed body of one engine read, or `undefined` when the engine has no such object. */
const engineGet = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  path: EngineHttpRequest["path"],
): Effect.fn.Return<unknown, ProviderError> {
  const unavailable = (message: string) =>
    new ProviderUnavailableError({
      providerId: ctx.providerId,
      operation: CONTAINER_SECRETS_READ,
      message,
      remediation: ctx.remediation,
    });
  if (api.request === undefined) return yield* missingApi(ctx, CONTAINER_SECRETS_READ);
  const response = yield* api
    .request({ method: "GET", path })
    .pipe(mapFailures(() => unavailable("Could not read the app's containers from the container engine.")));
  if (response.status === 404) return undefined;
  if (response.status < 200 || response.status >= 300)
    return yield* unavailable(
      `The container engine could not describe the app's containers (HTTP ${response.status}).`,
    );
  return yield* Effect.try({
    try: (): unknown => JSON.parse(response.body),
    catch: () => malformed(ctx),
  });
});

type FileContents = Map<string, Redacted.Redacted<Uint8Array> | undefined>;

interface CreatedContainer extends Pick<ContainerSecrets, "service" | "environment" | "secretVariables"> {
  /** The id of the image it was created from. */
  readonly image: string | undefined;
  readonly targets: ReadonlyArray<PortablePath>;
  readonly startedAt: string;
}

const inspectContainer = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  container: string,
): Effect.fn.Return<CreatedContainer | undefined, ProviderError> {
  const body = yield* engineGet(api, ctx, `/containers/${encodeURIComponent(container)}/json`);
  if (body === undefined) return undefined;
  return yield* Effect.gen(function* () {
    const { Config, Image, State } = yield* Schema.decodeUnknownEffect(Inspected)(body);
    const environment: Record<string, Redacted.Redacted<string>> = {};
    for (const entry of Config.Env ?? []) {
      const split = entry.indexOf("=");
      if (split > 0 && entry.length > split + 1)
        environment[entry.slice(0, split)] = Redacted.make(entry.slice(split + 1));
    }
    return {
      service: Config.Labels?.[SERVICE_LABEL] ?? container,
      environment,
      image: Image,
      secretVariables: yield* Schema.decodeEffect(VariableNames)(Config.Labels?.[REDACTED_ENV_LABEL] ?? "[]"),
      targets: yield* Schema.decodeEffect(FileTargets)(Config.Labels?.[SECRET_FILES_LABEL] ?? "[]"),
      startedAt: State?.StartedAt ?? "",
    };
  }).pipe(mapFailures(() => malformed(ctx)));
});

/** `known` keeps what was read, so the caller decides how long an answer holds. */
const readFiles = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  container: string,
  { service, targets }: CreatedContainer,
  known: FileContents = new Map(),
  required = true,
): Effect.fn.Return<ContainerSecrets["files"], ProviderError> {
  const files = yield* Effect.forEach(
    new Set(targets),
    Effect.fnUntraced(
      function* (target) {
        if (!known.has(target))
          known.set(target, yield* readSecretFile(api, ctx, { container, service }, target));
        const content = known.get(target);
        return content === undefined ? [] : [{ target, content }];
      },
      required ? (read) => read : Effect.orElseSucceed(() => []),
    ),
    { concurrency: PARALLEL_READS },
  );
  return files.flat();
});

interface KnownContainer {
  readonly app: string;
  readonly created: CreatedContainer;
  readonly files: FileContents;
}

/**
 * What one engine told this process. An engine never changes what a container was created with, nor what
 * an image id stands for. An app can change its files, so those are read once per start. Each listing
 * drops the containers that are gone.
 */
interface KnownToEngine {
  readonly containers: Map<string, KnownContainer>;
  readonly images: Map<string, ReadonlySet<string>>;
}
const engines = new WeakMap<EngineHttpApi, KnownToEngine>();
const knownTo = (api: EngineHttpApi): KnownToEngine => {
  const known = engines.get(api) ?? { containers: new Map(), images: new Map() };
  engines.set(api, known);
  return known;
};

type HeldByContainer = Omit<ContainerSecrets, "imageDefaults"> & Pick<CreatedContainer, "image">;

/**
 * Finds the secret-named variables that hold only what the image ships. An image is inspected only when
 * such a name is left that neither the label nor the plan explains. One that is gone or can't be
 * inspected explains nothing, so its values stay masked.
 */
const withImageDefaults = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  containers: ReadonlyArray<HeldByContainer>,
  plan?: AppPlanBase,
): Effect.fn.Return<ReadonlyArray<ContainerSecrets>> {
  const { images } = knownTo(api);
  const { request } = api;
  const unexplained = containers.map((container) => {
    const planned = plan?.services[ServiceName.make(container.service)]?.environment;
    return maskedByName(container).filter((name) => {
      const held = container.environment[name];
      return held !== undefined && planned?.[name] !== Redacted.value(held);
    });
  });
  const wanted = new Set(
    containers.flatMap(({ image }, index) =>
      image !== undefined && !images.has(image) && (unexplained[index]?.length ?? 0) > 0 ? [image] : [],
    ),
  );
  if (request !== undefined)
    yield* Effect.forEach(
      wanted,
      (image) =>
        inspectImageConfig({
          baseRef: image,
          providerId: ctx.providerId,
          operation: CONTAINER_SECRETS_READ,
          request,
        }).pipe(
          Effect.map(({ environment }) => images.set(image, new Set(environment))),
          Effect.ignore,
        ),
      { concurrency: PARALLEL_READS, discard: true },
    );
  return containers.map(({ image, ...container }, index) => {
    const shipped = image === undefined ? undefined : images.get(image);
    return {
      ...container,
      imageDefaults: (unexplained[index] ?? []).filter((name) => {
        const held = container.environment[name];
        return held !== undefined && shipped?.has(`${name}=${Redacted.value(held)}`) === true;
      }),
    };
  });
});

/** What one container holds, by its id or name; `undefined` when it no longer exists. */
export const readOneContainerSecrets = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  container: string,
): Effect.fn.Return<ContainerSecrets | undefined, ProviderError> {
  const created = yield* inspectContainer(api, ctx, container);
  if (created === undefined) return undefined;
  const { targets: _targets, startedAt: _startedAt, ...held } = created;
  const files = yield* readFiles(api, ctx, container, created);
  const [read] = yield* withImageDefaults(api, ctx, [{ ...held, containerId: container, files }]);
  return read;
});

const namesSecrets = (labels: Labels) =>
  labels[REDACTED_ENV_LABEL] !== undefined || labels[SECRET_FILES_LABEL] !== undefined;

const ownsContainer = (
  owners: ReadonlyArray<{ readonly appRoot?: string | undefined; readonly dataRoot?: string | undefined }>,
  labels: Labels,
) =>
  owners.some(
    ({ appRoot, dataRoot }) =>
      labels[APP_ROOT_LABEL] === appRoot &&
      // Older containers don't say which data root made them.
      (dataRoot === undefined || (labels[LANDO_DATA_ROOT_LABEL] ?? dataRoot) === dataRoot),
  );

/** See `RuntimeProvider.readContainerSecrets`. */
export const readContainerSecrets = Effect.fn("RuntimeProvider.readContainerSecrets")(function* (
  { app, plan }: AppSelector,
  { services, containerIds = [], bestEffort = false }: ContainerSecretsRequest,
  options: { readonly api: EngineHttpApi | undefined; readonly ctx: ProviderErrorContext },
): Effect.fn.Return<ReadonlyArray<ContainerSecrets>, ProviderError> {
  const { api, ctx } = options;
  if (api === undefined) return yield* missingApi(ctx, CONTAINER_SECRETS_READ);
  const { containers: known } = knownTo(api);
  const query = new URLSearchParams({
    all: "true",
    filters: JSON.stringify({ label: [`${APP_LABEL}=${app}`] }),
  });
  const listed = (yield* Schema.decodeUnknownEffect(Listed)(
    yield* engineGet(api, ctx, `/containers/json?${query}`),
  ).pipe(mapFailures(() => malformed(ctx)))).flatMap(({ Id, Names, Labels }) =>
    Labels?.[APP_LABEL] === app &&
    (namesSecrets(Labels) || (Labels[SERVICE_LABEL] !== undefined && Labels[ROLE_LABEL] === undefined))
      ? [{ id: Id, names: Names ?? [], labels: Labels }]
      : [],
  );
  const ids = new Set(listed.map(({ id }) => id));
  for (const [id, entry] of known) if (entry.app === app && !ids.has(id)) known.delete(id);

  const shown = new Set(containerIds);
  const owners =
    plan !== undefined
      ? [planAppIdentity(plan)]
      : listed
          .filter(({ id }) => shown.has(id))
          .map(({ labels }) => ({
            appRoot: labels[APP_ROOT_LABEL],
            dataRoot: labels[LANDO_DATA_ROOT_LABEL],
          }));
  const named = new Set(services);
  const addressed = new Set(
    plan === undefined ? [] : services.map((service) => `/${serviceContainerName(plan, service)}`),
  );
  const selected = [
    ...listed.flatMap(({ id, names, labels }) => {
      if (shown.has(id) || names.some((name) => addressed.has(name))) return [{ id, required: true }];
      if (owners.length > 0 && !ownsContainer(owners, labels)) return [];
      if (named.has(labels[SERVICE_LABEL] ?? "")) return [{ id, required: true }];
      return namesSecrets(labels) ? [{ id, required: false }] : [];
    }),
    // One the listing leaves out can still have output to show.
    ...[...shown].filter((id) => !ids.has(id)).map((id) => ({ id, required: true })),
  ];

  const read = Effect.fnUntraced(function* (
    id: string,
    required: boolean,
  ): Effect.fn.Return<ReadonlyArray<HeldByContainer>, ProviderError> {
    let entry = known.get(id);
    if (entry === undefined || entry.created.targets.length > 0) {
      const created = yield* inspectContainer(api, ctx, id);
      if (created === undefined) {
        known.delete(id);
        return [];
      }
      const files = entry?.created.startedAt === created.startedAt ? entry.files : new Map();
      entry = { app, created, files };
      known.set(id, entry);
    }
    const { targets, startedAt: _startedAt, ...held } = entry.created;
    const files =
      targets.length === 0 ? [] : yield* readFiles(api, ctx, id, entry.created, entry.files, required);
    return [{ ...held, containerId: id, files }];
  });
  const found = yield* Effect.forEach(
    selected,
    ({ id, required }) =>
      required && !bestEffort ? read(id, true) : read(id, false).pipe(Effect.orElseSucceed(() => [])),
    { concurrency: PARALLEL_READS },
  );
  return yield* withImageDefaults(api, ctx, found.flat(), plan);
});
