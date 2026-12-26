import { existsSync, statSync } from "node:fs";
import { chmod, lstat, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PodmanApiClient } from "@lando/container-runtime/engine-api";
import { makePodmanApiClient as makeRuntimePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import {
  managedPodmanVersionProbeEnv,
  withoutPodmanRedirectsDefined,
} from "@lando/container-runtime/podman/managed-invocation";
import { parseManagedMachineState } from "@lando/container-runtime/podman/managed-status";
import {
  MINIMUM_PODMAN_VERSION,
  podmanVersionMeetsFloor,
} from "@lando/container-runtime/podman/version-floor";
import { redactDetails, redactString, standaloneSecretsRedactor } from "@lando/container-runtime/redact";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError, StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import {
  type HostPlatform,
  type HostPlatformFamily,
  type PortNumber,
  hostPlatformFamily,
} from "@lando/sdk/schema";
import type { HostChangeApplyError, ProviderError } from "@lando/sdk/services";
import {
  type ProgressEmitter,
  type TaskTreeController,
  makeTaskTree,
  withCurrentTaskDetail,
} from "@lando/sdk/task-progress";
import { storeErrorRemediation } from "@lando/state-store";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { Cause, Clock, Effect, Exit, Predicate, Result, Schema, Semaphore } from "effect";
import { rejectIntelMacHost } from "./host-support.ts";
import {
  buildManagedMachineInitArgs,
  buildManagedMachineTrustSyncArgs,
  resolveMachineTrustImport,
  windowsHyperVPrepRemediation,
} from "./machine-trust.ts";
import { managedRuntimePodmanArgv0 } from "./managed-runtime-service.ts";
import {
  RecordedMachineOwnership,
  providerStatePath,
  readExistingMachineOwnership,
  readSetupState,
  reportUnverifiedOwnership,
} from "./setup-machine-ownership.ts";

export { IntelMacUnsupportedError, isIntelMacHost } from "./host-support.ts";

import type { CatatonitPackage } from "./catatonit-pins.ts";
import { ensureManagedCatatonit } from "./catatonit-provision.ts";
import { ensureManagedNft } from "./nft-provision.ts";
import { providerContextForEnv } from "./provider-context.ts";
import { type ArtifactDownload, ProviderBundleChecksumError } from "./runtime-bundle.ts";
import { writeManagedRuntimeContainersConf } from "./runtime-config.ts";
import { installRuntimeBundle } from "./runtime-extract.ts";
import { prepareWindowsDockerCli } from "./windows-docker-cli.ts";
import { wslGuestSystemdScript } from "./windows-guest-systemd.ts";
import {
  WslUnresponsiveError,
  isUnexplainedWslExit,
  isWslTimeout,
  makeWslQueryRetry,
} from "./windows-wsl-calls.ts";

export { providerStatePath } from "./setup-machine-ownership.ts";

const hostSecretsRedactor = () => standaloneSecretsRedactor({ ...process.env });

const PROVIDER_ID = "lando";
const WINDOWS_MACHINE_HELPERS = ["gvproxy.exe", "win-sshproxy.exe"] as const;

export class PodmanNotInstalledError extends ProviderUnavailableError {
  constructor(cause?: unknown) {
    super({
      providerId: PROVIDER_ID,
      operation: "setup",
      message: "Podman is not installed or is not available on PATH.",
      remediation: `Install Podman >= ${MINIMUM_PODMAN_VERSION} and rerun \`lando setup\`.`,
      cause,
    });
  }
}

export type PodmanVersionSource = "cli" | "api-info";

export class PodmanVersionUnsupportedError extends ProviderUnavailableError {
  constructor(observedVersion: string, source: PodmanVersionSource, redactor = hostSecretsRedactor()) {
    super({
      providerId: PROVIDER_ID,
      operation: "setup",
      message: redactString(
        `Podman version "${observedVersion}" (reported by ${
          source === "cli" ? "`podman --version`" : "the Podman API"
        }) does not satisfy the required minimum ${MINIMUM_PODMAN_VERSION}.`,
        redactor,
      ),
      details: redactDetails({ observedVersion, source, minimumVersion: MINIMUM_PODMAN_VERSION }, redactor),
      remediation: `Install or select Podman >= ${MINIMUM_PODMAN_VERSION} and rerun \`lando setup\`.`,
    });
  }
}

const enforcePodmanVersionFloor = (
  observedVersion: string,
  source: PodmanVersionSource,
  redactor: ReturnType<typeof standaloneSecretsRedactor>,
): Effect.Effect<void, PodmanVersionUnsupportedError> =>
  podmanVersionMeetsFloor(observedVersion, MINIMUM_PODMAN_VERSION)
    ? Effect.void
    : Effect.fail(new PodmanVersionUnsupportedError(observedVersion, source, redactor));

export class PodmanSocketUnreachableError extends ProviderUnavailableError {
  constructor(cause?: unknown) {
    super({
      providerId: PROVIDER_ID,
      operation: "setup",
      message: "The Podman API socket is not reachable.",
      remediation: "Run `systemctl --user start podman.socket` and rerun `lando setup`.",
      cause,
    });
  }
}

export class PodmanMachinePrerequisiteError extends ProviderUnavailableError {
  constructor(cause?: unknown) {
    super({
      providerId: PROVIDER_ID,
      operation: "setup",
      message: "Podman machine prerequisites are not available on this macOS host.",
      remediation:
        "Enable Apple's virtualization framework support, install the required Podman machine helper components, then rerun `lando setup`.",
      cause,
    });
  }
}

export class WindowsMachinePrerequisiteError extends ProviderUnavailableError {
  constructor(cause?: unknown) {
    super({
      providerId: PROVIDER_ID,
      operation: "setup",
      message:
        "Windows virtualization prerequisites are not available. Hyper-V, WSL2, and Virtual Machine Platform are required.",
      remediation: windowsHyperVPrepRemediation(),
      cause,
    });
  }
}

export class WindowsMachineOsUnsupportedError extends ProviderUnavailableError {
  constructor() {
    super({
      providerId: PROVIDER_ID,
      operation: "upgrade",
      message: "Podman machine OS upgrade is not supported for WSL-backed Windows machines.",
      remediation:
        "Windows Podman machines run on WSL2, so their OS is managed by WSL; update it with `wsl --update` instead of `podman machine os upgrade`.",
    });
  }
}

import { sha256Hex } from "@lando/sdk/digest";
import { windowsPublishClaims } from "./windows-publish-claims.ts";

export interface PodmanCommandRunner {
  readonly version: Effect.Effect<string, ProviderUnavailableError>;
}

export type PodmanMachineStatus = "missing" | "stopped" | "running";

export interface PodmanMachineRunner {
  readonly inspect: Effect.Effect<PodmanMachineStatus, ProviderUnavailableError>;
  readonly createdAt?: Effect.Effect<string, ProviderUnavailableError>;
  readonly create: Effect.Effect<void, ProviderUnavailableError>;
  readonly syncTrust?: Effect.Effect<void, ProviderUnavailableError>;
  readonly activateApiSocket?: Effect.Effect<void, ProviderUnavailableError>;
  readonly verifyNativeInit?: Effect.Effect<void, ProviderUnavailableError>;
  readonly occupiedPublishPorts?: (
    ports: ReadonlyArray<number>,
  ) => Effect.Effect<ReadonlyArray<number>, ProviderUnavailableError>;
  readonly matchingPublishPorts?: (
    ports: ReadonlyArray<number>,
    addresses: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<number>, ProviderUnavailableError>;
  readonly publishedRuleSnapshot?: Effect.Effect<
    { readonly kernelBootId: string; readonly nftJson: string } | undefined,
    ProviderUnavailableError
  >;
  readonly deletePublishedRule?: (
    chain: string,
    handle: number,
  ) => Effect.Effect<void, ProviderUnavailableError>;
  readonly hostPortOwners?: (
    ports: ReadonlyArray<number>,
  ) => Effect.Effect<ReadonlyMap<number, "free" | "wslrelay" | "foreign">, ProviderUnavailableError>;
  readonly start: Effect.Effect<void, ProviderUnavailableError>;
  readonly stop: Effect.Effect<void, ProviderUnavailableError>;
  readonly upgrade: Effect.Effect<void, ProviderUnavailableError>;
  readonly teardown: Effect.Effect<void, ProviderUnavailableError>;
}

export interface RuntimeBundle {
  readonly version: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

export interface RuntimeBundleDownloader {
  readonly download: Effect.Effect<RuntimeBundle, ProviderUnavailableError>;
}

export interface SetupOptions {
  readonly endpointOwnership?: "managed" | "external";
  readonly podmanApi?: PodmanApiClient;
  readonly podmanCommand?: PodmanCommandRunner;
  readonly podmanMachine?: PodmanMachineRunner;
  readonly platform: HostPlatform;
  readonly arch?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly machineCreateEnv?: Readonly<Record<string, string | undefined>>;
  readonly socketPath?: string;
  readonly skipSocketProbe?: boolean;
  readonly runtimeBundleDownloader?: RuntimeBundleDownloader;
  readonly readinessCheck?: Effect.Effect<void, ProviderUnavailableError>;
  readonly managedRuntimeSetup?: (
    progress: RuntimeSetupProgress,
  ) => Effect.Effect<void, ProviderError | HostChangeApplyError | StateStoreError>;
  readonly smoke?: boolean;
  readonly nftArtifactDownload?: ArtifactDownload;
  readonly nftCacheDir?: string;
  readonly stateDir?: string;
  readonly runtimeBinDir?: string;
  readonly runtimeConfigDir?: string;
  readonly withRuntimeLock?: <A, E>(body: Effect.Effect<A, E>) => Effect.Effect<A, E | StateStoreError>;
  readonly _catatonitPackage?: CatatonitPackage;
  readonly eventService?: ProgressEmitter;
  // Test-only seam (never set in production): overrides the bundled-tooling existence check.
  readonly _machineToolingExists?: (podmanBin: string) => boolean;
  // Test-only seam (never set in production): overrides construction of the bundled machine runner.
  readonly _machineRunnerFactory?: (
    command: string,
    machineName: string,
    platform: HostPlatform,
  ) => PodmanMachineRunner;
}

export type RuntimeSetupPhase = "prerequisites" | "helpers" | "launch" | "readiness" | "smoke";

export interface RuntimeSetupProgress {
  readonly runtimeBundleVersion?: string;
  readonly run: <A, E>(phase: RuntimeSetupPhase, body: Effect.Effect<A, E>) => Effect.Effect<A, E>;
}

export interface SetupResult {
  readonly podmanVersion: string;
  readonly runtimeBundleVersion?: string;
  readonly runtimeBinDir?: string;
  readonly statePath?: string;
}

const verifyRecordedMachineOwnership = Effect.fnUntraced(function* (
  recorded: RecordedMachineOwnership | undefined,
  machine: PodmanMachineRunner,
): Effect.fn.Return<RecordedMachineOwnership | undefined, ProviderUnavailableError> {
  if (recorded?.createdByLando !== true || recorded.createdAt === undefined) return recorded;
  if ((yield* machine.inspect) === "missing") return { name: "lando", createdByLando: false };
  if (machine.createdAt === undefined) return { name: "lando", createdByLando: false };
  const actual = yield* machine.createdAt;
  return actual === recorded.createdAt ? recorded : { name: "lando" as const, createdByLando: false };
});

const createdMachineOwnership = Effect.fnUntraced(function* (
  machine: PodmanMachineRunner,
): Effect.fn.Return<RecordedMachineOwnership, ProviderUnavailableError> {
  const createdAt = machine.createdAt === undefined ? undefined : yield* machine.createdAt;
  return {
    name: "lando" as const,
    createdByLando: true,
    ...(createdAt === undefined ? {} : { createdAt }),
  };
});

export interface ManagedPodmanVersionProcess {
  readonly stdout: ReadableStream<Uint8Array> | number | null | undefined;
  readonly stderr: ReadableStream<Uint8Array> | number | null | undefined;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly kill: (signal?: number | NodeJS.Signals) => void;
}

const readText = (stream: ManagedPodmanVersionProcess["stdout"]) =>
  stream instanceof ReadableStream ? new Response(stream).text() : Promise.resolve("");

export type ManagedPodmanVersionSpawn = (
  argv: ReadonlyArray<string>,
  options: {
    readonly stderr: "pipe";
    readonly stdout: "pipe";
    readonly windowsHide: true;
    readonly env: Readonly<Record<string, string>>;
  },
) => ManagedPodmanVersionProcess;

const defaultPodmanVersionSpawn: ManagedPodmanVersionSpawn = (argv, options) =>
  Bun.spawn([...argv], {
    stderr: options.stderr,
    stdout: options.stdout,
    windowsHide: options.windowsHide,
    env: options.env,
  });

const runPodmanVersion = (
  command: string,
  env: Readonly<Record<string, string>>,
  spawn: ManagedPodmanVersionSpawn = defaultPodmanVersionSpawn,
): Effect.Effect<string, PodmanNotInstalledError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const proc = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            spawn([command, "--version"], {
              stderr: "pipe",
              stdout: "pipe",
              windowsHide: true,
              env,
            }),
          catch: (cause) => new PodmanNotInstalledError(cause),
        }),
        (spawned) =>
          Effect.tryPromise({
            try: async () => {
              if (spawned.exitCode === null) {
                try {
                  spawned.kill("SIGKILL");
                } catch {
                  // Process may have exited between the check and kill.
                }
              }
              await spawned.exited;
            },
            catch: () => undefined,
          }).pipe(Effect.ignore),
      );
      const [stdout, stderr, exitCode] = yield* Effect.tryPromise({
        try: () => Promise.all([readText(proc.stdout), readText(proc.stderr), proc.exited]),
        catch: (cause) => new PodmanNotInstalledError(cause),
      });
      if (exitCode !== 0) {
        return yield* Effect.fail(new PodmanNotInstalledError({ stderr, exitCode }));
      }
      return stdout.trim();
    }),
  );

export const makeSystemPodmanCommandRunner = (
  command = "podman",
  hostEnv?: Readonly<Record<string, string | undefined>>,
): PodmanCommandRunner => ({
  version: runPodmanVersion(command, managedMachineCliEnv(hostEnv)),
});

export const makeManagedLinuxPodmanCommandRunner = (
  command: string,
  runtimeBinDir: string,
  hostEnv?: Readonly<Record<string, string | undefined>>,
  spawn: ManagedPodmanVersionSpawn = defaultPodmanVersionSpawn,
): PodmanCommandRunner => ({
  version: Effect.scoped(
    Effect.gen(function* () {
      const effectiveHostEnv = hostEnv ?? process.env;
      const probeDir = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(tmpdir(), "lando-podman-version-")),
          catch: (cause) => new PodmanNotInstalledError(cause),
        }),
        (dir) =>
          Effect.tryPromise({
            try: () => rm(dir, { recursive: true, force: true }),
            catch: () => undefined,
          }).pipe(Effect.ignore),
      );
      yield* Effect.tryPromise({
        try: () => chmod(probeDir, 0o700),
        catch: (cause) => new PodmanNotInstalledError(cause),
      });
      return yield* runPodmanVersion(
        command,
        managedPodmanVersionProbeEnv(
          {
            probeDir,
            runtimeBinDir,
            ...(effectiveHostEnv.PATH === undefined ? {} : { hostPath: effectiveHostEnv.PATH }),
          },
          effectiveHostEnv,
        ),
        spawn,
      );
    }),
  ),
});

const WINDOWS_MACHINE_PREREQUISITE_FAILURE =
  /(?:hcs\/(?:error_not_supported|hcs_e_service_not_available)|(?:(?:virtualization|hyper-v|wsl2?|wslapi|virtual machine platform|hypervisor)(?:\s+(?:support|features?|prerequisites?))?[\s:=-]+(?:(?:is|are)[\s:=-]+)?(?:unavailable|disabled|missing|required|not[ -](?:enabled|installed|available|supported))|(?:unavailable|disabled|missing|required|not[ -](?:enabled|installed|available|supported))[\s:=-]+(?:virtualization|hyper-v|wsl2?|wslapi|virtual machine platform|hypervisor)))/iu;
const WINDOWS_MACHINE_CREATE_PREREQUISITE_FAILURE =
  /(?:wsl\s+import\s+of\s+guest\s+os\s+failed|wsl\s*2\s+requires\s+an?\s+update\s+to\s+its\s+kernel(?:\s+component)?)/iu;

const machineFailure = (
  operation: string,
  cause: unknown,
  platform: HostPlatform,
  redactor: ReturnType<typeof standaloneSecretsRedactor>,
): ProviderUnavailableError => {
  const family = hostPlatformFamily(platform);
  const output =
    typeof cause === "object" && cause !== null
      ? ["stdout" in cause ? cause.stdout : undefined, "stderr" in cause ? cause.stderr : undefined]
          .filter((value): value is string => typeof value === "string")
          .join("\n")
      : cause;
  const normalizedOutput = typeof output === "string" ? output.replaceAll("\0", "") : output;
  const diagnostics = typeof normalizedOutput === "string" ? normalizedOutput.trim() : "";
  if (family === "win32" && isWslTimeout(diagnostics)) return new WslUnresponsiveError(operation, cause);
  const missingHelper =
    family === "win32" && typeof normalizedOutput === "string"
      ? WINDOWS_MACHINE_HELPERS.find(
          (helper) =>
            normalizedOutput.toLowerCase().includes(helper) &&
            /not found|could not find|missing|no such/iu.test(normalizedOutput),
        )
      : undefined;
  if (missingHelper !== undefined) {
    return new ProviderUnavailableError({
      providerId: PROVIDER_ID,
      operation,
      message: `Podman machine ${operation} failed because required helper ${missingHelper} was not found.`,
      remediation:
        "Rerun `lando setup --provider=lando` to reinstall the managed Windows runtime bundle, then retry.",
      details: { helper: missingHelper },
    });
  }
  if (
    family === "win32" &&
    typeof normalizedOutput === "string" &&
    (WINDOWS_MACHINE_PREREQUISITE_FAILURE.test(normalizedOutput) ||
      (operation === "create" && WINDOWS_MACHINE_CREATE_PREREQUISITE_FAILURE.test(normalizedOutput)))
  ) {
    return new WindowsMachinePrerequisiteError(cause);
  }
  if (family === "win32" && isUnexplainedWslExit(diagnostics))
    return new WslUnresponsiveError(operation, cause);
  if (
    family === "darwin" &&
    typeof normalizedOutput === "string" &&
    /virtualization|vfkit|hypervisor|qemu|helper/i.test(normalizedOutput)
  ) {
    return new PodmanMachinePrerequisiteError(cause);
  }

  return new ProviderUnavailableError({
    providerId: PROVIDER_ID,
    operation,
    message:
      diagnostics.length === 0
        ? `Podman machine ${operation} failed.`
        : redactString(`Podman machine ${operation} failed.\nPodman output:\n${diagnostics}`, redactor),
    remediation: "Fix the Podman machine error and rerun `lando setup`.",
    cause,
  });
};

// Subprocess shape for injectable spawn seams (tests capture argv without a real Podman binary).
interface MachineProcess {
  readonly stdout: ReadableStream<Uint8Array> | number | null | undefined;
  readonly stderr: ReadableStream<Uint8Array> | number | null | undefined;
  readonly exited: Promise<number>;
  readonly kill?: () => void;
}

export type MachineSpawn = (argv: ReadonlyArray<string>) => MachineProcess;

export const managedMachineCliEnv = (
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string>> => withoutPodmanRedirectsDefined(hostEnv);

const makeDefaultMachineSpawn =
  (hostEnv?: Readonly<Record<string, string | undefined>>): MachineSpawn =>
  (argv) =>
    Bun.spawn([...argv], {
      stderr: "pipe",
      stdout: "pipe",
      windowsHide: true,
      env: managedMachineCliEnv(hostEnv),
    });

const readProcess = async (proc: MachineProcess) => {
  const stdoutStream = proc.stdout instanceof ReadableStream ? proc.stdout : null;
  const stderrStream = proc.stderr instanceof ReadableStream ? proc.stderr : null;
  const [stdout, stderr, exitCode] = await Promise.all([
    readText(stdoutStream),
    readText(stderrStream),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
};

const runMachineCommand = (
  spawn: MachineSpawn,
  command: string,
  args: ReadonlyArray<string>,
  operation: string,
  platform: HostPlatform,
  redactor: ReturnType<typeof standaloneSecretsRedactor>,
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const child = spawn([command, ...args]);
      signal.addEventListener("abort", () => child.kill?.(), { once: true });
      const result = await readProcess(child);
      if (result.exitCode !== 0) {
        throw result;
      }
      return result.stdout;
    },
    catch: (cause) => machineFailure(operation, cause, platform, redactor),
  });

const modifiedAt = (path: string): Effect.Effect<number | undefined> =>
  Effect.promise(() =>
    stat(path).then(
      ({ mtimeMs }) => mtimeMs,
      () => undefined,
    ),
  );

const podmanMachineJson = (stdout: string, operation: string) =>
  Effect.try({
    try: (): unknown => JSON.parse(stdout),
    catch: (cause) =>
      new ProviderUnavailableError({
        providerId: PROVIDER_ID,
        operation,
        message: "Podman returned invalid machine metadata.",
        remediation:
          "Check `podman machine info` and `podman machine inspect lando`, then rerun `lando setup`.",
        cause,
      }),
  });

const isWslMachineHost = (info: unknown): boolean => {
  if (typeof info !== "object" || info === null || !("Host" in info)) return false;
  const host = info.Host;
  return typeof host === "object" && host !== null && "VMType" in host && host.VMType === "wsl";
};

const isRootfulMachine = (info: unknown): boolean => {
  const machine = Array.isArray(info) ? info[0] : info;
  return typeof machine === "object" && machine !== null && "Rootful" in machine && machine.Rootful === true;
};
export const makeSystemPodmanMachineRunner = (
  command: string,
  machineName: string,
  platform: HostPlatform,
  spawnInput?: MachineSpawn,
  hostEnv?: Readonly<Record<string, string | undefined>>,
  /** Creating a machine downloads its OS image, so it needs the configured proxy. */
  createEnv = hostEnv,
): PodmanMachineRunner => {
  const spawn = spawnInput ?? makeDefaultMachineSpawn(hostEnv);
  const redactor = standaloneSecretsRedactor({ ...(hostEnv ?? process.env) });
  const run = (bin: string, args: ReadonlyArray<string>, operation: string) =>
    runMachineCommand(spawn, bin, args, operation, platform, redactor);
  /** A command that may change something: it runs once. */
  const runMachine = (args: ReadonlyArray<string>, operation: string) => run(command, args, operation);
  const family = hostPlatformFamily(platform);
  const retryDroppedCall = makeWslQueryRetry();
  /** Read-only commands, which can run again when WSL drops the call. */
  const query = (bin: string, args: ReadonlyArray<string>, operation: string) =>
    family === "win32" ? retryDroppedCall(operation, run(bin, args, operation)) : run(bin, args, operation);
  const queryMachine = (args: ReadonlyArray<string>, operation: string) => query(command, args, operation);
  const queryGuest = (args: ReadonlyArray<string>, operation: string) => query("wsl.exe", args, operation);
  const activateApiSocket = Effect.gen(function* () {
    const info = yield* queryMachine(["machine", "info", "--format", "json"], "activateApiSocket").pipe(
      Effect.flatMap((stdout) => podmanMachineJson(stdout, "activateApiSocket")),
    );
    if (!isWslMachineHost(info)) return;

    const inspected = yield* queryMachine(["machine", "inspect", machineName], "activateApiSocket").pipe(
      Effect.flatMap((stdout) => podmanMachineJson(stdout, "activateApiSocket")),
    );
    if (!isRootfulMachine(inspected)) return;

    yield* run(
      "wsl.exe",
      [
        "--distribution",
        `podman-${machineName}`,
        "--user",
        "root",
        "--exec",
        "sh",
        "-c",
        wslGuestSystemdScript("systemctl enable --now podman.socket"),
      ],
      "activateApiSocket",
    ).pipe(
      mapFailures((cause) =>
        cause instanceof WslUnresponsiveError
          ? cause
          : new ProviderUnavailableError({
              providerId: PROVIDER_ID,
              operation: "setup",
              message: "Could not activate the Lando Podman machine API socket.",
              remediation:
                "Check that the Lando-owned WSL Podman machine can start its systemd podman.socket, then rerun `lando setup`.",
              cause,
            }),
      ),
    );
  });

  const readPublishClaims = () =>
    queryGuest(
      ["--distribution", `podman-${machineName}`, "--user", "root", "--exec", "nft", "-j", "list", "ruleset"],
      "occupiedPublishPorts",
    ).pipe(
      Effect.flatMap((raw) =>
        Effect.try({
          try: () => windowsPublishClaims(raw),
          catch: (cause) =>
            new ProviderUnavailableError({
              providerId: PROVIDER_ID,
              operation: "occupiedPublishPorts",
              message: "Could not interpret the Lando Podman machine's published-port rules.",
              remediation: "Check guest nftables rules and retry. Lando will not reuse ambiguous ports.",
              cause,
            }),
        }),
      ),
    );

  const occupiedPublishPorts = (ports: ReadonlyArray<PortNumber>) =>
    Effect.gen(function* () {
      if (ports.length === 0) return [];
      const info = yield* queryMachine(["machine", "info", "--format", "json"], "occupiedPublishPorts").pipe(
        Effect.flatMap((stdout) => podmanMachineJson(stdout, "occupiedPublishPorts")),
      );
      if (!isWslMachineHost(info)) return [];
      const inspected = yield* queryMachine(["machine", "inspect", machineName], "occupiedPublishPorts").pipe(
        Effect.flatMap((stdout) => podmanMachineJson(stdout, "occupiedPublishPorts")),
      );
      const machine = Array.isArray(inspected) ? inspected[0] : inspected;
      const state =
        typeof machine === "object" && machine !== null && "State" in machine ? machine.State : undefined;
      if (typeof state !== "string" || !/running/i.test(state)) return [];
      const sockets = yield* queryGuest(
        ["--distribution", `podman-${machineName}`, "--user", "root", "--exec", "ss", "-H", "-ltn"],
        "occupiedPublishPorts",
      );
      const claims = yield* readPublishClaims();
      const candidates = new Set(ports);
      const occupied = new Set<PortNumber>();
      for (const line of sockets.split(/\r?\n/u)) {
        const address = line.trim().split(/\s+/u)[3];
        const port = Number(address?.slice((address?.lastIndexOf(":") ?? -1) + 1));
        if (Number.isInteger(port) && candidates.has(port)) occupied.add(port);
      }
      for (const port of claims.keys()) if (candidates.has(port)) occupied.add(port);
      return ports.filter((port) => occupied.has(port));
    }).pipe(
      mapFailures((cause) =>
        cause instanceof WslUnresponsiveError
          ? cause
          : new ProviderUnavailableError({
              providerId: PROVIDER_ID,
              operation: "occupiedPublishPorts",
              message: "Could not inspect published TCP ports in the Lando-owned Podman machine.",
              remediation: "Check guest `ss` and `nft` commands, then retry.",
              cause,
            }),
      ),
    );

  const matchingPublishPorts = Effect.fn("PodmanMachineRunner.matchingPublishPorts")(function* (
    ports: ReadonlyArray<PortNumber>,
    addresses: ReadonlyArray<string>,
  ) {
    if (ports.length === 0 || addresses.length === 0) return [];
    const info = yield* queryMachine(["machine", "info", "--format", "json"], "matchingPublishPorts").pipe(
      Effect.flatMap((stdout) => podmanMachineJson(stdout, "matchingPublishPorts")),
    );
    if (!isWslMachineHost(info)) return [];
    const claims = yield* readPublishClaims();
    const owned = new Set(addresses);
    return ports.filter((port) => {
      const targets = claims.get(port);
      return targets !== undefined && targets.size > 0 && [...targets].every((target) => owned.has(target));
    });
  });
  const hostPortOwners = Effect.fn("PodmanMachineRunner.hostPortOwners")(function* (
    ports: ReadonlyArray<number>,
  ) {
    if (ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) {
      return yield* Effect.fail(
        machineFailure("hostPortOwners", new Error("Invalid host port."), platform, redactor),
      );
    }
    if (ports.length === 0) return new Map<number, "free" | "wslrelay" | "foreign">();
    const script = `$ErrorActionPreference='Stop'; $ports=@(${ports.join(",")});
$expected=[IO.Path]::GetFullPath((Join-Path $env:ProgramFiles 'WSL/wslrelay.exe'));
$allListeners=@(Get-NetTCPConnection -State Listen -ErrorAction Stop |
  Where-Object { $_.LocalAddress -in @('127.0.0.1','0.0.0.0','::1','::') });
$rows=@(foreach($port in $ports) {
  $listeners=@($allListeners | Where-Object { $_.LocalPort -eq $port });
  $owner='free';
  if($listeners.Count -gt 0) {
    $owner='wslrelay';
    foreach($listener in $listeners) {
      $proc=Get-CimInstance Win32_Process -Filter ("ProcessId = " + $listener.OwningProcess);
      if($null -eq $proc -or [string]::IsNullOrWhiteSpace($proc.ExecutablePath) -or
         !([string]::Equals([IO.Path]::GetFullPath($proc.ExecutablePath),$expected,
          [StringComparison]::OrdinalIgnoreCase))) { $owner='foreign'; break }
    }
  }
  @{ port=$port; owner=$owner }
});
ConvertTo-Json -InputObject $rows -Compress`;
    const raw = yield* run(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      "hostPortOwners",
    );
    return yield* Effect.try({
      try: () => {
        const rows: unknown = JSON.parse(raw);
        if (!Array.isArray(rows) || rows.length !== ports.length)
          throw new Error("Incomplete host port probe.");
        const owners = new Map<number, "free" | "wslrelay" | "foreign">();
        for (const row of rows) {
          if (
            typeof row !== "object" ||
            row === null ||
            !("port" in row) ||
            !("owner" in row) ||
            typeof row.port !== "number" ||
            !ports.includes(row.port) ||
            (row.owner !== "free" && row.owner !== "wslrelay" && row.owner !== "foreign") ||
            owners.has(row.port)
          )
            throw new Error("Invalid host port owner result.");
          owners.set(row.port, row.owner);
        }
        return owners;
      },
      catch: (cause) => machineFailure("hostPortOwners", cause, platform, redactor),
    });
  });
  const publishedRuleSnapshot = Effect.gen(function* () {
    const info = yield* queryMachine(["machine", "info", "--format", "json"], "publishedRuleSnapshot").pipe(
      Effect.flatMap((stdout) => podmanMachineJson(stdout, "publishedRuleSnapshot")),
    );
    if (!isWslMachineHost(info)) return undefined;
    const [kernelBootId, nftJson] = yield* Effect.all([
      queryGuest(
        [
          "--distribution",
          `podman-${machineName}`,
          "--user",
          "root",
          "--exec",
          "cat",
          "/proc/sys/kernel/random/boot_id",
        ],
        "publishedRuleSnapshot",
      ),
      queryGuest(
        [
          "--distribution",
          `podman-${machineName}`,
          "--user",
          "root",
          "--exec",
          "nft",
          "-j",
          "list",
          "ruleset",
        ],
        "publishedRuleSnapshot",
      ),
    ]);
    const bootId = kernelBootId.trim();
    if (!/^[a-f0-9-]{36}$/iu.test(bootId)) {
      return yield* Effect.fail(
        machineFailure(
          "publishedRuleSnapshot",
          new Error("Guest kernel boot identity is invalid."),
          platform,
          redactor,
        ),
      );
    }
    return { kernelBootId: bootId, nftJson };
  });

  const deletePublishedRule = Effect.fn("PodmanMachineRunner.deletePublishedRule")(function* (
    chain: string,
    handle: number,
  ) {
    if (!/^nv_[a-f0-9]{8}_[a-zA-Z0-9_-]+_dnat$/u.test(chain) || !Number.isSafeInteger(handle) || handle < 1) {
      return yield* Effect.fail(
        machineFailure(
          "deletePublishedRule",
          new Error("Owned nft rule identity is invalid."),
          platform,
          redactor,
        ),
      );
    }
    yield* run(
      "wsl.exe",
      [
        "--distribution",
        `podman-${machineName}`,
        "--user",
        "root",
        "--exec",
        "nft",
        "delete",
        "rule",
        "inet",
        "netavark",
        chain,
        "handle",
        String(handle),
      ],
      "deletePublishedRule",
    );
  });
  let known: { readonly created: string; readonly configFile: string; readonly mtimeMs: number } | undefined;
  /**
   * Many plans in one command need this, so it is read once. Podman rewrites the machine's config file
   * when it creates the machine, so an untouched file proves the value still holds.
   */
  const createdAt = Semaphore.makeUnsafe(1).withPermits(1)(
    Effect.gen(function* () {
      if (known !== undefined && (yield* modifiedAt(known.configFile)) === known.mtimeMs)
        return known.created;
      known = undefined;
      const startedAt = yield* Clock.currentTimeMillis;
      const value = yield* queryMachine(["machine", "inspect", machineName], "createdAt").pipe(
        Effect.flatMap((stdout) => podmanMachineJson(stdout, "createdAt")),
      );
      const machine: unknown = Array.isArray(value) ? value[0] : value;
      const created = Predicate.isObject(machine) ? machine.Created : undefined;
      if (typeof created !== "string" || created.length === 0)
        return yield* Effect.fail(
          machineFailure(
            "createdAt",
            new Error("Podman machine creation identity is missing."),
            platform,
            redactor,
          ),
        );
      const configDir =
        Predicate.isObject(machine) && Predicate.isObject(machine.ConfigDir)
          ? machine.ConfigDir.Path
          : undefined;
      if (typeof configDir === "string") {
        const configFile = join(configDir, `${machineName}.json`);
        const mtimeMs = yield* modifiedAt(configFile);
        // A file written since the read began may already describe another machine.
        if (mtimeMs !== undefined && mtimeMs < startedAt) known = { created, configFile, mtimeMs };
      }
      return created;
    }),
  );
  return {
    verifyNativeInit: (family === "win32"
      ? queryGuest(
          [
            "--distribution",
            `podman-${machineName}`,
            "--user",
            "root",
            "--exec",
            "/usr/libexec/podman/catatonit",
            "--version",
          ],
          "verifyNativeInit",
        )
      : queryMachine(
          ["machine", "ssh", machineName, "/usr/libexec/podman/catatonit", "--version"],
          "verifyNativeInit",
        )
    ).pipe(Effect.asVoid),
    ...(family === "win32"
      ? {
          activateApiSocket,
          occupiedPublishPorts,
          matchingPublishPorts,
          publishedRuleSnapshot,
          deletePublishedRule,
          hostPortOwners,
        }
      : {}),
    createdAt,
    inspect: queryMachine(["machine", "inspect", machineName], "inspect").pipe(
      Effect.flatMap((stdout) => {
        const state = parseManagedMachineState(stdout);
        return state instanceof ProviderUnavailableError ? Effect.fail(state) : Effect.succeed(state);
      }),
      Effect.catch((cause) => {
        const raw = cause.cause;
        if (typeof raw !== "object" || raw === null) {
          return Effect.fail(cause);
        }
        const exitCode = "exitCode" in raw ? raw.exitCode : undefined;
        const stderr = "stderr" in raw && typeof raw.stderr === "string" ? raw.stderr : "";
        return exitCode === 125 && /not\s*(exist|found)|no such|cannot find/i.test(stderr)
          ? Effect.succeed("missing" as const)
          : Effect.fail(cause);
      }),
    ),
    create: runMachineCommand(
      spawnInput ?? makeDefaultMachineSpawn(createEnv),
      command,
      buildManagedMachineInitArgs(machineName, platform),
      "create",
      platform,
      redactor,
    ).pipe(Effect.asVoid),
    syncTrust: runMachine(buildManagedMachineTrustSyncArgs(machineName), "syncTrust").pipe(Effect.asVoid),
    start: runMachine(["machine", "start", "--update-connection=false", machineName], "start").pipe(
      Effect.asVoid,
    ),
    stop: runMachine(["machine", "stop", machineName], "stop").pipe(Effect.asVoid),
    upgrade:
      family === "win32"
        ? Effect.fail(new WindowsMachineOsUnsupportedError())
        : runMachine(["machine", "os", "upgrade", machineName], "upgrade").pipe(Effect.asVoid),
    teardown: runMachine(["machine", "rm", "--force", machineName], "teardown").pipe(Effect.asVoid),
  };
};

export const MANAGED_MACHINE_NAME = "lando";

const missingBundledMachineToolingError = (
  platform: HostPlatform,
  podmanBin?: string,
): ProviderUnavailableError =>
  new ProviderUnavailableError({
    providerId: PROVIDER_ID,
    operation: "setup",
    message: `The installed Lando runtime bundle does not provide Podman tooling for ${platform}.`,
    remediation:
      "Reinstall the managed runtime with `lando setup`; the bundled Podman tooling for this platform was not found in the runtime bundle.",
    ...(podmanBin === undefined ? {} : { details: { platform, podmanBin } }),
  });

const bundledPodmanLaunchError = (
  platform: HostPlatform,
  podmanBin: string,
  cause: PodmanNotInstalledError,
): ProviderUnavailableError =>
  new ProviderUnavailableError({
    providerId: PROVIDER_ID,
    operation: "setup",
    message: `The managed runtime bundle Podman executable at ${podmanBin} failed to launch.`,
    remediation:
      "Reinstall the managed runtime with `lando setup`; if the bundled executable still fails, report the managed runtime bundle failure.",
    details: { platform, podmanBin },
    cause: cause.cause ?? cause,
  });

const missingBundledMachineHelperError = (helper: string): ProviderUnavailableError =>
  new ProviderUnavailableError({
    providerId: PROVIDER_ID,
    operation: "setup",
    message: `The installed Lando runtime bundle is missing required Windows machine helper ${helper}.`,
    remediation:
      "Rerun `lando setup --provider=lando` to reinstall the managed Windows runtime bundle, then retry.",
    details: { helper },
  });

const defaultPodmanToolingExists =
  (platform: HostPlatform) =>
  (podmanBin: string): boolean => {
    if (hostPlatformFamily(platform) === "win32") return existsSync(podmanBin);
    try {
      const info = statSync(podmanBin);
      return info.isFile() && (info.mode & 0o111) !== 0;
    } catch {
      return false;
    }
  };

// Require bundled Podman on disk before spawn so failures use missingBundledMachineToolingError, not PodmanNotInstalledError.
const resolveSetupPodmanCommandRunner = (
  platform: HostPlatform,
  runtimeBinDir: string | undefined,
  toolingExists: (podmanBin: string) => boolean = defaultPodmanToolingExists(platform),
  hostEnv?: Readonly<Record<string, string | undefined>>,
): Effect.Effect<PodmanCommandRunner, ProviderUnavailableError> => {
  if (runtimeBinDir === undefined) {
    return Effect.succeed(makeSystemPodmanCommandRunner(undefined, hostEnv));
  }

  const podmanBin = managedRuntimePodmanArgv0(runtimeBinDir, platform);
  if (!toolingExists(podmanBin)) {
    return Effect.fail(missingBundledMachineToolingError(platform, podmanBin));
  }

  const runner =
    hostPlatformFamily(platform) === "linux"
      ? makeManagedLinuxPodmanCommandRunner(podmanBin, runtimeBinDir, hostEnv)
      : makeSystemPodmanCommandRunner(podmanBin, hostEnv);
  return Effect.succeed({
    version: runner.version.pipe(
      mapFailures((cause) => bundledPodmanLaunchError(platform, podmanBin, cause)),
    ),
  });
};

const resolveSetupMachineRunner = (
  platform: "darwin" | "win32",
  options: SetupOptions,
): Effect.Effect<PodmanMachineRunner, ProviderUnavailableError> => {
  if (options.podmanMachine !== undefined) return Effect.succeed(options.podmanMachine);

  const runtimeBinDir = options.runtimeBinDir;
  if (runtimeBinDir === undefined) return Effect.fail(missingBundledMachineToolingError(platform));

  const podmanBin = managedRuntimePodmanArgv0(runtimeBinDir, platform);
  const toolingExists = (options._machineToolingExists ?? existsSync)(podmanBin);
  if (!toolingExists) return Effect.fail(missingBundledMachineToolingError(platform, podmanBin));
  if (platform === "win32") {
    const normalizedRuntimeBinDir = runtimeBinDir.replace(/[\\/]+$/u, "");
    const missingHelper = WINDOWS_MACHINE_HELPERS.find(
      (helper) => !(options._machineToolingExists ?? existsSync)(`${normalizedRuntimeBinDir}/${helper}`),
    );
    if (missingHelper !== undefined) return Effect.fail(missingBundledMachineHelperError(missingHelper));
  }

  if (options._machineRunnerFactory !== undefined) {
    return Effect.succeed(options._machineRunnerFactory(podmanBin, MANAGED_MACHINE_NAME, platform));
  }
  return Effect.succeed(
    makeSystemPodmanMachineRunner(
      podmanBin,
      MANAGED_MACHINE_NAME,
      platform,
      undefined,
      options.env,
      options.machineCreateEnv ?? options.env,
    ),
  );
};

export const ensureMacOSPodmanMachine = Effect.fn("ProviderLando.ensureMacOSPodmanMachine")(function* (
  machine: PodmanMachineRunner,
  recordedOwnership?: RecordedMachineOwnership,
  onCreated: Effect.Effect<void, ProviderUnavailableError> = Effect.void,
): Effect.fn.Return<{ readonly createdByLando: boolean }, ProviderUnavailableError> {
  const status = yield* machine.inspect;
  if (status === "missing") {
    yield* machine.create;
    yield* onCreated;
    yield* machine.start;
    yield* machine.verifyNativeInit ?? Effect.void;
    return { createdByLando: true };
  }
  const trust =
    recordedOwnership === undefined
      ? resolveMachineTrustImport({ status })
      : resolveMachineTrustImport({ status, recordedOwnership });
  if (status === "running") {
    yield* machine.verifyNativeInit ?? Effect.void;
    return { createdByLando: false };
  }
  if (trust.kind === "import" && trust.mode === "manage") {
    yield* machine.syncTrust ?? Effect.void;
  }
  yield* machine.start;
  yield* machine.verifyNativeInit ?? Effect.void;
  return { createdByLando: false };
});

export const upgradeMacOSPodmanMachine = (
  machine: PodmanMachineRunner,
): Effect.Effect<void, ProviderUnavailableError> => machine.upgrade;

export const stopMacOSPodmanMachine = (
  machine: PodmanMachineRunner,
): Effect.Effect<void, ProviderUnavailableError> => machine.stop;

export const teardownMacOSPodmanMachine = (
  machine: PodmanMachineRunner,
): Effect.Effect<void, ProviderUnavailableError> => machine.teardown;

export const ensureWindowsPodmanMachine = Effect.fn("ProviderLando.ensureWindowsPodmanMachine")(function* (
  machine: PodmanMachineRunner,
  recordedOwnership?: RecordedMachineOwnership,
  onCreated: Effect.Effect<void, ProviderUnavailableError> = Effect.void,
): Effect.fn.Return<{ readonly createdByLando: boolean }, ProviderUnavailableError> {
  const status = yield* machine.inspect;
  if (status === "missing") {
    yield* machine.create;
    yield* onCreated;
    yield* machine.start;
    yield* machine.verifyNativeInit ?? Effect.void;
    return { createdByLando: true };
  }
  const trust =
    recordedOwnership === undefined
      ? resolveMachineTrustImport({ status })
      : resolveMachineTrustImport({ status, recordedOwnership });
  if (status === "running") {
    yield* machine.verifyNativeInit ?? Effect.void;
    return { createdByLando: false };
  }
  if (trust.kind === "import" && trust.mode === "manage") {
    yield* machine.syncTrust ?? Effect.void;
  }
  yield* machine.start;
  yield* machine.verifyNativeInit ?? Effect.void;
  return { createdByLando: false };
});

export const upgradeWindowsPodmanMachine = (
  machine: PodmanMachineRunner,
): Effect.Effect<void, ProviderUnavailableError> => machine.upgrade;

export const stopWindowsPodmanMachine = (
  machine: PodmanMachineRunner,
): Effect.Effect<void, ProviderUnavailableError> => machine.stop;

export const teardownWindowsPodmanMachine = (
  machine: PodmanMachineRunner,
): Effect.Effect<void, ProviderUnavailableError> => machine.teardown;

const parsePodmanVersion = (versionOutput: string): string => {
  const match = /\d+\.\d+\.\d+(?:[-+][\w.-]+)?/.exec(versionOutput);
  return match?.[0] ?? versionOutput;
};

const infoPodmanVersion = (info: unknown): string | undefined => {
  if (typeof info !== "object" || info === null) {
    return undefined;
  }

  const version = "version" in info ? info.version : undefined;
  if (typeof version === "object" && version !== null && "Version" in version) {
    const podmanVersion = version.Version;
    return typeof podmanVersion === "string" ? podmanVersion : undefined;
  }

  return undefined;
};

const normalizeSha256 = (checksum: string): string => checksum.replace(/^sha256:/u, "");

const verifyRuntimeBundle = (bundle: RuntimeBundle) =>
  Effect.try({
    try: () => {
      const actual = sha256Hex(bundle.bytes);
      const expected = normalizeSha256(bundle.sha256);
      if (actual !== expected) {
        throw new ProviderBundleChecksumError("The Lando runtime bundle checksum did not match.", {
          expected,
          actual,
        });
      }
      return bundle;
    },
    catch: (cause) =>
      cause instanceof ProviderBundleChecksumError
        ? cause
        : new ProviderBundleChecksumError("Failed to verify the Lando runtime bundle checksum.", cause),
  });

interface SetupState {
  readonly podmanVersion: string;
  readonly runtimeBundleVersion?: string;
  readonly runtimeBundleSha256?: string;
  readonly runtimeBinDir?: string;
  readonly socketPath?: string;
  readonly machine?: RecordedMachineOwnership;
}

export const persistSetupState = (
  stateDir: string,
  state: SetupState | { readonly machine: RecordedMachineOwnership },
  renameState: (from: string, to: string) => Promise<void> = rename,
) =>
  Effect.tryPromise({
    try: async () => {
      const statePath = providerStatePath(stateDir);
      const body = `${JSON.stringify(
        {
          ...state,
          ...(state.machine === undefined
            ? {}
            : { machine: Schema.encodeSync(RecordedMachineOwnership)(state.machine) }),
        },
        null,
        2,
      )}\n`;
      try {
        const info = await lstat(statePath);
        if (info.isFile() && (await readFile(statePath, "utf8")) === body) {
          if ((info.mode & 0o7777) !== 0o600) await chmod(statePath, 0o600);
          return statePath;
        }
      } catch (cause) {
        if (!isErrnoCode(cause, "ENOENT")) throw cause;
      }
      await writeFileAtomic(statePath, body, {
        mode: 0o600,
        ownerOnly: "best-effort",
        renameFile: renameState,
      });

      return statePath;
    },
    catch: (cause) =>
      new ProviderUnavailableError({
        providerId: PROVIDER_ID,
        operation: "setup",
        message: "Unable to write provider-lando setup state.",
        remediation: `Check permissions for ${stateDir} and rerun \`lando setup\`.`,
        cause,
      }),
  });

/**
 * Records a machine that an ordinary command made again, and keeps the rest of what setup saved.
 * Without usable saved state the machine is all there is to record.
 */
export const recordRecreatedMachine = Effect.fnUntraced(function* (
  stateDir: string,
  runner: PodmanMachineRunner,
): Effect.fn.Return<void, ProviderUnavailableError> {
  const saved = yield* readSetupState(stateDir);
  const machine = yield* createdMachineOwnership(runner);
  yield* persistSetupState(stateDir, { ...(Predicate.isObject(saved) ? saved : {}), machine });
});

const SETUP_PARENT_ID = "provider-setup";

interface SetupStep {
  readonly taskId: string;
  readonly label: string;
}

const buildSetupSteps = (family: HostPlatformFamily, options: SetupOptions): ReadonlyArray<SetupStep> => {
  const steps: SetupStep[] = [];
  if (options.endpointOwnership !== "external" && options.runtimeBundleDownloader !== undefined)
    steps.push({ taskId: "bundle", label: "Verify runtime bundle" });
  steps.push({ taskId: "podman", label: "Detect Podman" });
  // Linux helper preparation (nft, native init, containers.conf) runs here on the
  // direct path and inside the managed ensure path otherwise.
  const prepareHelpers =
    options.endpointOwnership !== "external" && family === "linux" && options.runtimeBinDir !== undefined;
  const helpersStep = { taskId: "helpers", label: "Prepare runtime helpers" };
  if (prepareHelpers && options.managedRuntimeSetup === undefined) steps.push(helpersStep);
  if (options.endpointOwnership !== "external" && (family === "darwin" || family === "win32"))
    steps.push({ taskId: "machine", label: "Ensure Podman machine" });
  if (options.skipSocketProbe !== true) steps.push({ taskId: "socket", label: "Probe Podman API" });
  if (options.endpointOwnership !== "external" && options.managedRuntimeSetup !== undefined) {
    if (family === "linux")
      steps.push({ taskId: "prerequisites", label: "Provision and preflight runtime prerequisites" });
    if (prepareHelpers) steps.push(helpersStep);
    steps.push({ taskId: "launch", label: "Launch managed runtime" });
    steps.push({ taskId: "readiness", label: "Verify managed runtime readiness" });
    if (options.smoke === true) steps.push({ taskId: "smoke", label: "Verify managed runtime operations" });
  }
  if (options.stateDir !== undefined) steps.push({ taskId: "state", label: "Persist setup state" });
  return steps;
};

const failureMessage = (cause: unknown): string =>
  cause instanceof ProviderUnavailableError || cause instanceof Error ? cause.message : String(cause);

const failureDetails = (
  cause: Cause.Cause<unknown>,
): { readonly summary: string; readonly remediation?: string } => {
  const failure = Cause.findErrorOption(cause);
  if (failure._tag === "Some") {
    return {
      summary: failureMessage(failure.value),
      ...(failure.value instanceof ProviderUnavailableError && failure.value.remediation !== undefined
        ? { remediation: failure.value.remediation }
        : {}),
    };
  }
  if (Cause.hasInterruptsOnly(cause)) return { summary: "Setup interrupted." };
  const defect = Result.getSuccess(Cause.findDefect(cause));
  return {
    summary: defect._tag === "Some" ? failureMessage(defect.value) : Cause.pretty(cause),
  };
};

const withStep = Effect.fnUntraced(function* <A, E>(
  tree: TaskTreeController,
  step: SetupStep,
  body: Effect.Effect<A, E>,
): Effect.fn.Return<A, E> {
  yield* tree.startTask(step.taskId);
  const result = yield* withCurrentTaskDetail(tree, step.taskId, body).pipe(
    Effect.onExit((exit) => {
      if (Exit.isSuccess(exit)) return Effect.void;
      const details = failureDetails(exit.cause);
      return tree.failTask(
        step.taskId,
        details.summary,
        details.remediation === undefined ? undefined : { remediation: details.remediation },
      );
    }),
  );
  yield* tree.completeTask(step.taskId, step.label);
  return result;
});

export const setupProviderLando = Effect.fn("ProviderLando.setup")(function* (
  options: SetupOptions,
): Effect.fn.Return<SetupResult, ProviderError | HostChangeApplyError> {
  const platform = options.platform;
  const family = hostPlatformFamily(platform);
  const arch = options.arch;
  yield* rejectIntelMacHost(platform, arch);
  const probesSocket = options.skipSocketProbe !== true;
  const steps = buildSetupSteps(family, options);
  const tree = makeTaskTree(options.eventService, {
    parentId: SETUP_PARENT_ID,
    label: "Setting up Lando runtime",
    children: steps.map((step) => ({ id: step.taskId, label: step.label })),
    mode: "list",
  });

  yield* tree.start;

  const bundleStep = steps.find((step) => step.taskId === "bundle");
  const podmanStep = steps.find((step) => step.taskId === "podman");
  const machineStep = steps.find((step) => step.taskId === "machine");
  const socketStep = steps.find((step) => step.taskId === "socket");
  const stateStep = steps.find((step) => step.taskId === "state");
  const directHelpersStep =
    options.managedRuntimeSetup === undefined ? steps.find((step) => step.taskId === "helpers") : undefined;

  if (podmanStep === undefined || (probesSocket && socketStep === undefined)) {
    return yield* Effect.die("internal: missing required setup steps");
  }

  const withInstallationLock = <A, E extends ProviderError | HostChangeApplyError | StateStoreError>(
    body: Effect.Effect<A, E>,
  ): Effect.Effect<A, ProviderUnavailableError | Exclude<E, StateStoreError>> => {
    // Map state-store failures raised by the locked body first, with their
    // real message and remediation, so the lock mapping below only ever
    // sees failures from acquiring the lock itself and cannot misreport a
    // body failure as lock contention.
    const guarded = body.pipe(
      mapFailures((cause): ProviderUnavailableError | Exclude<E, StateStoreError> =>
        cause instanceof StateStoreError
          ? new ProviderUnavailableError({
              providerId: "lando",
              operation: "setup",
              message: cause.message,
              remediation: storeErrorRemediation(cause, cause.remediation),
              cause,
            })
          : (cause as Exclude<E, StateStoreError>),
      ),
    );
    const locked =
      options.endpointOwnership === "external" ? guarded : (options.withRuntimeLock?.(guarded) ?? guarded);
    return locked.pipe(
      mapFailures((cause): ProviderUnavailableError | Exclude<E, StateStoreError> =>
        cause instanceof StateStoreError
          ? new ProviderUnavailableError({
              providerId: "lando",
              operation: "setup",
              message:
                cause.reason === "newer-version"
                  ? cause.message
                  : "Cannot acquire the managed runtime installation lock.",
              remediation: storeErrorRemediation(
                cause,
                "Wait for the other runtime setup to finish, then retry `lando setup`.",
              ),
              cause,
            })
          : (cause as Exclude<E, StateStoreError>),
      ),
    );
  };
  const result = yield* Effect.gen(function* () {
    const runtimeBinDir = options.endpointOwnership === "external" ? undefined : options.runtimeBinDir;
    const runtimeConfigDir = options.endpointOwnership === "external" ? undefined : options.runtimeConfigDir;
    let machineOwnership: RecordedMachineOwnership | undefined;
    const existingMachineOwnership =
      options.endpointOwnership === "external" ||
      options.stateDir === undefined ||
      (family !== "darwin" && family !== "win32")
        ? undefined
        : yield* readExistingMachineOwnership(options.stateDir);
    const bundle =
      bundleStep === undefined || options.runtimeBundleDownloader === undefined
        ? undefined
        : yield* withStep(
            tree,
            bundleStep,
            options.runtimeBundleDownloader.download.pipe(
              Effect.flatMap(verifyRuntimeBundle),
              Effect.tap((verified) =>
                runtimeBinDir === undefined
                  ? Effect.void
                  : installRuntimeBundle({
                      archiveBytes: verified.bytes,
                      version: verified.version,
                      runtimeBinDir,
                      platform,
                      arch: arch ?? process.arch,
                      ...(options._catatonitPackage === undefined
                        ? {}
                        : { nativeInitHelper: options._catatonitPackage }),
                    }).pipe(
                      Effect.andThen(
                        family === "win32"
                          ? prepareWindowsDockerCli(runtimeBinDir, platform, { repairExisting: true }).pipe(
                              Effect.asVoid,
                            )
                          : Effect.void,
                      ),
                    ),
              ),
            ),
          );

    if (runtimeBinDir !== undefined && runtimeConfigDir !== undefined && family !== "linux") {
      yield* writeManagedRuntimeContainersConf({
        runtimeBinDir,
        runtimeConfigDir,
        nativeInit: false,
      });
    }

    const socketPath = options.socketPath;
    const setupEnv = { ...(options.env ?? process.env) };
    const setupRedactor = standaloneSecretsRedactor(setupEnv);
    const setupCtx = { ...providerContextForEnv(setupEnv), redactor: setupRedactor };
    const api =
      options.podmanApi ??
      (socketPath === undefined ? undefined : makeRuntimePodmanApiClient(socketPath, setupCtx));
    const podmanVersionOutput = yield* withStep(
      tree,
      podmanStep,
      options.endpointOwnership === "external"
        ? api === undefined
          ? Effect.fail(new PodmanSocketUnreachableError({ socketPath }))
          : api.info.pipe(
              mapFailures((cause) => new PodmanSocketUnreachableError(cause)),
              Effect.map((value) => infoPodmanVersion(value) ?? "unknown"),
            )
        : (options.podmanCommand !== undefined
            ? options.podmanCommand.version
            : resolveSetupPodmanCommandRunner(
                platform,
                options.runtimeBinDir,
                options._machineToolingExists,
                options.env,
              ).pipe(Effect.flatMap((runner) => runner.version))
          ).pipe(
            Effect.tap((output) =>
              enforcePodmanVersionFloor(parsePodmanVersion(output), "cli", setupRedactor),
            ),
          ),
    );
    const detectedPodmanVersion = parsePodmanVersion(podmanVersionOutput);
    if (directHelpersStep !== undefined && runtimeBinDir !== undefined) {
      const nft =
        options.nftArtifactDownload === undefined
          ? Effect.void
          : ensureManagedNft({
              runtimeBinDir,
              download: options.nftArtifactDownload,
              cacheDir:
                options.nftCacheDir ??
                `${(options.stateDir ?? runtimeBinDir).replace(/\/+$/u, "")}/nft-downloads`,
              platform,
              arch: arch ?? process.arch,
            });
      const nativeInit = ensureManagedCatatonit({
        runtimeBinDir,
        arch: arch ?? process.arch,
        ...(options._catatonitPackage === undefined ? {} : { package: options._catatonitPackage }),
      }).pipe(
        Effect.andThen(
          runtimeConfigDir === undefined
            ? Effect.void
            : writeManagedRuntimeContainersConf({ runtimeBinDir, runtimeConfigDir }),
        ),
      );
      yield* withStep(tree, directHelpersStep, Effect.andThen(nft, nativeInit));
    }
    const recordCreatedMachine = (runner: PodmanMachineRunner) =>
      createdMachineOwnership(runner).pipe(
        Effect.tap((ownership) =>
          Effect.sync(() => {
            machineOwnership = ownership;
          }),
        ),
        Effect.flatMap((ownership) =>
          options.stateDir === undefined
            ? Effect.void
            : persistSetupState(options.stateDir, {
                podmanVersion: detectedPodmanVersion,
                ...(bundle === undefined
                  ? {}
                  : { runtimeBundleVersion: bundle.version, runtimeBundleSha256: bundle.sha256 }),
                ...(bundle !== undefined && runtimeBinDir !== undefined ? { runtimeBinDir } : {}),
                ...(socketPath === undefined ? {} : { socketPath }),
                machine: ownership,
              }).pipe(Effect.asVoid),
        ),
      );

    if ((family === "darwin" || family === "win32") && machineStep !== undefined) {
      yield* withStep(
        tree,
        machineStep,
        Effect.gen(function* () {
          const runner = yield* resolveSetupMachineRunner(family, options);
          const unverified =
            existingMachineOwnership !== undefined && "unverifiedPath" in existingMachineOwnership;
          const ownership = unverified
            ? undefined
            : yield* verifyRecordedMachineOwnership(existingMachineOwnership, runner);
          const observed = unverified
            ? {
                ...runner,
                inspect: runner.inspect.pipe(
                  Effect.tap((status) =>
                    reportUnverifiedOwnership(
                      options.eventService,
                      existingMachineOwnership.unverifiedPath,
                      status === "missing",
                    ),
                  ),
                ),
              }
            : runner;
          const trusted =
            ownership?.createdByLando === true && ownership.createdAt !== undefined ? ownership : undefined;
          const ensure = family === "darwin" ? ensureMacOSPodmanMachine : ensureWindowsPodmanMachine;
          const ensured = yield* ensure(observed, trusted, recordCreatedMachine(runner));
          if (
            family === "win32" &&
            (ensured.createdByLando || trusted !== undefined) &&
            runner.activateApiSocket !== undefined
          ) {
            yield* runner.activateApiSocket;
          }
          if (!ensured.createdByLando)
            machineOwnership = ownership ?? { name: "lando", createdByLando: false };
        }),
      );
    }

    let info: unknown;
    if (probesSocket && socketStep !== undefined) {
      info = yield* withStep(
        tree,
        socketStep,
        api === undefined
          ? Effect.fail(new PodmanSocketUnreachableError({ socketPath }))
          : api.info.pipe(
              mapFailures((cause) => new PodmanSocketUnreachableError(cause)),
              Effect.tap((value) => {
                const apiVersion = infoPodmanVersion(value);
                return apiVersion === undefined
                  ? Effect.void
                  : enforcePodmanVersionFloor(apiVersion, "api-info", setupRedactor);
              }),
            ),
      );
    }

    const podmanVersion = infoPodmanVersion(info) ?? detectedPodmanVersion;
    if (options.endpointOwnership !== "external" && options.managedRuntimeSetup !== undefined) {
      const progress: RuntimeSetupProgress = {
        ...(bundle === undefined ? {} : { runtimeBundleVersion: bundle.version }),
        run: (phase, body) => {
          const step = steps.find((candidate) => candidate.taskId === phase);
          return step === undefined
            ? Effect.die(`internal: missing managed runtime setup step ${phase}`)
            : withStep(tree, step, body);
        },
      };
      yield* options.managedRuntimeSetup(progress);
    } else if (options.endpointOwnership !== "external") {
      yield* options.readinessCheck ?? Effect.void;
    }
    const statePath =
      stateStep === undefined || options.stateDir === undefined
        ? undefined
        : yield* withStep(
            tree,
            stateStep,
            persistSetupState(options.stateDir, {
              podmanVersion,
              ...(bundle === undefined
                ? {}
                : { runtimeBundleVersion: bundle.version, runtimeBundleSha256: bundle.sha256 }),
              ...(bundle !== undefined && runtimeBinDir !== undefined ? { runtimeBinDir } : {}),
              ...(socketPath === undefined ? {} : { socketPath }),
              ...(machineOwnership === undefined ? {} : { machine: machineOwnership }),
            }),
          );

    return {
      podmanVersion,
      ...(bundle === undefined ? {} : { runtimeBundleVersion: bundle.version }),
      ...(bundle !== undefined && runtimeBinDir !== undefined ? { runtimeBinDir } : {}),
      ...(statePath === undefined ? {} : { statePath }),
    } satisfies SetupResult;
  }).pipe(
    withInstallationLock,
    Effect.onExit((exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : // A failing step already settled itself; never-started steps stay pending.
          Cause.hasInterruptsOnly(exit.cause)
          ? tree.settleInterrupt("Lando runtime setup interrupted")
          : tree.settleFailure("Lando runtime setup failed"),
    ),
  );

  yield* tree.close("Lando runtime ready");

  return result;
});

export { MINIMUM_PODMAN_VERSION };
