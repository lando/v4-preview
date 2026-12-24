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

const fromFileIfPresent = async (
  target: ContainerHelperTarget,
  path: string,
  mode?: "locate",
): Promise<ContainerHelperArtifact | undefined> => {
  const info = await stat(path, { bigint: true }).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  });
  if (info === undefined) return undefined;
  if (mode !== "locate") {
    await chmod(dirname(path), 0o755);
    if ((Number(info.mode) & 0o777) !== 0o755) await chmod(path, 0o755);
  }
  const identity = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  const cached = verifiedFiles.get(path);
  if (cached?.identity === identity) return { ...cached.artifact, target };
  const bytes = await readIfPresent(path);
  if (bytes === undefined) return undefined;
  const value = artifact(target, path, bytes);
  verifiedFiles.set(path, { identity, artifact: value });
  return value;
};

const fromFile = async (
  target: ContainerHelperTarget,
  path: string,
  mode?: "locate",
): Promise<ContainerHelperArtifact> => {
  const value = await fromFileIfPresent(target, path, mode);
  if (value === undefined) throw new HelperResolveFailure(`Container helper not found: ${path}`);
  return value;
};

/**
 * Delivers helper bytes from the digest-addressed cache, writing them once. Source
 * and compiled modes both deliver from here, so command shims and the profile hook
 * are published next to the cached copy and never into the checkout's build output.
 */
const deliverFromCache = async (
  target: ContainerHelperTarget,
  cacheRoot: string,
  digest: string,
  load: () => Promise<Uint8Array>,
  mode?: "locate",
): Promise<ContainerHelperArtifact> => {
  const path = join(cacheRoot, `linux-${target.arch}`, digest, CONTAINER_HELPER_FILE);
  if (mode === "locate") return { target, digest, path: AbsolutePath.make(path) };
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
  return artifact(target, path, bytes);
};

/**
 * Delivers a helper read from disk, a source build or `LANDO_CONTAINER_HELPER_DIR`,
 * the way compiled mode delivers the embedded one: both directories are inputs.
 */
const deliverContainerHelperFile = (
  input: ContainerHelperArtifact,
  cacheRoot: string,
  mode?: "locate",
): Promise<ContainerHelperArtifact> =>
  deliverFromCache(
    input.target,
    cacheRoot,
    input.digest,
    async () => new Uint8Array(await readFile(input.path)),
    mode,
  );

const fromSourceBuild = async (
  target: ContainerHelperTarget,
  mode?: "locate",
): Promise<ContainerHelperArtifact> => {
  await containerHelperNotices(join(CONTAINER_HELPER_SOURCE_ROOT, "dist"));
  const recorded = await readIfPresent(CONTAINER_HELPER_SOURCE_DIGEST_PATH);
  if (
    recorded === undefined ||
    new TextDecoder().decode(recorded).trim() !== (await containerHelperSourceDigest())
  )
    throw new HelperResolveFailure("The built container helper is missing or older than its sources.");
  return fromFile(target, containerHelperDistPath(target.arch), mode);
};

const embeddedPattern = (target: ContainerHelperTarget): RegExp =>
  new RegExp(`^${CONTAINER_HELPER_FILE}-linux-${target.arch}-([a-f0-9]{64})(?:-[a-z0-9]+)?\\.gz$`);

/** Extracts the embedded helper once per digest into the user cache and verifies it. */
export const extractEmbeddedContainerHelper = async (input: {
  readonly target: ContainerHelperTarget;
  readonly files: ReadonlyArray<EmbeddedHelperFile>;
  readonly cacheRoot: string;
  readonly mode?: "locate" | undefined;
}): Promise<ContainerHelperArtifact> => {
  const pattern = embeddedPattern(input.target);
  const matches = input.files.flatMap((file) => {
    const digest = pattern.exec(file.name)?.[1];
    return digest === undefined ? [] : [{ file, digest }];
  });
  const match = matches[0];
  if (matches.length !== 1 || match === undefined)
    throw new HelperResolveFailure("Expected exactly one embedded container helper for this architecture.");
  return deliverFromCache(
    input.target,
    input.cacheRoot,
    match.digest,
    async () => {
      const bytes = gunzipSync(new Uint8Array(await match.file.arrayBuffer()));
      if (sha256Hex(bytes) !== match.digest)
        throw new HelperResolveFailure("Embedded container helper failed its checksum.");
      return bytes;
    },
    input.mode,
  );
};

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
  // Only a helper carrying the `service-run`, `schedule-serve`/`schedule-run` and `park` contracts
  // publishes these role links; an older Lando republishing the shared link never touches them.
  await publishContainerHelperEngine(helper, CONTAINER_HELPER_SERVICE_RUN);
  await publishContainerHelperEngine(helper, CONTAINER_HELPER_SCHEDULER);
  await publishContainerHelperEngine(helper, CONTAINER_HELPER_PARK);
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
  const [published, source] = await Promise.all([
    stat(engine, { bigint: true }).catch((cause: unknown) => {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
      throw cause;
    }),
    stat(helper.path, { bigint: true }),
  ]);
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

/**
 * Resolves the helper executable for a container target:
 * `LANDO_CONTAINER_HELPER_DIR/linux-<arch>/lando-container-helper` when set, the
 * embedded copy in a compiled binary, otherwise the source build in
 * `core/container-helper/dist` (which must match the current sources). Every
 * source is delivered from the digest-addressed cache under `cacheRoot`. `locate` names that
 * artifact without delivering it.
 */
export const resolveContainerHelper = (
  target: ContainerHelperTarget,
  input: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly standalone?: boolean;
    readonly embeddedFiles?: ReadonlyArray<EmbeddedHelperFile>;
    readonly cacheRoot?: string;
  } = {},
  mode?: "locate",
): Effect.Effect<ContainerHelperArtifact, ContainerHelperUnavailableError> => {
  const standalone = input.standalone ?? Bun.isStandaloneExecutable;
  return Effect.tryPromise({
    try: async () => {
      const override = (input.env ?? process.env)[CONTAINER_HELPER_DIR_ENV];
      const cacheRoot = input.cacheRoot ?? makeLandoPaths().toolDownloadsDir("container-helper");
      let artifact: ContainerHelperArtifact;
      if (override !== undefined && override.length > 0) {
        const built = await fromFile(
          target,
          resolve(override, `linux-${target.arch}`, CONTAINER_HELPER_FILE),
          mode,
        );
        artifact = await deliverContainerHelperFile(built, cacheRoot, mode);
      } else if (standalone) {
        artifact = await extractEmbeddedContainerHelper({
          target,
          files: input.embeddedFiles ?? embeddedFiles(),
          cacheRoot,
          mode,
        });
      } else {
        artifact = await deliverContainerHelperFile(await fromSourceBuild(target, mode), cacheRoot, mode);
      }
      if (mode !== "locate") await publishContainerHelperCommand(artifact);
      return artifact;
    },
    catch: (cause) => unavailable(target, cause, standalone),
  });
};

export const layerWith = (input: Parameters<typeof resolveContainerHelper>[1] = {}) =>
  Layer.effect(
    ContainerHelperAssets,
    Effect.gen(function* () {
      const paths = yield* PathsService;
      return ContainerHelperAssets.of({
        resolve: (target, mode) =>
          Effect.flatMap(input.env === undefined ? HostEnvironment : Effect.succeed(input.env), (env) =>
            resolveContainerHelper(
              target,
              {
                ...input,
                ...(env === undefined ? {} : { env }),
                cacheRoot: paths.toolDownloadsDir("container-helper"),
              },
              mode,
            ),
          ),
      });
    }),
  );

export const layer = layerWith();
