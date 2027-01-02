import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

import { makeLandoPaths } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { ContainerHelperUnavailableError, causeMessage } from "@lando/sdk/errors";
import { AbsolutePath, type ContainerHelperArtifact, type ContainerHelperTarget } from "@lando/sdk/schema";
import { ContainerHelperAssets, HostEnvironment, PathsService } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import {
  CONTAINER_HELPER_COMMANDS,
  CONTAINER_HELPER_FILE,
  CONTAINER_HELPER_PARK,
  CONTAINER_HELPER_PROFILE_HOOK,
  CONTAINER_HELPER_PROFILE_STUB,
  CONTAINER_HELPER_SCHEDULER,
  CONTAINER_HELPER_SENDMAIL,
  CONTAINER_HELPER_SERVICE_RUN,
  containerHelperCommandEnginePath,
  containerHelperCommandMount,
  containerHelperCommandShim,
  containerHelperProfileHookPath,
  containerHelperProfileStubPath,
} from "../container-helper.ts";

import { containerHelperNotices } from "./notices.ts";
import {
  CONTAINER_HELPER_SOURCE_DIGEST_PATH,
  CONTAINER_HELPER_SOURCE_ROOT,
  containerHelperDistPath,
  containerHelperSourceDigest,
} from "./source.ts";

export const CONTAINER_HELPER_DIR_ENV = "LANDO_CONTAINER_HELPER_DIR";

export type EmbeddedHelperFile = Blob & { readonly name: string };

class HelperResolveFailure extends Error {}

const readIfPresent = async (path: string): Promise<Uint8Array | undefined> => {
  try {
    return await readFile(path);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  }
};

const artifact = (
  target: ContainerHelperTarget,
  path: string,
  bytes: Uint8Array,
): ContainerHelperArtifact => ({
  target,
  digest: sha256Hex(bytes),
  path: AbsolutePath.make(path),
});

const verifiedFiles = new Map<
  string,
  { readonly identity: string; readonly artifact: ContainerHelperArtifact }
>();

const statIfPresent = (path: string) =>
  stat(path, { bigint: true }).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  });

/** Reads the helper at `path` without changing it. */
const fromFileIfPresent = async (
  target: ContainerHelperTarget,
  path: string,
): Promise<ContainerHelperArtifact | undefined> => {
  const info = await statIfPresent(path);
  if (info === undefined) return undefined;
  const identity = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  const cached = verifiedFiles.get(path);
  if (cached?.identity === identity) return { ...cached.artifact, target };
  const bytes = await readIfPresent(path);
  if (bytes === undefined) return undefined;
  const value = artifact(target, path, bytes);
  verifiedFiles.set(path, { identity, artifact: value });
  return value;
};

const fromFile = async (target: ContainerHelperTarget, path: string): Promise<ContainerHelperArtifact> => {
  const value = await fromFileIfPresent(target, path);
  if (value === undefined) throw new HelperResolveFailure(`Container helper not found: ${path}`);
  return value;
};

/** The cached copy a delivery gives, and how to read the bytes it is written from. */
interface LocatedContainerHelper {
  readonly artifact: ContainerHelperArtifact;
  readonly load: () => Promise<Uint8Array>;
}

/**
 * Delivers helper bytes from the digest-addressed cache, writing them once. Source
 * and compiled modes both deliver from here, so command shims and the profile hook
 * are published next to the cached copy and never into the checkout's build output.
 */
const deliver = async ({ artifact, load }: LocatedContainerHelper): Promise<ContainerHelperArtifact> => {
  const { digest, path, target } = artifact;
  const published = await statIfPresent(path);
  if (published !== undefined) {
    await chmod(dirname(path), 0o755);
    if ((Number(published.mode) & 0o777) !== 0o755) await chmod(path, 0o755);
  }
  const cached = await fromFileIfPresent(target, path);
  if (cached?.digest === digest) {
    await chmod(dirname(dirname(path)), 0o755);
    return cached;
  }
  const bytes = await load();
  if (sha256Hex(bytes) !== digest) throw new HelperResolveFailure("Container helper failed its checksum.");
  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  await chmod(dirname(path), 0o755);
  await chmod(dirname(dirname(path)), 0o755);
  const staging = `${path}.lando-stage.${process.pid}.${randomUUID()}`;
  try {
    await writeFile(staging, bytes, { flag: "wx", mode: 0o755 });
    await chmod(staging, 0o755);
    await rename(staging, path);
  } finally {
    await rm(staging, { force: true });
  }
  return artifact;
};

const cachedArtifact = (
  target: ContainerHelperTarget,
  cacheRoot: string,
  digest: string,
): ContainerHelperArtifact => ({
  target,
  digest,
  path: AbsolutePath.make(join(cacheRoot, `linux-${target.arch}`, digest, CONTAINER_HELPER_FILE)),
});

/**
 * Locates a helper read from disk, a source build or `LANDO_CONTAINER_HELPER_DIR`,
 * the way compiled mode locates the embedded one: both directories are inputs.
 */
const locateFile = (input: ContainerHelperArtifact, cacheRoot: string): LocatedContainerHelper => ({
  artifact: cachedArtifact(input.target, cacheRoot, input.digest),
  load: async () => new Uint8Array(await readFile(input.path)),
});

const fromSourceBuild = async (target: ContainerHelperTarget): Promise<ContainerHelperArtifact> => {
  await containerHelperNotices(join(CONTAINER_HELPER_SOURCE_ROOT, "dist"));
  const recorded = await readIfPresent(CONTAINER_HELPER_SOURCE_DIGEST_PATH);
  if (
    recorded === undefined ||
    new TextDecoder().decode(recorded).trim() !== (await containerHelperSourceDigest())
  )
    throw new HelperResolveFailure("The built container helper is missing or older than its sources.");
  return fromFile(target, containerHelperDistPath(target.arch));
};

const embeddedPattern = (target: ContainerHelperTarget): RegExp =>
  new RegExp(`^${CONTAINER_HELPER_FILE}-linux-${target.arch}-([a-f0-9]{64})(?:-[a-z0-9]+)?\\.gz$`);

interface EmbeddedHelperInput {
  readonly target: ContainerHelperTarget;
  readonly files: ReadonlyArray<EmbeddedHelperFile>;
  readonly cacheRoot: string;
}

const locateEmbedded = (input: EmbeddedHelperInput): LocatedContainerHelper => {
  const pattern = embeddedPattern(input.target);
  const matches = input.files.flatMap((file) => {
    const digest = pattern.exec(file.name)?.[1];
    return digest === undefined ? [] : [{ file, digest }];
  });
  const match = matches[0];
  if (matches.length !== 1 || match === undefined)
    throw new HelperResolveFailure("Expected exactly one embedded container helper for this architecture.");
  return {
    artifact: cachedArtifact(input.target, input.cacheRoot, match.digest),
    load: async () => {
      const bytes = gunzipSync(new Uint8Array(await match.file.arrayBuffer()));
      if (sha256Hex(bytes) !== match.digest)
        throw new HelperResolveFailure("Embedded container helper failed its checksum.");
      return bytes;
    },
  };
};

/** Extracts the embedded helper once per digest into the user cache and verifies it. */
export const extractEmbeddedContainerHelper = async (
  input: EmbeddedHelperInput,
): Promise<ContainerHelperArtifact> => deliver(locateEmbedded(input));

const publishContainerHelperCommand = async (helper: ContainerHelperArtifact): Promise<void> => {
  const [first] = CONTAINER_HELPER_COMMANDS;
  const hook = containerHelperProfileHookPath(helper);
  for (const directory of [
    dirname(containerHelperCommandMount(helper, first)),
    dirname(containerHelperCommandEnginePath(helper, first)),
    dirname(hook),
  ]) {
    await mkdir(directory, { recursive: true, mode: 0o755 });
    await chmod(directory, 0o755);
  }
  for (const name of CONTAINER_HELPER_COMMANDS) {
    await publishHelperFile(containerHelperCommandMount(helper, name), {
      content: containerHelperCommandShim(name),
      mode: 0o755,
    });
    await publishContainerHelperEngine(helper, name);
  }
  await publishContainerHelperEngine(helper, CONTAINER_HELPER_FILE);
  // Only a helper carrying the `service-run`, `schedule-serve`/`schedule-run`, `park` and `sendmail` contracts
  // publishes these role links; an older Lando republishing the shared link never touches them.
  await publishContainerHelperEngine(helper, CONTAINER_HELPER_SERVICE_RUN);
  await publishContainerHelperEngine(helper, CONTAINER_HELPER_SCHEDULER);
  await publishContainerHelperEngine(helper, CONTAINER_HELPER_PARK);
  await publishContainerHelperEngine(helper, CONTAINER_HELPER_SENDMAIL);
  await publishHelperFile(containerHelperProfileStubPath(helper), {
    content: CONTAINER_HELPER_PROFILE_STUB,
    mode: 0o644,
  });
  await publishHelperFile(hook, { content: CONTAINER_HELPER_PROFILE_HOOK, mode: 0o644 });
};

/**
 * Each file lives at a fixed path and publishes only when it is missing or holds
 * other bytes, through an atomic rename. Shims and the profile stub never change
 * content, so a running container keeps an identical copy; the profile hook body
 * changes in place, and containers source the new body at their next login.
 */
const publishHelperFile = async (
  path: string,
  file: { readonly content: string; readonly mode: number },
): Promise<void> => {
  const existing = await readIfPresent(path);
  if (existing !== undefined && new TextDecoder().decode(existing) === file.content) return;
  const staging = `${path}.lando-stage.${process.pid}.${randomUUID()}`;
  try {
    await writeFile(staging, file.content, { flag: "wx", mode: file.mode });
    await chmod(staging, file.mode);
    await rename(staging, path);
  } finally {
    await rm(staging, { force: true });
  }
};

/**
 * The engine link names the helper this architecture must execute. A staging hard
 * link plus rename updates it in one atomic step, so a container exec resolves a
 * complete helper and two Lando processes (or versions) racing leave one complete
 * engine behind. A filesystem without hard links falls back to a staged copy.
 */
const publishContainerHelperEngine = async (helper: ContainerHelperArtifact, name: string): Promise<void> => {
  const engine = containerHelperCommandEnginePath(helper, name);
  const [published, source] = await Promise.all([statIfPresent(engine), stat(helper.path, { bigint: true })]);
  if (published !== undefined && published.dev === source.dev && published.ino === source.ino) return;
  const staging = `${engine}.lando-stage.${process.pid}.${randomUUID()}`;
  try {
    await link(helper.path, staging).catch(async () => {
      const bytes = await readFile(helper.path);
      await writeFile(staging, bytes, { flag: "wx", mode: 0o755 });
      await chmod(staging, 0o755);
    });
    await rename(staging, engine);
  } finally {
    await rm(staging, { force: true });
  }
};

const embeddedFiles = (): ReadonlyArray<EmbeddedHelperFile> =>
  Bun.embeddedFiles.flatMap((file) =>
    "name" in file && typeof file.name === "string" ? [Object.assign(file, { name: file.name })] : [],
  );

const unavailable = (target: ContainerHelperTarget, cause: unknown, standalone: boolean) =>
  new ContainerHelperUnavailableError({
    target,
    message: causeMessage(cause),
    remediation: standalone
      ? "Reinstall Lando. Its embedded container helper is missing or damaged."
      : "Run `bun run bootstrap` to restore the helper built for these sources from the per-user cache, or `bun run bootstrap --build-helper` to build it with Lando, or point LANDO_CONTAINER_HELPER_DIR at prebuilt binaries.",
    ...(cause instanceof HelperResolveFailure ? {} : { cause }),
  });

/** @public The declaration emit of `withContainerHelper` in `@lando/provider-lando` names this type. */
export interface ContainerHelperInput {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly standalone?: boolean;
  readonly embeddedFiles?: ReadonlyArray<EmbeddedHelperFile>;
  readonly cacheRoot?: string;
}

const locate = async (
  target: ContainerHelperTarget,
  input: ContainerHelperInput,
  standalone: boolean,
): Promise<LocatedContainerHelper> => {
  const override = (input.env ?? process.env)[CONTAINER_HELPER_DIR_ENV];
  const cacheRoot = input.cacheRoot ?? makeLandoPaths().toolDownloadsDir("container-helper");
  if (override !== undefined && override.length > 0)
    return locateFile(
      await fromFile(target, resolve(override, `linux-${target.arch}`, CONTAINER_HELPER_FILE)),
      cacheRoot,
    );
  return standalone
    ? locateEmbedded({ target, files: input.embeddedFiles ?? embeddedFiles(), cacheRoot })
    : locateFile(await fromSourceBuild(target), cacheRoot);
};

const withLocated = (
  target: ContainerHelperTarget,
  input: ContainerHelperInput,
  use: (located: LocatedContainerHelper) => Promise<ContainerHelperArtifact> | ContainerHelperArtifact,
): Effect.Effect<ContainerHelperArtifact, ContainerHelperUnavailableError> => {
  const standalone = input.standalone ?? Bun.isStandaloneExecutable;
  return Effect.tryPromise({
    try: async () => use(await locate(target, input, standalone)),
    catch: (cause) => unavailable(target, cause, standalone),
  });
};

/**
 * Names the helper executable `resolveContainerHelper` delivers for a container target. Only
 * reads, so the named file may not exist yet.
 */
export const locateContainerHelper = (target: ContainerHelperTarget, input: ContainerHelperInput = {}) =>
  withLocated(target, input, ({ artifact }) => artifact);

/**
 * Resolves the helper executable for a container target:
 * `LANDO_CONTAINER_HELPER_DIR/linux-<arch>/lando-container-helper` when set, the
 * embedded copy in a compiled binary, otherwise the source build in
 * `core/container-helper/dist` (which must match the current sources). Every
 * source is delivered from the digest-addressed cache under `cacheRoot`.
 */
export const resolveContainerHelper = (target: ContainerHelperTarget, input: ContainerHelperInput = {}) =>
  withLocated(target, input, async (located) => {
    const artifact = await deliver(located);
    await publishContainerHelperCommand(artifact);
    return artifact;
  });

export const layerWith = (input: ContainerHelperInput = {}) =>
  Layer.effect(
    ContainerHelperAssets,
    Effect.gen(function* () {
      const paths = yield* PathsService;
      const cacheRoot = paths.toolDownloadsDir("container-helper");
      const withHostEnv = (use: typeof resolveContainerHelper) => (target: ContainerHelperTarget) =>
        Effect.flatMap(input.env === undefined ? HostEnvironment : Effect.succeed(input.env), (env) =>
          use(target, { ...input, ...(env === undefined ? {} : { env }), cacheRoot }),
        );
      return ContainerHelperAssets.of({
        locate: withHostEnv(locateContainerHelper),
        resolve: withHostEnv(resolveContainerHelper),
      });
    }),
  );

export const layer = layerWith();
