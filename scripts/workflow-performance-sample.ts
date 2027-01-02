import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { managedPodmanSocketUrl } from "@lando/container-runtime/podman/managed-invocation";
import type { FileSyncStatus } from "../core/src/cli/commands/setup/setup-inputs.ts";
import { fileSyncStatusLine } from "../core/src/cli/commands/setup/setup-summary.ts";
import { cleanupWorkflowPerformanceSample } from "./workflow-performance-cleanup.ts";
import type {
  WorkflowPerformanceCommand,
  WorkflowPerformanceCommandResult,
} from "./workflow-performance-command.ts";
import {
  DRUPAL_JOURNEY_SAMPLE_TIMEOUT_MS,
  workflowPerformanceDeadlineRunner,
} from "./workflow-performance-command.ts";
import {
  commandFailureFromStdout,
  setupFileSyncStatusFromStdout,
} from "./workflow-performance-diagnostic.ts";
import { withPodmanServiceEvidence } from "./workflow-performance-failure-evidence.ts";
import { recordPerformanceIsolation } from "./workflow-performance-isolation.ts";
import {
  buildMeasuredCommands,
  performanceCommand,
  runUntilFailure,
  validateJourneyResults,
  withWorkflowPerformanceDiagnostics,
} from "./workflow-performance-measurement.ts";
import type { WorkflowPerformanceLanePlan } from "./workflow-performance-plan.ts";
import type { WorkflowPerformanceSample } from "./workflow-performance-report.ts";
import { boundedPerformanceEvidence } from "./workflow-performance-report.ts";
import { globalServicesFor, imagesFor, landofileFor } from "./workflow-performance-sample-config.ts";
import { acquirePerformanceStores } from "./workflow-performance-stores.ts";

type PreparedSample = {
  readonly stagedFixture?: WorkflowPerformanceSample["stagedFixture"];
  readonly appRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly failure?: WorkflowPerformanceCommandResult;
  readonly skipReason?: string;
  readonly fileSyncStatus: FileSyncStatus | undefined;
};

type RunSampleInput = {
  readonly signal?: AbortSignal;
  readonly commandTimeoutMs?: number;
  readonly sampleTimeoutMs?: number;
  readonly lane: WorkflowPerformanceLanePlan;
  readonly binary: string;
  readonly rootDir: string;
  readonly index: number;
  readonly key: string;
  readonly fixturePath?: string;
  readonly runCommand: (command: WorkflowPerformanceCommand) => Promise<WorkflowPerformanceCommandResult>;
};

const prepareSample = async (
  input: RunSampleInput,
  acquired: (sample: PreparedSample) => void,
  roots: { readonly runtimeRoot: string; readonly dataRoot: string },
): Promise<PreparedSample> => {
  const { lane, binary, rootDir, key, runCommand } = input;
  const sampleRoot = join(rootDir, "samples", key);
  const appParent = join(sampleRoot, "apps");
  const appRoot = join(appParent, key);
  const { runtimeRoot, dataRoot } = roots;
  const storageConfig = join(sampleRoot, "storage.conf");
  const journey = lane.id === "drupal-journey" || lane.id === "rails-journey";
  await mkdir(join(rootDir, "samples"), { recursive: true });
  await Promise.all([
    mkdir(journey ? appParent : appRoot, { recursive: true }),
    mkdir(runtimeRoot, { recursive: true, mode: 0o700 }),
  ]);
  const env = withWorkflowPerformanceDiagnostics({
    ...process.env,
    BUN_BE_BUN: undefined,
    LANDO_DISALLOW_BUN_BE_BUN_REENTRY: undefined,
    LANDO_PROVIDER: "lando",
    CONTAINER_HOST: undefined,
    CONTAINER_CONNECTION: undefined,
    DOCKER_HOST: undefined,
    LANDO_USER_CONF_ROOT: join(sampleRoot, "conf"),
    LANDO_USER_DATA_ROOT: dataRoot,
    LANDO_USER_CACHE_ROOT: join(sampleRoot, "cache"),
    CONTAINERS_STORAGE_CONF: storageConfig,
    XDG_RUNTIME_DIR: runtimeRoot,
  });
  const cwd = journey ? appParent : appRoot;
  acquired({ appRoot, env, fileSyncStatus: undefined });
  await writeFile(
    storageConfig,
    `[storage]\ndriver = "overlay"\n[storage.options.overlay]\nmount_program = "${join(dataRoot, "runtime/bin/fuse-overlayfs")}"\n`,
  );
  if (!journey) await writeFile(join(appRoot, ".lando.yml"), landofileFor(lane.id, key));
  let fixturePath: string | undefined;
  if (input.fixturePath !== undefined) {
    const contents = await readFile(input.fixturePath);
    fixturePath = join(await mkdtemp(join(appRoot, ".perf-fixture-")), basename(input.fixturePath));
    await writeFile(fixturePath, contents, { flag: "wx", mode: 0o600 });
    acquired({
      appRoot,
      env,
      fileSyncStatus: undefined,
      stagedFixture: {
        path: fixturePath,
        bytes: contents.byteLength,
        sha256: new Bun.CryptoHasher("sha256").update(contents).digest("hex"),
      },
    });
  }
  const setup = await runCommand(
    performanceCommand(
      "prepare:setup",
      [
        binary,
        "setup",
        "--yes",
        "--provider=lando",
        "--skip-install-ca",
        "--skip-shell-integration",
        "--skip-file-sync",
      ],
      cwd,
      env,
    ),
  );
  if (setup.exitCode !== 0)
    return {
      appRoot,
      env,
      failure: await withPodmanServiceEvidence(setup),
      fileSyncStatus: undefined,
    };
  const fileSyncStatus = setupFileSyncStatusFromStdout(setup.stdout);
  if (lane.requiresNativeBindMounts && fileSyncStatus !== "satisfied") {
    return fileSyncStatus === undefined
      ? {
          appRoot,
          env,
          failure: { ...setup, exitCode: 1, stderr: "Setup did not report native bind mount readiness." },
          fileSyncStatus,
        }
      : {
          appRoot,
          env,
          skipReason: `Requires native bind mounts; provider readiness reported ${fileSyncStatusLine(fileSyncStatus)}`,
          fileSyncStatus,
        };
  }
  const socket = join(dataRoot, "runtime/run/podman.sock");
  const podman = join(dataRoot, "runtime/bin/podman");
  for (const image of imagesFor(lane.id)) {
    const pulled = await runCommand(
      performanceCommand(
        "prepare:pre-pull",
        [podman, "--url", managedPodmanSocketUrl(socket), "pull", image],
        cwd,
        env,
      ),
    );
    if (pulled.exitCode !== 0) return { appRoot, env, failure: pulled, fileSyncStatus };
  }
  const globalServices = globalServicesFor(lane.id);
  if (globalServices.length > 0) {
    const started = await runCommand(
      performanceCommand(
        "prepare:global",
        [binary, "meta:global:start", ...globalServices.flatMap((service) => ["--service", service])],
        cwd,
        env,
      ),
    );
    if (started.exitCode !== 0)
      return { appRoot, env, failure: await withPodmanServiceEvidence(started), fileSyncStatus };
  }
  if (lane.preparation.includes("prepare-running-app") || lane.fixtureFamily !== undefined) {
    const started = await runCommand(performanceCommand("prepare:start", [binary, "start"], appRoot, env));
    if (started.exitCode !== 0)
      return {
        appRoot,
        env,
        failure: await withPodmanServiceEvidence(started),
        fileSyncStatus,
      };
  }
  if (lane.id.endsWith("-snapshot-restore") && fixturePath !== undefined) {
    const prepared = await runUntilFailure(
      [
        performanceCommand(
          "prepare:import",
          [binary, "db:import", fixturePath, "--service", "database", "--yes"],
          appRoot,
          env,
        ),
        performanceCommand(
          "prepare:snapshot",
          [binary, "db:snapshot", "--service", "database", "--label", "workflow-perf-prepared"],
          appRoot,
          env,
        ),
      ],
      runCommand,
    );
    const failure = prepared.find((result) => result.exitCode !== 0);
    if (failure !== undefined) return { appRoot, env, failure, fileSyncStatus };
  }
  return { appRoot, env, fileSyncStatus };
};

export const runWorkflowPerformanceSample = async (
  input: RunSampleInput,
): Promise<
  { readonly fileSyncStatus: FileSyncStatus | undefined } & (
    | { readonly sample: WorkflowPerformanceSample }
    | { readonly skipReason: string }
  )
> => {
  const stores = await acquirePerformanceStores(input.rootDir, input.key);
  const isolationRoots = {
    sampleRoot: stores.sampleRoot,
    dataRoot: stores.dataRoot,
    runtimeRoot: stores.runtimeRoot,
  };
  await recordPerformanceIsolation("before-prepare", isolationRoots);
  // Capture a closed identity before preparation discards the raw streams.
  const captureFailure = async (command: WorkflowPerformanceCommand) => {
    const result = await input.runCommand(command);
    if (result.exitCode === 0 || command.argv[0] !== input.binary) return result;
    const commandFailure = commandFailureFromStdout(result.stdout);
    return commandFailure === undefined ? result : { ...result, commandFailure };
  };
  const runCommand = workflowPerformanceDeadlineRunner({
    ...input,
    runCommand: captureFailure,
    ...(input.lane.id === "drupal-journey" && input.sampleTimeoutMs === undefined
      ? { sampleTimeoutMs: DRUPAL_JOURNEY_SAMPLE_TIMEOUT_MS }
      : {}),
  });
  let acquired: PreparedSample | undefined;
  let prepared: PreparedSample;
  try {
    prepared = await prepareSample(
      { ...input, rootDir: join(stores.sampleRoot, "../.."), runCommand },
      (sample) => {
        acquired = sample;
      },
      { runtimeRoot: stores.runtimeRoot, dataRoot: stores.dataRoot },
    ).catch((cause: unknown) => {
      if (acquired === undefined) throw cause;
      return {
        ...acquired,
        failure: {
          id: "prepare:failure",
          durationMs: 0,
          exitCode: 1,
          stdout: "",
          stderr: boundedPerformanceEvidence(cause instanceof Error ? cause.message : String(cause)),
        },
      };
    });
  } catch (cause) {
    await recordPerformanceIsolation("after-cleanup", isolationRoots);
    await stores
      .release(input.runCommand, performanceCommand("cleanup:storage", [], stores.sampleRoot, {}))
      .catch(() => undefined);
    throw cause;
  }
  await recordPerformanceIsolation("after-prepare", isolationRoots);
  if (prepared.skipReason !== undefined) {
    const failures = await cleanupWorkflowPerformanceSample(
      { binary: input.binary, ...prepared, setupOnly: true, stores },
      captureFailure,
    );
    await recordPerformanceIsolation("after-cleanup", isolationRoots);
    return {
      fileSyncStatus: prepared.fileSyncStatus,
      ...(failures.length === 0
        ? { skipReason: prepared.skipReason }
        : {
            sample: {
              index: input.index,
              key: input.key,
              outcome: "failed",
              resetCondition: "setup only; lane requirement unmet; runtime cleanup failed",
              steps: failures,
            },
          }),
    };
  }
  const commands = buildMeasuredCommands({
    lane: input.lane,
    binary: input.binary,
    appRoot: prepared.appRoot,
    ...(acquired?.stagedFixture === undefined ? {} : { fixturePath: acquired.stagedFixture.path }),
    env: prepared.env,
  });
  const measured =
    prepared.failure === undefined ? await runUntilFailure(commands, runCommand) : [prepared.failure];
  const steps = validateJourneyResults({
    lane: input.lane,
    binary: input.binary,
    appRoot: prepared.appRoot,
    results: measured,
  });
  const globalServices = globalServicesFor(input.lane.id);
  const sample: WorkflowPerformanceSample = {
    ...(acquired?.stagedFixture === undefined ? {} : { stagedFixture: acquired.stagedFixture }),
    index: input.index,
    key: input.key,
    outcome:
      steps.length === commands.length && steps.every((step) => step.exitCode === 0) ? "passed" : "failed",
    resetCondition: `fresh Lando config, data, cache, app, and owned volume identities; images pre-pulled${
      globalServices.length === 0 ? "" : `; global ${globalServices.join(", ")} started`
    }`,
    steps,
  };
  const cleanupFailures = await cleanupWorkflowPerformanceSample(
    { binary: input.binary, ...prepared, setupOnly: false, stores },
    captureFailure,
  );
  await recordPerformanceIsolation("after-cleanup", isolationRoots);
  return {
    sample:
      cleanupFailures.length === 0
        ? sample
        : { ...sample, outcome: "failed", steps: [...sample.steps, ...cleanupFailures] },
    fileSyncStatus: prepared.fileSyncStatus,
  };
};
