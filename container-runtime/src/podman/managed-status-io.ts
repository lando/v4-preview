import { access, readFile, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { ProviderUnavailableError, isErrnoCode } from "@lando/sdk/errors";
import { type HostPlatform, hostPlatformFamily } from "@lando/sdk/schema";
import type { ProcessRunner, ProviderStatus } from "@lando/sdk/services";
import type { Context } from "effect";
import { Effect } from "effect";
import { withoutPodmanRedirectsDefined } from "./managed-invocation.ts";
import {
  MANAGED_RUNTIME_BUNDLE_MARKER,
  type ManagedProcess,
  classifyManagedRuntime,
  managedProcessPids,
  parseManagedMachineState,
} from "./managed-status.ts";
import type { RuntimeShutdownReceipt } from "./runtime-shutdown.ts";

export const readLinuxBootId = (): Effect.Effect<string, unknown> =>
  Effect.tryPromise({
    try: () => readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    catch: (cause) => cause,
  }).pipe(
    Effect.map((value) => value.trim()),
    Effect.filterOrFail(
      (value) => value.length > 0,
      () => new TypeError("Linux boot id is empty."),
    ),
  );

const isAbsent = (error: unknown): boolean =>
  error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH");

const isPathAbsent = (error: unknown): boolean =>
  isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR");

export type ManagedBundleInstall =
  | { readonly installed: true; readonly version: string }
  | { readonly installed: false };

export type ManagedLinuxBundleInstall = ManagedBundleInstall;

/** Read the trimmed bundle version marker; missing/blank returns `undefined`, other I/O errors rethrow. */
export const readManagedBundleMarker = async (runtimeBinDir: string): Promise<string | undefined> => {
  try {
    const trimmed = (await readFile(join(runtimeBinDir, MANAGED_RUNTIME_BUNDLE_MARKER), "utf8")).trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch (error) {
    if (isPathAbsent(error)) return undefined;
    throw error;
  }
};

const WINDOWS_BUNDLE_HELPERS = ["gvproxy.exe", "win-sshproxy.exe"] as const;

/** Check required bundle entrypoints for `platform`; missing paths return `false`, other I/O errors rethrow. */
export const hasManagedBundleEntrypoints = async (
  runtimeBinDir: string,
  platform: HostPlatform,
  podmanBin?: string,
): Promise<boolean> => {
  if (hostPlatformFamily(platform) === "win32") {
    const paths = [
      podmanBin ?? join(runtimeBinDir, "podman.exe"),
      ...WINDOWS_BUNDLE_HELPERS.map((name) => join(runtimeBinDir, name)),
    ];
    for (const path of paths) {
      try {
        await access(path);
      } catch (error) {
        if (isPathAbsent(error)) return false;
        throw error;
      }
    }
    return true;
  }
  try {
    const info = await stat(podmanBin ?? join(runtimeBinDir, "podman"));
    return info.isFile() && (info.mode & 0o111) !== 0;
  } catch (error) {
    if (isPathAbsent(error)) return false;
    throw error;
  }
};

/** Inspect whether the managed runtime bundle is installed for `platform` (marker + entrypoints). */
export const readManagedBundleInstall = async (
  runtimeBinDir: string,
  platform: HostPlatform,
  podmanBin?: string,
): Promise<ManagedBundleInstall> => {
  const version = await readManagedBundleMarker(runtimeBinDir);
  if (version === undefined) return { installed: false };
  if (!(await hasManagedBundleEntrypoints(runtimeBinDir, platform, podmanBin))) return { installed: false };
  return { installed: true, version };
};

export const readManagedLinuxBundleInstall = (
  runtimeBinDir: string,
  podmanBin?: string,
): Promise<ManagedLinuxBundleInstall> => readManagedBundleInstall(runtimeBinDir, "linux", podmanBin);

const readOptional = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isAbsent(error)) return undefined;
    throw error;
  }
};

export const readManagedProcesses = async (procRoot = "/proc"): Promise<ReadonlyArray<ManagedProcess>> => {
  const processes: ManagedProcess[] = [];
  const uid = process.getuid?.();
  const entries = await readdir(procRoot);
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const root = join(procRoot, entry);
    try {
      const status = await readFile(join(root, "status"), "utf8");
      const owner = status.match(/^Uid:\s+(\d+)/mu)?.[1];
      const parent = status.match(/^PPid:\s+(\d+)/mu)?.[1];
      if (owner === undefined || parent === undefined || uid === undefined)
        throw new TypeError("Unreadable process identity");
      if (Number(owner) !== uid || /^State:\s+Z/mu.test(status)) continue;
      // `status` and `cmdline` stay readable for the user's non-dumpable
      // processes (systemd --user, ssh-agent), unlike `environ` and `ns/*`.
      const argv = (await readFile(join(root, "cmdline"), "utf8")).split("\0").filter(Boolean);
      processes.push({ pid: Number(entry), parentPid: Number(parent), argv });
    } catch (error) {
      if (!isAbsent(error)) throw error;
    }
  }
  return processes;
};

export interface ManagedStatusPaths {
  readonly runtimeBinDir: string;
  readonly providerSocketPath: string;
  readonly providerPidPath: string;
}

export const inspectManagedMachine = Effect.fn("ManagedRuntime.inspectMachine")(function* (input: {
  readonly runtimeBinDir: string;
  readonly platform: "darwin" | "win32";
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly runner: Pick<Context.Service.Shape<typeof ProcessRunner>, "run">;
}) {
  const response = yield* input.runner.run({
    cmd: join(input.runtimeBinDir, input.platform === "win32" ? "podman.exe" : "podman"),
    args: ["machine", "inspect", "lando"],
    env: withoutPodmanRedirectsDefined(input.env),
    replaceEnv: true,
    timeoutMs: 1500,
  });
  if (response.exitCode !== 0)
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId: "lando",
        operation: "inspect",
        message: "The Lando machine could not be inspected.",
        remediation:
          "Restore access to the installed managed Podman tooling and inspect the Lando machine before retrying.",
      }),
    );
  const state = parseManagedMachineState(response.stdout);
  if (state instanceof ProviderUnavailableError) return yield* Effect.fail(state);
  return state;
});

export const inspectSilentManagedRuntime = (
  paths: ManagedStatusPaths,
  receipt: Effect.Effect<RuntimeShutdownReceipt | null | undefined, unknown> = Effect.succeed(undefined),
): Effect.Effect<ProviderStatus, ProviderUnavailableError> =>
  Effect.tryPromise({
    try: async () => {
      const processes = await readManagedProcesses();
      const rawPid = await readOptional(paths.providerPidPath);
      const runtimeBinDirs = new Set([paths.runtimeBinDir]);
      try {
        runtimeBinDirs.add(await realpath(paths.runtimeBinDir));
      } catch (error) {
        if (!isAbsent(error)) throw error;
      }
      const livePids = managedProcessPids(processes, {
        socketPath: paths.providerSocketPath,
        runtimeBinDirs: [...runtimeBinDirs],
        recordedPid: rawPid !== undefined && /^\d+\s*$/u.test(rawPid) ? Number(rawPid.trim()) : undefined,
      });
      const bundle = await readManagedLinuxBundleInstall(paths.runtimeBinDir);
      return { state: "silent" as const, bundleInstalled: bundle.installed, livePids };
    },
    catch: (cause) =>
      new ProviderUnavailableError({
        providerId: "lando",
        operation: "getStatus",
        cause,
        message: "Managed runtime process evidence could not be read; runtime state is unknown.",
        remediation:
          "Restore read access to your processes in /proc and the managed runtime files, then rerun `lando doctor`.",
      }),
  }).pipe(
    Effect.flatMap((evidence) =>
      Effect.all({
        receipt: receipt.pipe(Effect.catch(() => Effect.succeed(undefined))),
        bootId: readLinuxBootId().pipe(Effect.catch(() => Effect.succeed(undefined))),
      }).pipe(Effect.map((proof) => classifyManagedRuntime({ ...evidence, ...proof }))),
    ),
    Effect.flatMap((status) =>
      status instanceof ProviderUnavailableError ? Effect.fail(status) : Effect.succeed(status),
    ),
  );

export const readProcessDescendant = (pid: number, ancestor: number): Effect.Effect<boolean | undefined> =>
  Effect.tryPromise({
    try: async () => {
      const visited = new Set<number>();
      let current = pid;
      while (current > 1 && !visited.has(current)) {
        if (current === ancestor) return true;
        visited.add(current);
        const status = await readFile(`/proc/${current}/status`, "utf8");
        const parent = status.match(/^PPid:\s+(\d+)/mu)?.[1];
        if (parent === undefined) return undefined;
        current = Number(parent);
      }
      return current <= 1 ? false : undefined;
    },
    catch: () => undefined,
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));
