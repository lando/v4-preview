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

type LifecycleCommandContext = { readonly env: NodeJS.ProcessEnv; readonly cwd: string };
type LifecycleCommand = (
  id: string,
  argv: readonly string[],
  context?: LifecycleCommandContext,
) => Promise<string>;

export const assertLifecycleWindowsMachineAbsent = (listing: string): void => {
  if (/podman-lando/iu.test(listing.replaceAll("\0", ""))) {
    throw new LifecycleJourneyError(
      "podman-lando WSL machine exists; refusing adoption or reporting successful removal.",
    );
  }
};

const assertFreshWindowsLifecycleHost = async (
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

export const assertLifecyclePreflight = async (
  command: LifecycleCommand,
  options: { readonly source: string; readonly provider: "lando" | "docker" },
  sandbox: LifecycleCommandContext,
) => {
  const windows = process.platform === "win32";
  if (process.arch !== "x64" || (process.platform !== "linux" && !windows)) {
    throw new LifecycleJourneyError("This journey supports Linux x64 and Windows x64 only.");
  }
  if (process.env.LANDO_LIFECYCLE_FRESH_RUNNER !== "1") {
    throw new LifecycleJourneyError(
      "Set LANDO_LIFECYCLE_FRESH_RUNNER=1 only on a dedicated fresh host/runtime. Purge can sweep host-global Lando resources despite isolated roots.",
    );
  }
  const preview = [options.source, "uninstall", "--dry-run", "--purge", "--format=json"];
  assertLifecycleHostIsolation(await command("uninstall-safety-preflight", preview));
  const inspect = async (runtime: string, context: LifecycleCommandContext) => {
    if (Bun.which(runtime)) {
      await assertLifecycleRuntimeIsolation(runtime, (id, argv) => command(id, argv, context));
    }
  };
  // Inspect the host's real engine stores, not the empty HOME/XDG roots of the test install.
  const host = { env: process.env, cwd: process.cwd() };
  await inspect("podman", host);
  await inspect("docker", host);
  // The test install doesn't see the host's Docker context, so it may reach another daemon.
  await inspect("docker", sandbox);
  if (windows) await assertFreshWindowsLifecycleHost(options.provider, command);
};
