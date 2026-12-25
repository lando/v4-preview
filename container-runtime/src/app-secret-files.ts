import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { SECRET_FILE_MAX_BYTES } from "@lando/sdk/schema";
import type { ProviderError, ResolvedSecretFile } from "@lando/sdk/services";
import { Effect, Redacted, Stream } from "effect";
import type { EngineHttpApi, ProviderErrorContext } from "./engine-api.ts";
import { missingApi } from "./engine-errors.ts";
import { httpStatusOf } from "./redact.ts";
import { type TarFileFault, extractFirstTarFile } from "./tar-file-stream.ts";

export const CONTAINER_SECRETS_READ = "readContainerSecrets";
const PARALLEL_READS = 8;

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
    operation: CONTAINER_SECRETS_READ,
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
    operation: CONTAINER_SECRETS_READ,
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
  if (request === undefined) return yield* missingApi(ctx, CONTAINER_SECRETS_READ);
  const path = `/containers/${encodeURIComponent(container)}` as const;
  const root = yield* request({ method: "HEAD", path: `${path}/archive?path=%2F` }).pipe(
    mapFailures(() => unread(ctx)),
  );
  if (root.status === 200) return true;
  const inspected = yield* request({ method: "GET", path: `${path}/json` }).pipe(
    mapFailures(() => unread(ctx)),
  );
  if (inspected.status === 404) return true;
  return inspected.status === 200 ? false : yield* unread(ctx);
});

export const readSecretFile = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  { container, service }: HeldBy,
  target: string,
  refusal = cannotMask,
  limit = SECRET_FILE_MAX_BYTES,
): Effect.fn.Return<Redacted.Redacted<Uint8Array> | undefined, ProviderError> {
  const stream = api.stream;
  if (stream === undefined) return yield* missingApi(ctx, CONTAINER_SECRETS_READ);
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
      const held = yield* readSecretFile(api, ctx, holder, target, cannotCompare, SECRET_FILE_MAX_BYTES + 1);
      return held !== undefined && Buffer.from(Redacted.value(content)).equals(Redacted.value(held));
    }),
    { concurrency: PARALLEL_READS },
  );
  return same.every(Boolean);
});
