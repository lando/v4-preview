import { lstat, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { makeDockerApiClient } from "@lando/container-runtime/docker/api-client";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { makePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import { sameRealpath } from "@lando/paths";
import { CommandResultEnvelope } from "@lando/sdk/schema";
import type { ProcessResult, ProcessSpawnOptions } from "@lando/sdk/services";
import { Effect, Option, Schema } from "effect";
import { canonicalMissingAppRoot } from "../operations/app-mutation-lock.ts";
import { artifactBuildStoreKey } from "../services/build-artifact-name.ts";
import { service as processRunner } from "../services/process-runner.ts";
import { type TempRootRetirementError, retirementError, retirementFailures } from "./temp-root-failure.ts";
import { rootResourceLists, verifyRootResourcesAbsent } from "./temp-root-resources.ts";

export const TEST_ROOT_ENV_KEYS = [
  "LANDO_USER_DATA_ROOT",
  "LANDO_USER_CONF_ROOT",
  "LANDO_USER_CACHE_ROOT",
  "LANDO_SYSTEM_PLUGIN_ROOT",
] as const;

export const TEMP_ROOT_DIRECTORY_MARKER = ".lando-temp-roots";
const TEMP_ROOT_DIRECTORY_MARKER_CONTENT = "lando-temp-roots-v1\n";
const STANDARD_TEMP_ROOT_ENTRIES = [
  "lando_user_data_root",
  "lando_user_conf_root",
  "lando_user_cache_root",
  "lando_system_plugin_root",
] as const;
const TEMP_ROOT_AUXILIARY_ENTRIES = ["shell-profile", "gitconfig", "xdg"] as const;

/** Mark a newly allocated directory as disposable Lando test-root storage. */
export const markTempRootDirectory = async (directory: string): Promise<void> => {
  const marker = join(directory, TEMP_ROOT_DIRECTORY_MARKER);
  try {
    await writeFile(marker, TEMP_ROOT_DIRECTORY_MARKER_CONTENT, { flag: "wx" });
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
    if ((await readFile(marker, "utf8")) !== TEMP_ROOT_DIRECTORY_MARKER_CONTENT)
      throw new Error(
        `Refusing to mark ${directory}: ${TEMP_ROOT_DIRECTORY_MARKER} has unexpected contents.`,
      );
  }
};

export const TEMP_PODMAN_ROOT_SETUP_ARGS = [
  "setup",
  "--provider=podman",
  "--skip-proxy",
  "--skip-shell-integration",
  "--skip-file-sync",
  "--skip-install-ca",
  "--yes",
  "--no-interactive",
] as const;

export const tempPodmanRootEnv = (directory: string, endpoint: string) => ({
  LANDO_USER_DATA_ROOT: join(directory, "lando_user_data_root"),
  LANDO_USER_CONF_ROOT: join(directory, "lando_user_conf_root"),
  LANDO_USER_CACHE_ROOT: join(directory, "lando_user_cache_root"),
  LANDO_SYSTEM_PLUGIN_ROOT: join(directory, "lando_system_plugin_root"),
  LANDO_SHELL_PROFILE: join(directory, "shell-profile"),
  GIT_CONFIG_GLOBAL: join(directory, "gitconfig"),
  XDG_CONFIG_HOME: join(directory, "xdg"),
  LANDO_PROVIDER: "podman",
  LANDO_CONFIG__default_provider_id: "podman",
  LANDO_CONFIG__TELEMETRY__ENABLED: "0",
  LANDO_TEST_PODMAN_SOCKET: endpoint,
  DOCKER_HOST: `unix://${endpoint}`,
  LANDO_TEST_DOCKER_SOCKET: undefined,
  LANDO_TEST_WINDOWS_DOCKER_SOCKET: undefined,
  BUN_BE_BUN: undefined,
  LANDO_DISALLOW_BUN_BE_BUN_REENTRY: undefined,
});

interface RetirementFinding {
  readonly target: string;
  readonly reason: string;
}

interface RetirementOutcome {
  readonly removed: readonly string[];
  readonly retained: readonly RetirementFinding[];
  readonly failed: readonly TempRootRetirementError[];
}

export interface RetirementResult {
  readonly removed: readonly string[];
  readonly retained: readonly RetirementFinding[];
  readonly failed: readonly (RetirementFinding & { readonly _tag: string; readonly remediation: string })[];
}

export interface TempRootRetirement {
  readonly directory: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly endpoint: string;
  readonly command: readonly [string, ...string[]];
  /** CLI retries set this so unexpected files beside the roots fail closed. */
  readonly requireOnlyRecognizedContents?: boolean;
}

interface RetirementDependencies {
  readonly runCli?: (input: ProcessSpawnOptions) => Promise<ProcessResult>;
  readonly engineApi?: EngineHttpApi;
}

const Envelope = Schema.fromJsonString(CommandResultEnvelope);
const PURGE = "uninstall --purge";

const failedWith = (error: TempRootRetirementError): RetirementOutcome => ({
  removed: [],
  retained: [],
  failed: [error],
});

/** A socket variable may name the endpoint as a path or a `unix://` URL; both are the same engine. */
const socketPath = (value: string): string =>
  value.startsWith("unix://") ? value.slice("unix://".length) : value;

interface TempRootDirectoryBinding {
  readonly recognizedEntries: ReadonlySet<string>;
  readonly allowedEntries: ReadonlySet<string>;
}

const firstPathSegment = (path: string): string | undefined => {
  const segment = path.split(sep)[0];
  return segment === "" || segment === "." || segment === ".." ? undefined : segment;
};

const tempRootDirectoryBinding = (input: TempRootRetirement): TempRootDirectoryBinding => {
  const recognizedEntries = new Set<string>([TEMP_ROOT_DIRECTORY_MARKER, ...STANDARD_TEMP_ROOT_ENTRIES]);
  for (const key of TEST_ROOT_ENV_KEYS) {
    const value = input.env[key];
    if (value === undefined || !isAbsolute(value)) continue;
    const segment = firstPathSegment(relative(resolve(input.directory), resolve(value)));
    if (segment !== undefined) recognizedEntries.add(segment);
  }
  return {
    recognizedEntries,
    allowedEntries: new Set([...recognizedEntries, ...TEMP_ROOT_AUXILIARY_ENTRIES]),
  };
};

const isSameOrAncestor = (directory: string, path: string): boolean => {
  const child = relative(directory, path);
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
};

const canonicalIfPresent = async (path: string | undefined): Promise<string | undefined> => {
  if (path === undefined || path.trim() === "" || !isAbsolute(path)) return undefined;
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
};

const hasRecognizedTempRootEntry = async (
  directory: string,
  entries: readonly string[],
  binding: TempRootDirectoryBinding,
): Promise<boolean> => {
  for (const entry of entries) {
    if (!binding.recognizedEntries.has(entry)) continue;
    const path = join(directory, entry);
    try {
      if (entry === TEMP_ROOT_DIRECTORY_MARKER) {
        if (
          (await lstat(path)).isFile() &&
          (await readFile(path, "utf8")) === TEMP_ROOT_DIRECTORY_MARKER_CONTENT
        )
          return true;
      } else if ((await stat(path)).isDirectory()) return true;
    } catch {
      // A broken or unreadable candidate does not prove ownership.
    }
  }
  return false;
};

const unsafeTempRootDirectoryReason = async (
  input: TempRootRetirement,
  directory: string,
  binding: TempRootDirectoryBinding,
  phase: "before-purge" | "before-removal",
): Promise<string | undefined> => {
  let entries: string[];
  try {
    if (!(await stat(directory)).isDirectory()) return "the path is not a directory";
    entries = await readdir(directory);
  } catch (cause) {
    return `the directory cannot be inspected (${cause instanceof Error ? cause.message : String(cause)})`;
  }
  if (directory === parse(directory).root) return "the path is a filesystem root";
  const homes = await Promise.all(
    [homedir(), process.env.HOME, process.env.USERPROFILE, input.env.HOME, input.env.USERPROFILE].map(
      canonicalIfPresent,
    ),
  );
  if (homes.some((home) => home !== undefined && sameRealpath(directory, home)))
    return "the path is a home directory";
  const cwd = await canonicalIfPresent(process.cwd());
  if (cwd !== undefined && isSameOrAncestor(directory, cwd))
    return "the path is the current working directory or one of its ancestors";
  if (entries.includes(".git")) return "the path is a Git repository or worktree";
  if (input.requireOnlyRecognizedContents === true) {
    const unexpected = entries.filter((entry) => !binding.allowedEntries.has(entry)).sort();
    if (unexpected.length > 0) return `the directory contains unexpected entries (${unexpected.join(", ")})`;
  }
  if (phase === "before-purge" && !(await hasRecognizedTempRootEntry(directory, entries, binding))) {
    return "the directory contains neither a recognized Lando temp root nor a valid temp-root marker";
  }
  return undefined;
};

const bindOwnedRoot = Effect.fnUntraced(function* (input: TempRootRetirement) {
  const { endpoint } = input;
  const providerId = input.env.LANDO_PROVIDER ?? "podman";
  const dockerHost = `unix://${endpoint}`;
  const fail = (message: string) => retirementError(input.directory, message);
  const endpointBindings = {
    LANDO_TEST_PODMAN_SOCKET: endpoint,
    LANDO_TEST_DOCKER_SOCKET: dockerHost,
    LANDO_TEST_WINDOWS_DOCKER_SOCKET: dockerHost,
    DOCKER_HOST: dockerHost,
  };
  if (
    !isAbsolute(endpoint) ||
    (providerId !== "podman" && providerId !== "docker") ||
    (providerId === "podman"
      ? input.env.LANDO_TEST_PODMAN_SOCKET !== endpoint
      : input.env.DOCKER_HOST !== dockerHost) ||
    Object.keys(endpointBindings).some((key) => {
      const value = input.env[key];
      return value !== undefined && socketPath(value) !== endpoint;
    })
  ) {
    return yield* fail(
      "Retirement endpoint does not match the explicit provider endpoint in the owned environment.",
    );
  }

  if (input.directory.trim() === "" || !isAbsolute(input.directory)) {
    return yield* fail("Refusing to retire an unsafe temporary directory: the path must be absolute.");
  }
  const canonical = (path: string) => canonicalMissingAppRoot(path).pipe(retirementFailures(input.directory));
  const directory = yield* canonical(input.directory);
  const directoryBinding = tempRootDirectoryBinding(input);
  const unsafeReason = yield* Effect.tryPromise({
    try: () => unsafeTempRootDirectoryReason(input, directory, directoryBinding, "before-purge"),
    catch: (cause) => retirementError(input.directory, cause),
  });
  if (unsafeReason !== undefined) {
    return yield* fail(`Refusing to retire an unsafe temporary directory: ${unsafeReason}.`);
  }
  const ownedPath = Effect.fnUntraced(function* (key: string, value: string | undefined) {
    if (value === undefined || !isAbsolute(value))
      return yield* fail(`${key} must be inside the owned temporary directory.`);
    const path = yield* canonical(value);
    const child = relative(directory, path);
    if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
      return yield* fail(`${key} must be inside the owned temporary directory.`);
    }
    return path;
  });
  const [dataRoot, confRoot, cacheRoot, systemPluginRoot] = yield* Effect.all([
    ownedPath("LANDO_USER_DATA_ROOT", input.env.LANDO_USER_DATA_ROOT),
    ownedPath("LANDO_USER_CONF_ROOT", input.env.LANDO_USER_CONF_ROOT),
    ownedPath("LANDO_USER_CACHE_ROOT", input.env.LANDO_USER_CACHE_ROOT),
    ownedPath("LANDO_SYSTEM_PLUGIN_ROOT", input.env.LANDO_SYSTEM_PLUGIN_ROOT),
  ]);
  const shellProfile = yield* ownedPath("LANDO_SHELL_PROFILE", join(directory, "shell-profile"));
  const store = yield* artifactBuildStoreKey(cacheRoot).pipe(retirementFailures(input.directory));
  const env = Object.fromEntries(
    Object.entries({
      ...input.env,
      ...endpointBindings,
      LANDO_USER_DATA_ROOT: dataRoot,
      LANDO_USER_CONF_ROOT: confRoot,
      LANDO_USER_CACHE_ROOT: cacheRoot,
      LANDO_SYSTEM_PLUGIN_ROOT: systemPluginRoot,
      LANDO_SHELL_PROFILE: shellProfile,
      GIT_CONFIG_GLOBAL: join(directory, "gitconfig"),
      XDG_CONFIG_HOME: join(directory, "xdg"),
      BUN_BE_BUN: undefined,
      LANDO_DISALLOW_BUN_BE_BUN_REENTRY: undefined,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return { directory, env, endpoint, providerId, dataRoot, store, directoryBinding } as const;
});

const resourceScope = (
  binding: Effect.Success<ReturnType<typeof bindOwnedRoot>>,
  engineApi?: EngineHttpApi,
) => {
  const { providerId, env, endpoint, dataRoot, store } = binding;
  const context = { providerId, env, remediation: "Check the live test provider endpoint." };
  const api =
    engineApi ??
    (providerId === "docker"
      ? makeDockerApiClient({ host: endpoint, transport: { kind: "socket" } }, context)
      : makePodmanApiClient(endpoint, context));
  return { api, context, dataRoot, store };
};

export const bindTempRootObservation = Effect.fnUntraced(function* (input: TempRootRetirement) {
  const scope = resourceScope(yield* bindOwnedRoot(input));
  return Effect.all(rootResourceLists(scope), { concurrency: "unbounded" }).pipe(
    Effect.timeout("30 seconds"),
  );
});

const retireTempRootsEffect = Effect.fnUntraced(function* (
  input: TempRootRetirement,
  dependencies: RetirementDependencies = {},
) {
  const binding = yield* Effect.result(bindOwnedRoot(input));
  if (binding._tag === "Failure") return failedWith(binding.failure);
  const { directory, env } = binding.success;
  const [cmd, ...prefix] = input.command;
  const options = {
    cmd,
    args: [...prefix, "uninstall", "--purge", "--yes", "--format=json"],
    cwd: directory,
    env,
    replaceEnv: true,
    capture: true,
    timeoutMs: 120_000,
  } satisfies ProcessSpawnOptions;
  const runner = dependencies.runCli;
  const purge = yield* Effect.result(
    runner === undefined
      ? processRunner.run(options).pipe(retirementFailures(PURGE))
      : Effect.tryPromise({ try: () => runner(options), catch: (cause) => retirementError(PURGE, cause) }),
  );
  if (purge._tag === "Failure") return failedWith(purge.failure);
  const { exitCode, stdout, stderr } = purge.success;
  const envelope = Option.getOrUndefined(
    Schema.decodeUnknownOption(Envelope)(stdout.trim().split("\n").at(-1)),
  );
  if (exitCode !== 0 || envelope?.ok !== true) {
    const detail =
      exitCode === 0 && envelope === undefined
        ? "Expected a successful uninstall JSON result."
        : `Exit ${exitCode}.`;
    const output = (stdout.trim() || stderr.trim()).slice(-4096);
    return failedWith(retirementError(PURGE, `${detail} ${output}`));
  }

  // Purge can remove the Lando roots. Verify with the identity bound before it ran.
  const verified = yield* verifyRootResourcesAbsent(resourceScope(binding.success, dependencies.engineApi));
  if (verified.retained.length > 0 || verified.failed.length > 0) return { removed: [], ...verified };
  const unsafeReason = yield* Effect.result(
    Effect.tryPromise({
      try: () =>
        unsafeTempRootDirectoryReason(input, directory, binding.success.directoryBinding, "before-removal"),
      catch: (cause) => retirementError(input.directory, cause),
    }),
  );
  if (unsafeReason._tag === "Failure") return failedWith(unsafeReason.failure);
  if (unsafeReason.success !== undefined) {
    return failedWith(
      retirementError(
        input.directory,
        `Refusing to retire an unsafe temporary directory: ${unsafeReason.success}.`,
      ),
    );
  }
  const removal = yield* Effect.result(
    Effect.tryPromise({
      try: () => rm(directory, { recursive: true, force: true }),
      catch: (cause) => retirementError(input.directory, cause),
    }),
  );
  return removal._tag === "Failure"
    ? failedWith(removal.failure)
    : ({ removed: [directory], retained: [], failed: [] } satisfies RetirementOutcome);
});

const retirementReport = (outcome: RetirementOutcome): RetirementResult => ({
  ...outcome,
  failed: outcome.failed.map(({ target, message, _tag, remediation }) => ({
    target,
    reason: message,
    _tag,
    remediation,
  })),
});

export const retireTempRoots = (input: TempRootRetirement, dependencies?: RetirementDependencies) =>
  Effect.runPromise(retireTempRootsEffect(input, dependencies)).then(retirementReport);
