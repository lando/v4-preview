// allow: SIZE_OK — one private managed engine probe, inspection, and reset module.
import { dirname } from "node:path";
import { isSuccessStatus } from "@lando/container-runtime/engine-api";
import { makePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import { createStandaloneRedactor } from "@lando/redaction";
import { isErrnoCode } from "@lando/sdk/errors";
import { Effect, Result, Schema } from "effect";
import {
  UninstallRelocatedStorageError,
  assertManagedStorageDirectories,
} from "./relocated-storage-refusal.ts";
import {
  UNINSTALL_CLEANUP_REMEDIATION,
  UninstallResourceCleanupError,
  boundedCleanupList,
  plural,
} from "./uninstall-cleanup-error.ts";
import {
  type RuntimeExec,
  type UninstallRuntime,
  type UninstallRuntimeSeams,
  formatRuntimeProbeCause,
  runUninstallRuntime,
} from "./uninstall-runtime.ts";

const PrivateStorageCounts = Schema.Struct({
  container: Schema.Number,
  pod: Schema.Number,
  volume: Schema.Number,
  network: Schema.Number,
  image: Schema.Number,
});
type PrivateStorageCounts = typeof PrivateStorageCounts.Type;

const PrivateEngineInspection = Schema.Union([
  Schema.Struct({ status: Schema.Literal("inspected"), counts: PrivateStorageCounts }),
  Schema.Struct({ status: Schema.Literal("uninspected"), reason: Schema.String }),
]);
type PrivateEngineInspection = typeof PrivateEngineInspection.Type;

export const PrivateEngineScope = Schema.Struct({
  provider: Schema.Literal("lando"),
  placement: Schema.Literals(["linux-runtime", "created-machine"]),
  endpoint: Schema.String,
  inspection: PrivateEngineInspection,
});
export type PrivateEngineScope = typeof PrivateEngineScope.Type;

const MAX_REASON_LENGTH = 300;
const LIST_TIMEOUT_MS = 60_000;
const REMOVAL_TIMEOUT_MS = 120_000;
const API_TIMEOUT = "10 seconds";
const PING_TIMEOUT = "2 seconds";
const redactor = createStandaloneRedactor("secrets");

export const boundedInspectionReason = (cause: unknown, timeoutMs = LIST_TIMEOUT_MS): string => {
  const text = redactor.redactString(formatRuntimeProbeCause(cause, timeoutMs)).replace(/\s+/gu, " ").trim();
  return text.length <= MAX_REASON_LENGTH ? text : `${text.slice(0, MAX_REASON_LENGTH - 1)}…`;
};

const lines = (text: string): readonly string[] =>
  text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);

const LIST_CALLS = {
  container: ["ps", "--all", "--quiet", "--no-trunc"],
  pod: ["pod", "ps", "--quiet", "--no-trunc"],
  volume: ["volume", "ls", "--quiet"],
  network: ["network", "ls", "--quiet"],
  image: ["images", "--all", "--quiet"],
} as const;

const API_LISTS = {
  container: "/libpod/containers/json?all=true",
  pod: "/libpod/pods/json",
  volume: "/libpod/volumes/json",
  network: "/libpod/networks/json",
  image: "/libpod/images/json?all=true",
} as const;

const JsonArray = Schema.fromJsonString(Schema.Array(Schema.Unknown));

const causeMatchesErrno = (cause: unknown, codes: ReadonlyArray<string>): boolean => {
  const seen = new Set<unknown>();
  let current: unknown = cause;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if (codes.some((code) => isErrnoCode(current, code))) return true;
    current = "cause" in current ? (current as { readonly cause?: unknown }).cause : undefined;
  }
  return false;
};

const runtimeNotRunning = (cause: unknown): boolean => causeMatchesErrno(cause, ["ENOENT", "ECONNREFUSED"]);

const countResources = async (
  count: (kind: keyof PrivateStorageCounts) => Promise<number>,
): Promise<PrivateStorageCounts> => {
  const [container, pod, volume, network, image] = await Promise.all([
    count("container"),
    count("pod"),
    count("volume"),
    count("network"),
    count("image"),
  ]);
  return { container, pod, volume, network, image };
};

const inspectLinuxViaApi = async (
  runtime: UninstallRuntime,
  seams: UninstallRuntimeSeams,
): Promise<PrivateEngineInspection> => {
  const api = makePodmanApiClient(runtime.endpoint, {
    providerId: "lando",
    remediation: "Start the managed runtime with `lando start`, then retry.",
    env: { ...(seams.hostEnv ?? process.env) },
  });
  const ping = await Effect.runPromise(Effect.result(api.ping.pipe(Effect.timeout(PING_TIMEOUT))));
  if (Result.isFailure(ping))
    return {
      status: "uninspected",
      reason: runtimeNotRunning(ping.failure)
        ? "the managed runtime is not running, so its resources were not counted"
        : `the managed runtime did not answer (${boundedInspectionReason(ping.failure)})`,
    };
  try {
    const request = api.request;
    if (request === undefined) throw new Error("read-only Podman API client has no request");
    const counts = await countResources(async (kind) => {
      const path = API_LISTS[kind];
      const response = await Effect.runPromise(
        Effect.result(request({ method: "GET", path }).pipe(Effect.timeout(API_TIMEOUT))),
      );
      if (Result.isFailure(response)) throw response.failure;
      if (!isSuccessStatus(response.success.status))
        throw new Error(`managed runtime list ${path} returned HTTP ${response.success.status}`);
      const decoded = Schema.decodeUnknownResult(JsonArray)(response.success.body);
      if (Result.isFailure(decoded)) throw new Error(`managed runtime list ${path} returned invalid JSON`);
      return decoded.success.length;
    });
    return { status: "inspected", counts };
  } catch (cause) {
    return {
      status: "uninspected",
      reason: `the managed runtime did not list its resources (${boundedInspectionReason(cause)})`,
    };
  }
};

export const inspectPrivateEngine = async (input: {
  readonly exec: RuntimeExec;
  readonly runtime: UninstallRuntime;
  readonly seams?: UninstallRuntimeSeams;
}): Promise<PrivateEngineScope> => {
  const { exec, runtime } = input;
  const seams = input.seams ?? {};
  const placement = runtime.managedSpawn === "linux" ? "linux-runtime" : "created-machine";
  const base = {
    provider: "lando",
    placement,
    endpoint: runtime.endpoint,
  } satisfies Omit<PrivateEngineScope, "inspection">;
  if (placement === "linux-runtime") {
    if (runtime.runtimeDir === undefined)
      throw new Error("managed Linux runtime is missing its runtime directory");
    await assertManagedStorageDirectories({
      runtimeDir: runtime.runtimeDir,
      userDataRoot: dirname(runtime.runtimeDir),
    });
    return { ...base, inspection: await inspectLinuxViaApi(runtime, seams) };
  }
  if (runtime.machineState === "stopped")
    return {
      ...base,
      inspection: {
        status: "uninspected",
        reason: "the managed machine is stopped; start it to count its resources",
      },
    };
  try {
    const counts = await countResources(async (kind) => {
      const { stdout } = await runUninstallRuntime(
        exec,
        runtime,
        { args: LIST_CALLS[kind], timeout: LIST_TIMEOUT_MS },
        seams,
      );
      return lines(stdout).length;
    });
    return { ...base, inspection: { status: "inspected", counts } };
  } catch (cause) {
    return { ...base, inspection: { status: "uninspected", reason: boundedInspectionReason(cause) } };
  }
};

const labelsFor = (ids: readonly string[], kind: "container" | "pod"): readonly string[] =>
  ids.map((id) => `${kind} ${id}`);

export const resetLinuxRuntime = async (
  exec: RuntimeExec,
  runtime: UninstallRuntime,
  seams: UninstallRuntimeSeams = {},
): Promise<{ readonly removed: readonly string[] }> => {
  const runtimeDir = runtime.runtimeDir;
  if (runtime.managedSpawn !== "linux" || runtimeDir === undefined)
    throw new Error("resetLinuxRuntime requires the managed Linux runtime");
  const placementGuard = () =>
    assertManagedStorageDirectories({ runtimeDir, userDataRoot: dirname(runtimeDir) });
  await placementGuard();
  const run = (args: readonly string[], timeout = LIST_TIMEOUT_MS, beforeExec?: () => Promise<void>) =>
    runUninstallRuntime(
      exec,
      runtime,
      { args, timeout, ...(beforeExec === undefined ? {} : { beforeExec }) },
      seams,
    );
  const listContainers = () => run(LIST_CALLS.container);
  const listPods = () => run(LIST_CALLS.pod);

  const settled = <T>(result: PromiseSettledResult<T>): T | undefined =>
    result.status === "fulfilled" ? result.value : undefined;
  const [beforeContainersResult, beforePodsResult] = await Promise.allSettled([listContainers(), listPods()]);
  const beforeContainers = labelsFor(lines(settled(beforeContainersResult)?.stdout ?? ""), "container");
  const beforePods = labelsFor(lines(settled(beforePodsResult)?.stdout ?? ""), "pod");

  const causes: unknown[] = [];
  for (const args of [
    ["pod", "rm", "--all", "--force", "--time", "0"],
    ["rm", "--all", "--force", "--time", "0"],
  ] as const) {
    try {
      await run(args, REMOVAL_TIMEOUT_MS, placementGuard);
    } catch (cause) {
      if (cause instanceof UninstallRelocatedStorageError || cause instanceof UninstallResourceCleanupError)
        throw cause;
      causes.push(cause);
    }
  }

  const [afterContainersResult, afterPodsResult] = await Promise.allSettled([listContainers(), listPods()]);
  const remaining: string[] = [
    ...labelsFor(lines(settled(afterContainersResult)?.stdout ?? ""), "container"),
    ...labelsFor(lines(settled(afterPodsResult)?.stdout ?? ""), "pod"),
  ];
  const verifyCauses: unknown[] = [];
  if (afterContainersResult.status === "rejected") verifyCauses.push(afterContainersResult.reason);
  if (afterPodsResult.status === "rejected") verifyCauses.push(afterPodsResult.reason);

  const before = [...beforeContainers, ...beforePods];
  if (remaining.length === 0 && verifyCauses.length === 0) {
    return { removed: before };
  }

  const removed = before.filter((label) => !remaining.includes(label));
  const failed =
    remaining.length > 0 ? remaining : verifyCauses.map((cause) => boundedInspectionReason(cause));
  const cause = causes[0] ?? verifyCauses[0];
  const clauses = ["Could not empty Lando's managed runtime storage."];
  if (remaining.length > 0) clauses.push(`Still present: ${boundedCleanupList(remaining)}.`);
  if (cause !== undefined) clauses.push(`Cause: ${boundedInspectionReason(cause, REMOVAL_TIMEOUT_MS)}.`);
  throw new UninstallResourceCleanupError({
    message: clauses.join(" "),
    removed,
    retained: [],
    failed,
    remediation: UNINSTALL_CLEANUP_REMEDIATION,
    ...(cause === undefined ? {} : { cause }),
  });
};

export const describePrivateEngineInspection = (scope: PrivateEngineScope): string => {
  const noun = scope.placement === "linux-runtime" ? "storage" : "machine";
  if (scope.inspection.status === "uninspected")
    return `Lando's private managed runtime at ${scope.endpoint} could not be counted (${scope.inspection.reason}).`;
  const { container, pod, volume, network, image } = scope.inspection.counts;
  return `The engine lists ${plural(container, "container")}, ${plural(pod, "pod")}, ${plural(volume, "volume")}, ${plural(network, "network")}, and ${plural(image, "image")} in Lando's private managed runtime at ${scope.endpoint}. Purge removes them with the ${noun}.`;
};
