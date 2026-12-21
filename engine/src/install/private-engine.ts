import { dirname } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { createStandaloneRedactor } from "@lando/redaction";
import { Schema } from "effect";
import { assertManagedStorageDirectories } from "./relocated-storage-refusal.ts";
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

const endpointForRuntime = (runtime: UninstallRuntime): string => {
  if (runtime.endpoint !== undefined) return runtime.endpoint;
  if (runtime.runtimeDir !== undefined)
    return makeLandoPaths({ userDataRoot: dirname(runtime.runtimeDir) }).providerSocketPath;
  return runtime.argsPrefix.join(" ");
};

const listCounts = async (
  exec: RuntimeExec,
  runtime: UninstallRuntime,
  seams: UninstallRuntimeSeams,
): Promise<PrivateStorageCounts> => {
  const run = (args: readonly string[]) =>
    runUninstallRuntime(exec, runtime, { args, timeout: LIST_TIMEOUT_MS }, seams);
  const keys = ["container", "pod", "volume", "network", "image"] as const;
  const counts = await Promise.all(
    keys.map(async (key) => lines((await run(LIST_CALLS[key])).stdout).length),
  );
  return {
    container: counts[0] ?? 0,
    pod: counts[1] ?? 0,
    volume: counts[2] ?? 0,
    network: counts[3] ?? 0,
    image: counts[4] ?? 0,
  };
};

export const inspectPrivateEngine = async (input: {
  readonly exec: RuntimeExec;
  readonly runtime: UninstallRuntime;
  readonly seams?: UninstallRuntimeSeams;
}): Promise<PrivateEngineScope> => {
  const { exec, runtime } = input;
  const seams = input.seams ?? {};
  const placement =
    runtime.managedSpawn === "linux" ? ("linux-runtime" as const) : ("created-machine" as const);
  const base = {
    provider: "lando" as const,
    placement,
    endpoint: endpointForRuntime(runtime),
  };
  if (placement === "linux-runtime") {
    if (runtime.runtimeDir === undefined)
      throw new Error("managed Linux runtime is missing its runtime directory");
    await assertManagedStorageDirectories({
      runtimeDir: runtime.runtimeDir,
      userDataRoot: dirname(runtime.runtimeDir),
    });
  }
  if (placement === "created-machine" && runtime.machineState === "stopped")
    return {
      ...base,
      inspection: {
        status: "uninspected",
        reason: "the managed machine is stopped; start it to count its resources",
      },
    };
  try {
    return { ...base, inspection: { status: "inspected", counts: await listCounts(exec, runtime, seams) } };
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
  if (runtime.managedSpawn !== "linux" || runtime.runtimeDir === undefined)
    throw new Error("resetLinuxRuntime requires the managed Linux runtime");
  await assertManagedStorageDirectories({
    runtimeDir: runtime.runtimeDir,
    userDataRoot: dirname(runtime.runtimeDir),
  });
  const run = (args: readonly string[], timeout = LIST_TIMEOUT_MS) =>
    runUninstallRuntime(exec, runtime, { args, timeout }, seams);
  const listContainers = () => run(["ps", "--all", "--quiet", "--no-trunc"]);
  const listPods = () => run(["pod", "ps", "--quiet", "--no-trunc"]);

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
      await run(args, REMOVAL_TIMEOUT_MS);
    } catch (cause) {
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
    return `Lando's private managed runtime at ${scope.endpoint} could not be counted (${scope.inspection.reason}); purge still removes its containers, pods, volumes, networks, and images with its ${noun}.`;
  const { container, pod, volume, network, image } = scope.inspection.counts;
  return `Lando's private managed runtime at ${scope.endpoint} has ${plural(container, "container")}, ${plural(pod, "pod")}, ${plural(volume, "volume")}, ${plural(network, "network")} as the engine lists them, and ${plural(image, "image")}; purge removes them with its ${noun}.`;
};
