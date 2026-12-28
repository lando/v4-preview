import { randomUUID } from "node:crypto";
import { type ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";

import { type BuildContextEntry, tarStream } from "./build-context.ts";
import { isSuccessStatus } from "./engine-api.ts";
import type { ContainerBuildHttpApi } from "./image-build-http.ts";

export const BUILT_ARTIFACT_PREFIX = "lando-build-";
export const BUILT_ARTIFACT_STORE_LABEL = "dev.lando.build-store";

const BUILD_BASE_TAG_PREFIX = "base-";
/** The engine names what it builds `lando-build-<store>-...`, where the store key is eight hex digits. */
const BUILD_BASE_NAME = new RegExp(
  `^(?:docker\\.io/library/|localhost/)?${BUILT_ARTIFACT_PREFIX}[0-9a-f]{8}-[^/:@]+:${BUILD_BASE_TAG_PREFIX}`,
  "u",
);

/** Matches, as an engine `reference` filter, the temporary base names of one build store. */
export const buildBaseReference = (prefix: string): string => `${prefix}*:${BUILD_BASE_TAG_PREFIX}*`;

/** Whether an image name is the temporary one a running build gives its base image. */
export const isBuildBaseRef = (ref: string): boolean => BUILD_BASE_NAME.test(ref);

const EMPTY_DIRECTORY: BuildContextEntry = { kind: "directory", name: ".lando-volume/", mode: 0o755 };

const volumeInstruction = (path: string): string =>
  `COPY ${JSON.stringify([EMPTY_DIRECTORY.name, `${path}/`])}`;

/**
 * An image can declare a VOLUME path it does not contain, as MinIO images do. Buildah gives each step
 * that directory; BuildKit does not. Copying an empty directory there creates a missing path and leaves
 * an existing one with its contents, owner, and mode.
 */
export const volumeDirectories = (
  volumes: ReadonlyArray<string>,
): { readonly instructions: ReadonlyArray<string>; readonly entries: ReadonlyArray<BuildContextEntry> } => ({
  instructions: volumes.map(volumeInstruction),
  entries: volumes.length === 0 ? [] : [EMPTY_DIRECTORY],
});

/**
 * The volume whose directory BuildKit refused to create because the path is a file, such as a socket
 * the service mounts over. `failed` is BuildKit's text of the instruction that failed, which has no
 * quotes and keeps the declared path; the message names the path a link resolves to.
 */
export const refusedVolume = (
  volumes: ReadonlyArray<string>,
  failed: string | undefined,
  message: string,
): string | undefined =>
  message.endsWith(": not a directory")
    ? volumes.find((path) => volumeInstruction(path).replaceAll('"', "") === failed)
    : undefined;

type EngineRequest = NonNullable<ContainerBuildHttpApi["request"]>;

/**
 * Points a temporary name at an empty image, so that deleting the name cannot delete the image it
 * was on: an engine deletes an image with its last name.
 */
export const detachBuildBaseName = (request: EngineRequest, name: string) => {
  const separator = name.lastIndexOf(":");
  const destination = new URLSearchParams({
    repo: name.slice(0, separator),
    tag: name.slice(separator + 1),
  });
  return request({
    method: "POST",
    path: `/images/create?fromSrc=-&${destination.toString()}`,
    headers: { "Content-Type": "application/x-tar" },
    stdin: tarStream([]),
  });
};

/**
 * Runs `use` with a name only that build uses for its base image, and removes the name afterwards.
 * BuildKit reads `FROM sha256:<id>` as a repository called `sha256` and asks a registry for it, so a
 * base image needs a name.
 *
 * Deleting the name of a base this build made deletes the base too. A `shared` base can belong to the
 * user, so its name is detached first.
 */
export const withBuildBaseName = <A, E, R>(
  input: {
    readonly request: EngineRequest;
    /** Repository that holds the name; the produced artifact's own name. */
    readonly repository: string;
    readonly shared: boolean;
  },
  use: (name: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const name = `${input.repository}:${BUILD_BASE_TAG_PREFIX}${randomUUID()}`;
    const release = Effect.gen(function* () {
      if (input.shared && !isSuccessStatus((yield* detachBuildBaseName(input.request, name)).status)) return;
      yield* input.request({ method: "DELETE", path: `/images/${encodeURIComponent(name)}` });
    });
    // A spare name does no harm to the image, so failing to remove it never fails a finished build.
    return use(name).pipe(Effect.ensuring(Effect.ignore(release)));
  });

export const tagBuildBase = Effect.fnUntraced(function* (input: {
  readonly providerId: string;
  readonly request: EngineRequest;
  readonly baseRef: string;
  readonly name: string;
}): Effect.fn.Return<void, ProviderUnavailableError | ProviderInternalError> {
  const separator = input.name.lastIndexOf(":");
  const destination = new URLSearchParams({
    repo: input.name.slice(0, separator),
    tag: input.name.slice(separator + 1),
  });
  const response = yield* input.request({
    method: "POST",
    path: `/images/${encodeURIComponent(input.baseRef)}/tag?${destination.toString()}`,
  });
  if (isSuccessStatus(response.status)) return;
  return yield* Effect.fail(
    new ProviderUnavailableError({
      providerId: input.providerId,
      operation: "buildArtifact",
      message: `Naming the base image ${input.baseRef} for its build failed with HTTP ${response.status}.`,
      details: { status: response.status },
      remediation: "Run the command again so Lando prepares the base image again.",
    }),
  );
});
