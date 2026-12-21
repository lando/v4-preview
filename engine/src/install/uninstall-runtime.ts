import { execFile } from "node:child_process";
import { access, lstat, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import {
  managedPodmanChildEnv,
  managedPodmanGlobalArgs,
  managedPodmanOverlayEnv,
  withoutPodmanRedirectsDefined,
} from "@lando/container-runtime/podman/managed-invocation";
import type { ManagedRuntimeDirSeams } from "@lando/container-runtime/podman/managed-runtime-base";
import { prepareLaunchedManagedRuntimeDir } from "@lando/container-runtime/podman/managed-runtime-dir";
import { managedStoragePlacement } from "@lando/container-runtime/podman/managed-storage-placement";
import { makeLandoPaths, normalizeHostPlatform, runtimeLayoutPaths } from "@lando/paths";
import { ProviderUnavailableError, isErrnoCode } from "@lando/sdk/errors";
import { Effect, Result } from "effect";

import {
  type ManagedProviderMachineClassification,
  type ManagedProviderMachineInspection,
  classifyManagedProviderMachine,
  inspectManagedProviderMachine,
} from "../runtime/managed-provider-machine.ts";
import { relocatedStorageErrorForPlacement } from "./relocated-storage-refusal.ts";
import { UninstallResourceCleanupError, uninstallCleanupFailure } from "./uninstall-cleanup-error.ts";

export type RuntimeExec = (
  file: string,
  args: readonly string[],
  options: {
    readonly timeout: number;
    readonly env?: NodeJS.ProcessEnv;
  },
) => Promise<{ readonly stdout: string }>;

type ManagedUninstallSpawn = "linux" | "connection";

export type UninstallRuntime = {
  readonly cmd: string;
  readonly providerId: string;
  readonly argsPrefix: readonly string[];
  /**
   * Managed overlay only (persisted launch identity shape). Never a process.env
   * spread. Linux spawns compose this through managedPodmanChildEnv; connection
   * spawns use redirect denial only (no Linux config overlay).
   */
  readonly env?: Readonly<Record<string, string>>;
  readonly runtimeDir?: string;
  readonly managedSpawn: ManagedUninstallSpawn;
  /** Credential-free endpoint name reported for this managed runtime. */
  readonly endpoint: string;
  /** Last observed managed machine state; absent for the Linux runtime. */
  readonly machineState?: "running" | "stopped" | "unknown";
};

export type UninstallRuntimeSeams = {
  readonly prepareRuntimeDir?: (
    runtimeDir: string,
    seams?: ManagedRuntimeDirSeams,
  ) => Effect.Effect<string, unknown>;
  readonly runtimeDirSeams?: ManagedRuntimeDirSeams;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
};

export const defaultRuntimeExec: RuntimeExec = promisify(execFile);

const managedOverlayFor = (
  paths: ReturnType<typeof runtimeLayoutPaths>,
  hostEnv: Readonly<Record<string, string | undefined>>,
  privateRuntimeDir?: string,
): Readonly<Record<string, string>> =>
  managedPodmanOverlayEnv({
    runtimeConfigDir: paths.runtimeConfigDir,
    runtimeBinDir: paths.runtimeBinDir,
    ...(hostEnv.PATH === undefined ? {} : { hostPath: hostEnv.PATH }),
    ...(privateRuntimeDir === undefined ? {} : { privateRuntimeDir }),
  });

const spawnEnvForRuntime = (
  runtime: UninstallRuntime,
  seams: UninstallRuntimeSeams,
): NodeJS.ProcessEnv | undefined => {
  const hostEnv = seams.hostEnv ?? process.env;
  // Machine connections must not receive the Linux XDG/config overlay.
  if (runtime.managedSpawn === "connection") {
    return { ...withoutPodmanRedirectsDefined(hostEnv) };
  }
  if (runtime.env === undefined) return undefined;
  return { ...managedPodmanChildEnv(runtime.env, hostEnv) };
};

const MISSING_LINUX_PODMAN_MESSAGE =
  "Cannot inspect existing managed runtime storage because its Podman binary is missing; preserve storage and state.";

export const MANAGED_VERSION_PROBE_TIMEOUT_MS = 15_000;

const firstNonEmptyLine = (text: unknown): string | undefined =>
  typeof text === "string" ? text.match(/\S[^\r\n]*/u)?.[0].trim() : undefined;

export const formatRuntimeProbeCause = (cause: unknown, timeoutMs: number): string => {
  if (typeof cause === "object" && cause !== null) {
    const signal =
      "signal" in cause && typeof cause.signal === "string" && cause.signal.length > 0
        ? cause.signal
        : undefined;
    if (("killed" in cause && cause.killed === true) || isErrnoCode(cause, "ETIMEDOUT")) {
      return `timed out after ${timeoutMs} ms (${signal ?? "SIGTERM"})`;
    }
    const detail =
      firstNonEmptyLine("stderr" in cause ? cause.stderr : undefined) ??
      firstNonEmptyLine("stdout" in cause ? cause.stdout : undefined);
    if (signal !== undefined) {
      return detail === undefined
        ? `terminated by signal ${signal}`
        : `terminated by signal ${signal}: ${detail}`;
    }
    if ("code" in cause) {
      if (typeof cause.code === "number") {
        return detail === undefined ? `exited ${cause.code}` : `exited ${cause.code}: ${detail}`;
      }
      if (typeof cause.code === "string" && cause.code.length > 0) {
        return `spawn failed (${cause.code})`;
      }
    }
  }
  return (cause instanceof Error ? cause.message : String(cause)).trim() || "unknown error";
};

export type ManagedDirState =
  | { readonly kind: "absent" }
  | { readonly kind: "empty" }
  | { readonly kind: "non-empty" }
  | { readonly kind: "uninspectable"; readonly cause?: unknown };

export const inspectManagedDirState = async (dirPath: string): Promise<ManagedDirState> => {
  let linkInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    linkInfo = await lstat(dirPath);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return { kind: "absent" };
    return { kind: "uninspectable", cause };
  }
  // Follow symlinks to real directories (e.g. runtime or storage moved to another disk),
  // while treating broken symlinks and non-directories as uninspectable rather than absent.
  let dirInfo = linkInfo;
  if (linkInfo.isSymbolicLink()) {
    try {
      dirInfo = await stat(dirPath);
    } catch (cause) {
      return { kind: "uninspectable", cause };
    }
  }
  if (!dirInfo.isDirectory()) return { kind: "uninspectable" };
  try {
    const entries = await readdir(dirPath);
    return entries.length === 0 ? { kind: "empty" } : { kind: "non-empty" };
  } catch (cause) {
    return { kind: "uninspectable", cause };
  }
};

const prepareManagedLinuxRuntime = async (
  runtime: UninstallRuntime,
  seams: UninstallRuntimeSeams = {},
): Promise<UninstallRuntime> => {
  if (runtime.managedSpawn !== "linux" || runtime.runtimeDir === undefined) return runtime;
  const prepare = seams.prepareRuntimeDir ?? prepareLaunchedManagedRuntimeDir;
  const hostEnv = seams.hostEnv ?? process.env;
  const prepared = await Effect.runPromise(
    Effect.result(
      prepare(runtime.runtimeDir, {
        env: hostEnv,
        ...(seams.runtimeDirSeams ?? {}),
        providerId: runtime.providerId,
      }),
    ),
  );
  if (Result.isFailure(prepared)) {
    const detail =
      prepared.failure instanceof ProviderUnavailableError
        ? prepared.failure.remediation
        : "ensure a usable /run/user/$(id -u) or XDG_RUNTIME_DIR, then retry.";
    throw uninstallCleanupFailure(
      `Cannot prepare the private runtime directory for ${runtime.cmd}; ${detail}`,
      prepared.failure,
    );
  }
  const paths = runtimeLayoutPaths(dirname(runtime.runtimeDir));
  return {
    ...runtime,
    env: managedOverlayFor(paths, hostEnv, prepared.success),
  };
};

/**
 * Connection paths call exec synchronously so callers that gate on the
 * first probe still observe the call before the next microtask.
 */
export const runUninstallRuntime = async (
  exec: RuntimeExec,
  runtime: UninstallRuntime,
  request: {
    readonly args: readonly string[];
    readonly timeout?: number;
    /** Last async step after runtime preparation and immediately before each exec. */
    readonly beforeExec?: () => Promise<void>;
  },
  seams: UninstallRuntimeSeams = {},
): Promise<{ readonly stdout: string }> => {
  const run = (ready: UninstallRuntime): Promise<{ readonly stdout: string }> => {
    const env = spawnEnvForRuntime(ready, seams);
    return exec(ready.cmd, [...ready.argsPrefix, ...request.args], {
      timeout: request.timeout ?? 5_000,
      ...(env === undefined ? {} : { env }),
    });
  };
  if (runtime.managedSpawn === "linux" && runtime.runtimeDir !== undefined) {
    await access(runtime.runtimeDir);
    await access(runtime.cmd);
    const ready = await prepareManagedLinuxRuntime(runtime, seams);
    if (request.beforeExec !== undefined) await request.beforeExec();
    return run(ready);
  }
  if (request.beforeExec !== undefined) await request.beforeExec();
  return run(runtime);
};

export const probeManagedProviderMachine = async (input: {
  readonly runtime: UninstallRuntime;
  readonly machine: ManagedProviderMachineClassification;
  readonly exec: RuntimeExec;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}): Promise<ManagedProviderMachineInspection | undefined> => {
  const probeTimeoutMs = input.timeoutMs ?? 5_000;
  return inspectManagedProviderMachine(input.machine, async (args) => {
    try {
      const { stdout } = await input.exec(input.runtime.cmd, args, {
        timeout: probeTimeoutMs,
        env: { ...withoutPodmanRedirectsDefined(input.hostEnv) },
      });
      return { exitCode: 0, stdout, stderr: "" };
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && typeof cause.code === "number") {
        const stderr = "stderr" in cause && typeof cause.stderr === "string" ? cause.stderr : cause.message;
        return { exitCode: cause.code, stderr };
      }
      throw cause;
    }
  });
};

export const uninstallRuntimes = (
  userDataRoot: string,
  platform: NodeJS.Platform,
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): readonly UninstallRuntime[] => {
  const paths = makeLandoPaths({ userDataRoot });
  const managedSpawn: ManagedUninstallSpawn = platform === "linux" ? "linux" : "connection";
  const managedBase = {
    cmd: join(paths.runtimeBinDir, platform === "win32" ? "podman.exe" : "podman"),
    providerId: "lando" as const,
    managedSpawn,
  };
  return [
    managedSpawn === "linux"
      ? {
          ...managedBase,
          runtimeDir: paths.runtimeDir,
          endpoint: paths.providerSocketPath,
          argsPrefix: managedPodmanGlobalArgs({
            runtimeStorageDir: paths.runtimeStorageDir,
            runtimeRunDir: paths.runtimeRunDir,
            runtimeConfigDir: paths.runtimeConfigDir,
            runtimeBinDir: paths.runtimeBinDir,
          }),
          // Overlay without private dir; runUninstallRuntime prepares XDG_RUNTIME_DIR.
          env: managedOverlayFor(paths, hostEnv),
        }
      : {
          ...managedBase,
          endpoint: platform === "win32" ? "\\\\.\\pipe\\podman-lando" : paths.providerSocketPath,
          argsPrefix: ["--connection", "lando-root"],
        },
  ];
};

export const availableUninstallRuntimes = async (input: {
  readonly userDataRoot: string;
  readonly platform: NodeJS.Platform;
  readonly exec: RuntimeExec;
  readonly seams?: UninstallRuntimeSeams;
}): Promise<readonly UninstallRuntime[]> => {
  const seams = input.seams ?? {};
  const hostEnv = seams.hostEnv ?? process.env;
  const paths = makeLandoPaths({ userDataRoot: input.userDataRoot });
  const available: UninstallRuntime[] = [];
  for (const runtime of uninstallRuntimes(input.userDataRoot, input.platform, hostEnv)) {
    if (runtime.managedSpawn === "connection") {
      const machine = classifyManagedProviderMachine(
        input.userDataRoot,
        undefined,
        normalizeHostPlatform({ platform: input.platform }),
      );
      let probeTimeoutMs = 5_000;
      try {
        const inspected = await probeManagedProviderMachine({
          runtime,
          machine,
          exec: input.exec,
          hostEnv,
          timeoutMs: probeTimeoutMs,
        });
        if (inspected === undefined) continue;
        probeTimeoutMs = MANAGED_VERSION_PROBE_TIMEOUT_MS;
        await runUninstallRuntime(
          input.exec,
          runtime,
          { args: ["--version"], timeout: probeTimeoutMs },
          seams,
        );
        available.push({ ...runtime, machineState: inspected.state });
      } catch (cause) {
        if (isErrnoCode(cause, "ENOENT")) {
          if (machine.ownership === "absent") continue;
          throw uninstallCleanupFailure(
            input.platform === "win32"
              ? "Cannot inspect the recorded Windows managed machine because its Podman binary is missing; preserve its machine and state."
              : "Cannot inspect the recorded macOS managed machine because its Podman binary is missing; preserve its machine and state.",
            cause,
          );
        }
        if (cause instanceof UninstallResourceCleanupError) throw cause;
        throw uninstallCleanupFailure(
          `Cannot query installed runtime ${runtime.cmd} (${formatRuntimeProbeCause(cause, probeTimeoutMs)}); preserve runtime storage and retry.`,
          cause,
        );
      }
      continue;
    }

    const runtimeDir = runtime.runtimeDir ?? paths.runtimeDir;
    const placement = await managedStoragePlacement({ runtimeDir });
    const relocated = relocatedStorageErrorForPlacement({
      runtimeDir,
      userDataRoot: input.userDataRoot,
      placement,
    });
    if (relocated !== undefined) throw relocated;
    switch (placement.runtime.kind) {
      case "absent":
      case "dangling":
        continue;
      case "unresolved":
        throw uninstallCleanupFailure(
          `Cannot inspect managed runtime directory ${runtimeDir}; preserve storage and state.`,
          placement.runtime.cause,
        );
      case "directory":
        break;
      case "symlink":
        throw new Error("relocated runtime link must be rejected before placement use");
      default: {
        const exhaustive: never = placement.runtime;
        throw exhaustive;
      }
    }
    switch (placement.storage.kind) {
      case "absent":
      case "dangling":
        continue;
      case "unresolved":
        throw uninstallCleanupFailure(
          "Cannot inspect managed runtime storage; preserve storage and state.",
          placement.storage.cause,
        );
      case "directory":
        break;
      case "symlink":
        throw new Error("relocated storage link must be rejected before placement use");
      default: {
        const exhaustive: never = placement.storage;
        throw exhaustive;
      }
    }

    const storageState = await inspectManagedDirState(paths.runtimeStorageDir);
    if (storageState.kind === "absent" || storageState.kind === "empty") continue;
    if (storageState.kind === "uninspectable") {
      throw uninstallCleanupFailure(
        "Cannot inspect managed runtime storage; preserve storage and state.",
        storageState.cause,
      );
    }

    try {
      await access(runtime.cmd);
    } catch (cause) {
      if (isErrnoCode(cause, "ENOENT")) {
        throw uninstallCleanupFailure(MISSING_LINUX_PODMAN_MESSAGE, cause);
      }
      throw uninstallCleanupFailure(
        `Cannot access managed runtime binary ${runtime.cmd}; preserve storage and state.`,
        cause,
      );
    }

    const prepared = await prepareManagedLinuxRuntime(runtime, seams);
    const env = spawnEnvForRuntime(prepared, seams);
    try {
      await input.exec(prepared.cmd, [...prepared.argsPrefix, "--version"], {
        timeout: MANAGED_VERSION_PROBE_TIMEOUT_MS,
        ...(env === undefined ? {} : { env }),
      });
    } catch (cause) {
      if (isErrnoCode(cause, "ENOENT")) {
        throw uninstallCleanupFailure(MISSING_LINUX_PODMAN_MESSAGE, cause);
      }
      throw uninstallCleanupFailure(
        `Cannot query installed runtime ${prepared.cmd} (${formatRuntimeProbeCause(cause, MANAGED_VERSION_PROBE_TIMEOUT_MS)}); preserve runtime storage and retry.`,
        cause,
      );
    }
    available.push(prepared);
  }
  return available;
};
