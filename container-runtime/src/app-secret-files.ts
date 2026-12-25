import { secretFileRedaction } from "@lando/redaction/delivered-secrets";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { PortablePath, SECRET_FILE_MAX_BYTES, type SecretFilePlan, planAppIdentity } from "@lando/sdk/schema";
import type {
  ProviderError,
  ResolvedSecretFile,
  RuntimeProviderShape,
  SecretFileContent,
} from "@lando/sdk/services";
import { Effect, Redacted, Schema, Stream } from "effect";
import { LabeledContainers, engineReader, malformedRead } from "./app-environment.ts";
import type { EngineHttpApi, ProviderErrorContext } from "./engine-api.ts";
import { missingApi } from "./engine-errors.ts";
import { APP_LABEL, APP_ROOT_LABEL, SECRET_FILES_LABEL, SERVICE_LABEL } from "./labels.ts";
import { httpStatusOf } from "./redact.ts";
import { type TarFileFault, extractFirstTarFile } from "./tar-file-stream.ts";

const READ = { operation: "readSecretFiles", subject: "secret file" } as const;
const PARALLEL_READS = 8;

const Incarnation = Schema.Struct({
  Config: Schema.Struct({
    Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  }),
  State: Schema.Struct({ StartedAt: Schema.optionalKey(Schema.String) }),
});
const WrittenTargets = Schema.fromJsonString(Schema.Array(PortablePath));

const NOT_FOUND = "not-found";

interface HeldBy {
  /** The container's id or name. */
  readonly container: string;
  readonly service: string;
}

/** An engine has to mount what a stopped container mounts before it can read a file in it. */
const cannotOpen = (ctx: ProviderErrorContext, service: string, consequence: string, fix: string) =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation: READ.operation,
    message: `The container engine can't open ${service}'s container to read its secret files, ${consequence}.`,
    remediation: `${fix} The usual cause is a mounted host file or directory that no longer exists.`,
  });

const cannotMask = (ctx: ProviderErrorContext, service: string) =>
  cannotOpen(
    ctx,
    service,
    "so Lando can't mask them and shows no output",
    "Run `lando start`. If that fails too, restore what the service mounts from your machine.",
  );

const cannotCompare = (ctx: ProviderErrorContext, service: string) =>
  cannotOpen(
    ctx,
    service,
    "so Lando can't tell whether they changed",
    `Restore what the service mounts from your machine and run the command again, or run \`lando rebuild --service ${service}\` for a new container.`,
  );

const unread = (ctx: ProviderErrorContext) =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation: READ.operation,
    message: "Could not read the app's secret files from the container engine.",
    remediation: ctx.remediation,
  });

/** Docker answers 404 both for a file that is gone and for a container it can't open. */
const fileIsAbsent = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  container: string,
): Effect.fn.Return<boolean, ProviderError> {
  const request = api.request;
  if (request === undefined) return yield* missingApi(ctx, READ.operation);
  const path = `/containers/${encodeURIComponent(container)}` as const;
  const root = yield* request({ method: "HEAD", path: `${path}/archive?path=%2F` }).pipe(
    mapFailures(() => unread(ctx)),
  );
  if (root.status === 200) return true;
  return (yield* engineReader(request, ctx, READ)(`${path}/json`)) === undefined;
});

const readFile = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  { container, service }: HeldBy,
  target: string,
  refusal = cannotMask,
  limit = SECRET_FILE_MAX_BYTES,
): Effect.fn.Return<Redacted.Redacted<Uint8Array> | undefined, ProviderError> {
  const stream = api.stream;
  if (stream === undefined) return yield* missingApi(ctx, READ.operation);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const outcome = yield* extractFirstTarFile(
    stream({
      method: "GET",
      path: `/containers/${encodeURIComponent(container)}/archive?path=${encodeURIComponent(target)}`,
    }),
    (_cause, fault): TarFileFault => fault,
  ).pipe(
    // An app may have grown the file; what Lando wrote is never longer than this.
    Stream.runForEachWhile((chunk) =>
      Effect.sync(() => {
        chunks.push(chunk);
        size += chunk.byteLength;
        return size < limit;
      }),
    ),
    Effect.as("read" as const),
    mapFailures((cause) => {
      // A damaged archive does not show what the container holds. Only "not-a-file" says the app changed it.
      if (typeof cause === "string") return cause === "damaged" ? unread(ctx) : cause;
      const status = httpStatusOf(cause.details);
      return status === undefined ? unread(ctx) : status === 404 ? NOT_FOUND : refusal(ctx, service);
    }),
    Effect.catch((error) => (typeof error === "string" ? Effect.succeed(error) : Effect.fail(error))),
  );
  if (outcome === "read") return Redacted.make(Buffer.concat(chunks).subarray(0, limit));
  if (outcome === NOT_FOUND && !(yield* fileIsAbsent(api, ctx, container)))
    return yield* refusal(ctx, service);
  return undefined;
});

/** Whether a container has exactly this content at every path. Nothing about the comparison is recorded. */
export const holdsSecretFiles = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  holder: HeldBy,
  files: ReadonlyArray<ResolvedSecretFile>,
): Effect.fn.Return<boolean, ProviderError> {
  const same = yield* Effect.forEach(
    files,
    Effect.fnUntraced(function* ({ target, content }) {
      // One byte more than a secret can have shows a file the app extended.
      const held = yield* readFile(api, ctx, holder, target, cannotCompare, SECRET_FILE_MAX_BYTES + 1);
      return held !== undefined && Buffer.from(Redacted.value(content)).equals(Redacted.value(held));
    }),
    { concurrency: PARALLEL_READS },
  );
  return same.every(Boolean);
});

interface ContainerFiles {
  readonly app: string;
  readonly provider: string;
  readonly startedAt: string;
  readonly files: Map<string, Redacted.Redacted<Uint8Array> | undefined>;
}

// Lando never changes a container's files, but its app can, so each start's files are read once.
const incarnations = new Map<string, ContainerFiles>();

const readContainerTargets = Effect.fnUntraced(function* (
  api: EngineHttpApi & { readonly request: NonNullable<EngineHttpApi["request"]> },
  ctx: ProviderErrorContext,
  app: string,
  container: string,
  /** The planned paths to read, or `undefined` for every path the container's label names. */
  requested: ReadonlyArray<PortablePath> | undefined,
): Effect.fn.Return<ReadonlyArray<SecretFileContent>, ProviderError> {
  const malformed = () => malformedRead(ctx, READ);
  const inspected = yield* engineReader(
    api.request,
    ctx,
    READ,
  )(`/containers/${encodeURIComponent(container)}/json`);
  if (inspected === undefined) {
    incarnations.delete(container);
    return [];
  }
  const { Config, State } = yield* Schema.decodeUnknownEffect(Incarnation)(inspected).pipe(
    mapFailures(malformed),
  );
  const written = new Set(
    yield* Schema.decodeUnknownEffect(WrittenTargets)(Config.Labels?.[SECRET_FILES_LABEL] ?? "[]").pipe(
      mapFailures(malformed),
    ),
  );
  const service = Config.Labels?.[SERVICE_LABEL];
  if (Config.Labels?.[APP_LABEL] !== app || service === undefined) return [];
  const startedAt = State.StartedAt ?? "";
  const known = incarnations.get(container);
  const cached =
    known?.startedAt === startedAt
      ? known
      : { app, provider: ctx.providerId, startedAt, files: new Map<string, never>() };
  incarnations.set(container, cached);
  const found = yield* Effect.forEach(
    requested === undefined ? written : new Set(requested.filter((target) => written.has(target))),
    Effect.fnUntraced(function* (target) {
      if (!cached.files.has(target))
        cached.files.set(target, yield* readFile(api, ctx, { container, service }, target));
      const content = cached.files.get(target);
      return content === undefined ? [] : [{ service, target, content }];
    }),
    { concurrency: PARALLEL_READS },
  );
  return found.flat();
});

/** Reads the secret files Lando wrote into the app's containers. See `RuntimeProvider.readSecretFiles`. */
export const readSecretFiles = Effect.fn("RuntimeProvider.readSecretFiles")(function* (
  target: Parameters<NonNullable<RuntimeProviderShape["readSecretFiles"]>>[0],
  targets: Readonly<Record<string, ReadonlyArray<PortablePath>>>,
  options: { readonly api: EngineHttpApi | undefined; readonly ctx: ProviderErrorContext },
): Effect.fn.Return<ReadonlyArray<SecretFileContent>, ProviderError> {
  const { api, ctx } = options;
  if (target.containerId !== undefined) {
    if (api?.request === undefined) return yield* missingApi(ctx, READ.operation);
    return yield* readContainerTargets(
      { ...api, request: api.request },
      ctx,
      target.app,
      target.containerId,
      undefined,
    );
  }
  const evict = (keep: ReadonlySet<string>) => {
    for (const [id, entry] of incarnations)
      if (entry.app === target.app && entry.provider === ctx.providerId && !keep.has(id))
        incarnations.delete(id);
  };
  if (Object.values(targets).every((paths) => paths.length === 0)) {
    evict(new Set());
    return [];
  }
  const request = api?.request;
  if (request === undefined) return yield* missingApi(ctx, READ.operation);
  const query = new URLSearchParams({
    all: "true",
    filters: JSON.stringify({ label: [`${APP_LABEL}=${target.app}`] }),
  });
  const listed = yield* Schema.decodeUnknownEffect(LabeledContainers)(
    yield* engineReader(request, ctx, READ)(`/containers/json?${query}`),
  ).pipe(mapFailures(() => malformedRead(ctx, READ)));
  const appRoot = target.plan === undefined ? undefined : planAppIdentity(target.plan).appRoot;
  const containers = listed.filter(
    ({ Labels }) =>
      Labels?.[APP_LABEL] === target.app && (appRoot === undefined || Labels[APP_ROOT_LABEL] === appRoot),
  );
  evict(new Set(containers.map(({ Id }) => Id)));
  const contents = yield* Effect.forEach(
    containers,
    Effect.fnUntraced(function* ({ Id, Labels }) {
      const service = Labels?.[SERVICE_LABEL];
      if (service === undefined || !Object.hasOwn(targets, service)) return [];
      const requested = targets[service] ?? [];
      if (requested.length === 0) return [];
      return yield* readContainerTargets({ ...api, request }, ctx, target.app, Id, requested);
    }),
    { concurrency: PARALLEL_READS },
  );
  return contents.flat();
});

/** Every value to mask from the secret files one container holds, read by its id or name. */
export const readContainerSecretFiles = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  holder: HeldBy,
  files: ReadonlyArray<SecretFilePlan>,
): Effect.fn.Return<ReadonlyArray<string>, ProviderError> {
  const values = yield* Effect.forEach(
    files,
    Effect.fnUntraced(function* ({ target, source }) {
      const content = yield* readFile(api, ctx, holder, target);
      if (content === undefined) return [];
      const { substring, wholeToken } = secretFileRedaction(source, Redacted.value(content));
      return [...substring, ...wholeToken];
    }),
    { concurrency: PARALLEL_READS },
  );
  return values.flat();
});
