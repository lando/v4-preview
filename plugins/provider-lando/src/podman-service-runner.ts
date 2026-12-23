import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  isManagedPodmanLaunchStage,
  isManagedPodmanSocketArg,
  managedPodmanChildEnv,
  managedPodmanScopeArgv,
  managedPodmanScopeLauncherEnv,
} from "@lando/container-runtime/podman/managed-invocation";
import {
  type ManagedRuntimeDirPreparation,
  prepareManagedRuntimeDir,
} from "@lando/container-runtime/podman/managed-runtime-dir";
import { readProcessDescendant } from "@lando/container-runtime/podman/managed-status-io";
import { redactDetails, standaloneSecretsRedactor } from "@lando/container-runtime/redact";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { PodmanServiceSpec } from "./podman-service-args.ts";
import { isXdgRuntimeDirFailure } from "./rootless-preflight.ts";

const hostSecretsRedactor = () => standaloneSecretsRedactor({ ...process.env });

export { type PodmanServiceSpec, buildPodmanServiceArgs } from "./podman-service-args.ts";

const launchRemediation =
  "The Lando runtime service failed to launch. Run `lando doctor` to inspect the runtime, then rerun the command; run `lando setup` if the runtime is not installed.";
const serviceLogName = "service.log";
const serviceLogTailBytes = 4096;
const serviceLogTailLines = 40;

export const podmanServiceLogPath = (socketPath: string): string =>
  `${dirname(socketPath)}/${serviceLogName}`;

const tailServiceLog = (content: string): string => {
  const bytesTail = content.slice(Math.max(0, content.length - serviceLogTailBytes));
  const lines = bytesTail.split(/\r?\n/u);
  return lines.length > serviceLogTailLines ? lines.slice(-serviceLogTailLines).join("\n") : bytesTail;
};

export const readPodmanServiceLogTail = (socketPath: string): Effect.Effect<string | undefined> =>
  Effect.tryPromise({
    try: async () => {
      const tail = tailServiceLog(await readFile(podmanServiceLogPath(socketPath), "utf8"));
      return tail.length === 0 ? undefined : tail;
    },
    catch: () => undefined,
  }).pipe(Effect.catch((tail) => Effect.succeed(tail)));

const readPodmanServiceLogTailSync = (socketPath: string): string | undefined => {
  try {
    const tail = tailServiceLog(readFileSync(podmanServiceLogPath(socketPath), "utf8"));
    return tail.length === 0 ? undefined : tail;
  } catch {
    return undefined;
  }
};

const stderrFromCause = (cause: unknown): string | undefined => {
  if (typeof cause !== "object" || cause === null || !("stderr" in cause)) return undefined;
  const stderr = cause.stderr;
  return typeof stderr === "string" ? stderr : undefined;
};

export class RuntimeLaunchError extends ProviderUnavailableError {
  constructor(message: string, cause?: unknown, stderr?: string) {
    const runtimeDirFailure = isXdgRuntimeDirFailure(cause) ? cause : undefined;
    const failureDetails = runtimeDirFailure?.details;
    const launchStderr = stderr ?? stderrFromCause(cause);
    super({
      providerId: "lando",
      operation: "setup",
      message,
      remediation: runtimeDirFailure?.remediation ?? launchRemediation,
      cause,
      details: redactDetails(
        {
          ...(failureDetails ?? {}),
          ...(launchStderr === undefined ? {} : { stderr: launchStderr }),
        },
        hostSecretsRedactor(),
      ),
    });
  }

  /**
   * ProviderUnavailableError is an Effect Schema TaggedError whose fields are
   * schema-owned/readonly, so expose stderr by reading the stored details bag
   * instead of mutating the instance after super().
   */
  get stderr(): string | undefined {
    if (typeof this.details !== "object" || this.details === null || !("stderr" in this.details)) {
      return undefined;
    }
    const stderr = this.details.stderr;
    return typeof stderr === "string" ? stderr : undefined;
  }
}

/** Launch the service inside a delegated `systemd-run --user --scope` so containers get cgroups. */
export interface PodmanServiceScope {
  /** Absolute host `systemd-run`. */
  readonly systemdRun: string;
  /** The user's real runtime dir, where the user manager listens on `systemd/private`. */
  readonly userRuntimeDir: string;
}

export interface PodmanServiceRunner {
  readonly launch: (
    spec: PodmanServiceSpec,
    scope?: PodmanServiceScope,
    /** The base resolution ensure already chose; preparation must not resolve another base. */
    resolvedPrivateRuntimeDir?: ManagedRuntimeDirPreparation,
  ) => Effect.Effect<number, RuntimeLaunchError>;
  readonly isAlive: (pid: number) => Effect.Effect<boolean>;
  readonly isServiceProcess?: (pid: number, spec: PodmanServiceSpec) => Effect.Effect<boolean>;
  readonly isDescendant?: (pid: number, ancestor: number) => Effect.Effect<boolean | undefined>;
  readonly findMatchingServicePids?: (spec: PodmanServiceSpec) => Effect.Effect<ReadonlyArray<number>>;
  readonly findManagedServicePids?: (spec: PodmanServiceSpec) => Effect.Effect<ReadonlyArray<number>>;
  readonly terminate: (pid: number) => Effect.Effect<void>;
  readonly waitForExit?: (pid: number) => Effect.Effect<number>;
}

export interface PodmanServiceLaunchOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: number;
  readonly stderr: number;
  readonly detached: true;
  readonly cwd?: string;
}

export interface PodmanServiceProcess {
  readonly pid: number;
  readonly unref?: () => void;
  readonly exited?: Promise<number>;
}

export type PodmanServiceSpawn = (
  argv: ReadonlyArray<string>,
  options: PodmanServiceLaunchOptions,
) => PodmanServiceProcess;

const defaultPodmanServiceSpawn: PodmanServiceSpawn = (argv, options) =>
  Bun.spawn([...argv], { ...options, windowsHide: true });

/** systemd major version from `systemd-run --version`; launch-time only, never on routine commands. */
export type SystemdVersionReader = (systemdRun: string) => Effect.Effect<number | undefined>;

const SYSTEMD_EXPAND_ENVIRONMENT_VERSION = 254;

const defaultSystemdVersion: SystemdVersionReader = (systemdRun) =>
  Effect.tryPromise({
    try: async () => {
      const proc = Bun.spawn([systemdRun, "--version"], { env: {}, stdout: "pipe", stderr: "ignore" });
      const text = await new Response(proc.stdout).text();
      await proc.exited;
      const version = /^systemd (\d+)/u.exec(text)?.[1];
      return version === undefined ? undefined : Number(version);
    },
    catch: () => undefined,
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch(() => Effect.succeed(undefined)),
  );

const readProcessArgv = (pid: number): Effect.Effect<ReadonlyArray<string>> =>
  Effect.tryPromise({
    try: async () => {
      const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
      return raw.split("\0").filter((part) => part.length > 0);
    },
    catch: () => [],
  }).pipe(Effect.catch((argv) => Effect.succeed(argv)));

const argvFlagValue = (argv: ReadonlyArray<string>, flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  if (index < 0 || index + 1 >= argv.length) return undefined;
  return argv[index + 1];
};

const isPodmanSystemServiceArgv = (argv: ReadonlyArray<string>): boolean => {
  const systemIndex = argv.indexOf("system");
  return systemIndex >= 0 && argv[systemIndex + 1] === "service";
};

export const isManagedPodmanServiceArgv = (argv: ReadonlyArray<string>, spec: PodmanServiceSpec): boolean => {
  if (argv[0] !== spec.command || !isPodmanSystemServiceArgv(argv)) return false;

  const expectedArgv = [spec.command, ...spec.args];
  const root = argvFlagValue(argv, "--root");
  const runroot = argvFlagValue(argv, "--runroot");
  const config = argvFlagValue(argv, "--config");
  if (
    root !== argvFlagValue(expectedArgv, "--root") ||
    runroot !== argvFlagValue(expectedArgv, "--runroot") ||
    config !== argvFlagValue(expectedArgv, "--config")
  ) {
    return false;
  }

  const socketBind = argv.at(-1);
  return socketBind !== undefined && isManagedPodmanSocketArg(socketBind, spec.socketPath);
};

const listProcPids = (): Effect.Effect<ReadonlyArray<number>> =>
  Effect.tryPromise({
    try: async () => {
      const entries = await readdir("/proc");
      return entries.filter((entry) => /^\d+$/u.test(entry)).map((entry) => Number(entry));
    },
    catch: () => [] as number[],
  }).pipe(Effect.catch(() => Effect.succeed([] as number[])));

const isServiceLaunchStage = (argv: ReadonlyArray<string>, spec: PodmanServiceSpec): boolean =>
  isManagedPodmanLaunchStage(argv, [spec.command, ...spec.args], spec.env?.XDG_RUNTIME_DIR, spec.socketPath);

const findMatchingServicePidsOnHost = Effect.fnUntraced(function* (
  spec: PodmanServiceSpec,
): Effect.fn.Return<ReadonlyArray<number>> {
  const pids = yield* listProcPids();
  const matching: number[] = [];
  for (const pid of pids) {
    const argv = yield* readProcessArgv(pid);
    if (isServiceLaunchStage(argv, spec)) matching.push(pid);
  }
  return matching;
});

const findManagedPodmanServicePidsOnHost = Effect.fnUntraced(function* (
  spec: PodmanServiceSpec,
): Effect.fn.Return<ReadonlyArray<number>> {
  const pids = yield* listProcPids();
  const matching: number[] = [];
  for (const pid of pids) {
    const argv = yield* readProcessArgv(pid);
    if (isManagedPodmanServiceArgv(argv, spec)) matching.push(pid);
  }
  return matching;
});

export const makeSystemPodmanServiceRunner = (
  spawn: PodmanServiceSpawn = defaultPodmanServiceSpawn,
  prepare: (
    runtimeDir: string,
    resolved: ManagedRuntimeDirPreparation,
  ) => Effect.Effect<string, ProviderUnavailableError> = (runtimeDir, resolved) =>
    prepareManagedRuntimeDir(runtimeDir, {}, resolved),
  systemdVersion: SystemdVersionReader = defaultSystemdVersion,
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): PodmanServiceRunner => {
  const exits = new Map<number, Promise<number>>();
  return {
    launch: Effect.fn("ProviderLando.launchPodmanService")(function* (
      spec: PodmanServiceSpec,
      scope?: PodmanServiceScope,
      resolvedPrivateRuntimeDir?: ManagedRuntimeDirPreparation,
    ) {
      const runRoot = argvFlagValue(spec.args, "--runroot");
      const preparation = resolvedPrivateRuntimeDir ?? {
        privateRuntimeDir: spec.env?.XDG_RUNTIME_DIR,
      };
      const privateRuntimeDir =
        runRoot === undefined
          ? undefined
          : yield* prepare(dirname(runRoot), preparation).pipe(
              mapFailures((cause) => new RuntimeLaunchError(cause.message, cause)),
            );
      const childEnv = managedPodmanChildEnv(
        {
          ...spec.env,
          ...(privateRuntimeDir === undefined ? {} : { XDG_RUNTIME_DIR: privateRuntimeDir }),
        },
        hostEnv,
      );
      const podmanArgv = [spec.command, ...spec.args];
      const launch =
        scope === undefined
          ? { argv: podmanArgv, env: childEnv }
          : privateRuntimeDir === undefined
            ? yield* Effect.fail(
                new RuntimeLaunchError(
                  "A delegated runtime launch needs the managed private runtime directory.",
                ),
              )
            : {
                argv: managedPodmanScopeArgv(
                  {
                    systemdRun: scope.systemdRun,
                    expandEnvironmentFlag:
                      ((yield* systemdVersion(scope.systemdRun)) ?? 0) >= SYSTEMD_EXPAND_ENVIRONMENT_VERSION,
                    privateRuntimeDir,
                  },
                  podmanArgv,
                ),
                env: managedPodmanScopeLauncherEnv(childEnv, scope.userRuntimeDir),
              };
      return yield* Effect.try({
        try: () => {
          const logPath = podmanServiceLogPath(spec.socketPath);
          mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
          if (spec.cwd !== undefined) mkdirSync(spec.cwd, { recursive: true, mode: 0o700 });
          const logFile = openSync(logPath, "w", 0o644);
          const proc = (() => {
            try {
              return spawn(launch.argv, {
                env: launch.env,
                stdout: logFile,
                stderr: logFile,
                detached: true,
                ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
              });
            } finally {
              closeSync(logFile);
            }
          })();
          proc.unref?.();
          if (proc.exited !== undefined) exits.set(proc.pid, proc.exited);
          return proc.pid;
        },
        catch: (cause) =>
          cause instanceof RuntimeLaunchError
            ? cause
            : new RuntimeLaunchError(
                "Failed to launch the Lando runtime service.",
                cause,
                readPodmanServiceLogTailSync(spec.socketPath),
              ),
      });
    }),
    waitForExit: (pid) =>
      Effect.suspend(() => {
        const exited = exits.get(pid);
        return exited === undefined
          ? Effect.never
          : Effect.promise(() => exited).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  exits.delete(pid);
                }),
              ),
            );
      }),
    isDescendant: readProcessDescendant,
    isAlive: (pid) =>
      Effect.sync(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      }),
    isServiceProcess: (pid, spec) =>
      readProcessArgv(pid).pipe(Effect.map((argv) => isServiceLaunchStage(argv, spec))),
    findMatchingServicePids: findMatchingServicePidsOnHost,
    findManagedServicePids: findManagedPodmanServicePidsOnHost,
    terminate: (pid) =>
      Effect.sync(() => {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          return;
        }
      }),
  };
};
