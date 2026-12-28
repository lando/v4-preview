import { landoLabels, purgeKinds } from "@lando/container-runtime/data-root-purge-candidates";
import { UninstallResultSchema } from "@lando/engine/operations/uninstall";
import { Schema } from "effect";
import { LifecycleJourneyError } from "./install-lifecycle-journey-runner.ts";

// Contributed uninstall steps are `<maintainer>:<step>`.
const HOST_GLOBAL_STEP_IDS = ["socket-proxy-helper:socket-proxy-helper", "provider-lando:delegate-cgroups"];

const UninstallEnvelope = Schema.fromJsonString(Schema.Struct({ result: UninstallResultSchema }));

export const assertLifecycleHostIsolation = (dryRun: string): void => {
  const { result } = Schema.decodeUnknownSync(UninstallEnvelope)(dryRun);
  const hostTargets = result.steps.filter(
    (step) => HOST_GLOBAL_STEP_IDS.includes(step.id) && step.status !== "skipped",
  );
  if (hostTargets.length > 0) {
    throw new LifecycleJourneyError(
      `Fresh host required: uninstall reaches existing host-global integration: ${hostTargets.map((step) => step.target).join(", ")}. Isolated LANDO roots do not isolate these targets.`,
    );
  }
};

export type LifecycleCommand = (id: string, argv: readonly string[]) => Promise<string>;

export const assertLifecycleWindowsMachineAbsent = (listing: string): void => {
  if (/podman-lando/iu.test(listing.replaceAll("\0", ""))) {
    throw new LifecycleJourneyError(
      "podman-lando WSL machine exists; refusing adoption or reporting successful removal.",
    );
  }
};

export const assertFreshWindowsLifecycleHost = async (
  provider: string,
  command: LifecycleCommand,
): Promise<void> => {
  if (provider !== "lando" || process.env.LANDO_LIFECYCLE_FRESH_RUNNER !== "1") {
    throw new LifecycleJourneyError(
      "Windows requires provider=lando and LANDO_LIFECYCLE_FRESH_RUNNER=1 on a fresh dedicated runner.",
    );
  }
  assertLifecycleWindowsMachineAbsent(
    await command("windows-machine-preflight", ["wsl.exe", "--list", "--quiet"]),
  );
};

const listCommands = {
  container: ["ps", "-aq"],
  network: ["network", "ls", "-q"],
  volume: ["volume", "ls", "-q"],
} as const;

/** The same resource labels uninstall sweeps. */
const isolationQueries = purgeKinds.flatMap((kind) =>
  landoLabels[kind].map((label) => [...listCommands[kind], "--filter", `label=${label}`]),
);

export const assertLifecycleRuntimeIsolation = async (
  runtime: string,
  command: LifecycleCommand,
): Promise<void> => {
  for (const [index, query] of isolationQueries.entries()) {
    const resources = await command(`${runtime}-isolation-${index}`, [runtime, ...query]);
    if (resources.trim() !== "") {
      throw new LifecycleJourneyError(
        `Fresh runtime required: ${runtime} has pre-existing Lando resources (${query.join(" ")}). Refusing host-wide uninstall cleanup.`,
      );
    }
  }
};
