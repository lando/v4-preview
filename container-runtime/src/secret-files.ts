import { mapFailures } from "@lando/sdk/command-result";
import type { ServicePlan } from "@lando/sdk/schema";
import type { ResolvedSecretFile } from "@lando/sdk/services";
import { Clock, Effect, Option, Redacted, Schema } from "effect";
import { type EngineHttpApi, isSuccessStatus } from "./engine-api.ts";
import { targetCovers } from "./secret-file-targets.ts";
import { encodeUstarHeader, endOfArchive, padToBlock } from "./tar.ts";

const InspectedMounts = Schema.fromJsonString(
  Schema.Struct({
    Mounts: Schema.optionalKey(
      Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            Type: Schema.optionalKey(Schema.String),
            Destination: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
    ),
  }),
);

/** Every engine setup maps the ids up to here; a rootless one may map no others. */
const MAX_COMMON_ID = 65_535;

/** File entries only: a directory entry would change the owner and mode of a directory the image made. */
const secretFilesArchive = (files: ReadonlyArray<ResolvedSecretFile>, mtime: number): Uint8Array => {
  const blocks = files.flatMap(({ target, uid, gid, mode, content }) => {
    const bytes = Redacted.value(content);
    return [
      encodeUstarHeader(
        { name: target.slice(1), typeflag: "0", size: bytes.byteLength, mode, uid, gid, mtime },
        { longNames: "ustar-prefix" },
      ),
      bytes,
      new Uint8Array(padToBlock(bytes.byteLength)),
    ];
  });
  return Buffer.concat([...blocks, endOfArchive()]);
};

export const hasSecretFiles = (service: Pick<ServicePlan, "secretFiles">): boolean =>
  (service.secretFiles?.length ?? 0) > 0;

/**
 * Writes a service's secret files into a container that is not running. The inspection, the upload,
 * and the engine's answers may hold secrets, so a failure never carries a body or a transport cause.
 */
export const writeSecretFiles = Effect.fnUntraced(function* <E>(options: {
  readonly container: string;
  readonly files: ReadonlyArray<ResolvedSecretFile>;
  readonly request: NonNullable<EngineHttpApi["request"]>;
  readonly failure: (message: string, remediation?: string) => E;
}): Effect.fn.Return<void, E> {
  const { files, request, failure } = options;
  if (files.length === 0) return;
  const path = `/containers/${encodeURIComponent(options.container)}` as const;
  const inspected = yield* request({ method: "GET", path: `${path}/json` }).pipe(
    mapFailures(() => failure("Lando could not inspect the container its secret files go into.")),
  );
  const decoded = isSuccessStatus(inspected.status)
    ? Schema.decodeUnknownOption(InspectedMounts)(inspected.body)
    : Option.none();
  if (Option.isNone(decoded))
    return yield* Effect.fail(
      failure(`Lando could not inspect the container its secret files go into (HTTP ${inspected.status}).`),
    );
  // Planning already refused every planned mount here, so what is left was declared by the image.
  for (const { Type, Destination } of decoded.value.Mounts ?? []) {
    if (Destination === undefined || Type === "tmpfs") continue;
    const covered = files.find(
      ({ target }) => targetCovers(Destination, target) || targetCovers(target, Destination),
    );
    if (covered !== undefined)
      return yield* Effect.fail(
        failure(
          `The image declares a volume at ${Destination}, which would keep the secret file ${covered.target}.`,
          "Set the secret's target to a path outside the image's volumes, such as /run/secrets/<name>.",
        ),
      );
  }
  const mtime = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const archive = yield* Effect.try({
    try: () => secretFilesArchive(files, mtime),
    catch: () =>
      failure(
        "Lando could not package the service's secret files.",
        "Shorten the secret's target: a file name can be at most 100 bytes long.",
      ),
  });
  const response = yield* request({
    method: "PUT",
    path: `${path}/archive?path=${encodeURIComponent("/")}&noOverwriteDirNonDir=true`,
    headers: { "Content-Type": "application/x-tar" },
    stdin: (async function* () {
      yield archive;
    })(),
  }).pipe(mapFailures(() => failure("Lando could not write the service's secret files.")));
  if (isSuccessStatus(response.status)) return;
  // A rootless engine maps a limited range of ids, usually up to 65536, and cannot give a file to others.
  const owned = files.find(({ uid, gid }) => Math.max(uid, gid) > MAX_COMMON_ID);
  if (owned !== undefined && /lchown[^"]*: invalid argument/iu.test(response.body))
    return yield* Effect.fail(
      failure(
        `The container engine cannot give the secret file ${owned.target} to user ${owned.uid} and group ${owned.gid}, because it does not map those ids into containers.`,
        `Set the secret's uid and gid to ids up to ${MAX_COMMON_ID}, or leave them out and let mode decide who can read the file.`,
      ),
    );
  return yield* Effect.fail(
    failure(`Lando could not write the service's secret files (HTTP ${response.status}).`),
  );
});
