import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { reapTempRoots } from "@lando/engine/testing/temp-root-reap";
import {
  type RetirementResult,
  TEMP_PODMAN_ROOT_SETUP_ARGS,
  type TempRootRetirement,
  markTempRootDirectory,
  retireTempRoots,
  tempPodmanRootEnv,
} from "@lando/engine/testing/temp-root-retirement";
import { causeMessage } from "@lando/sdk/errors";
import {
  MissingLiveTestBinaryError,
  requireCurrentLiveTestBinary,
  requireExecutableLiveTestBinary,
} from "./live-test-binary.ts";
import { intendedRootEnvVariables } from "./test-preload-roots.ts";

type Env = TempRootRetirement["env"];
type RunnerSignal = "SIGINT" | "SIGTERM";
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const satisfies Record<RunnerSignal, number>;
type TestChild = Pick<Bun.Subprocess, "kill" | "exited" | "exitCode" | "signalCode">;
export type TrackTestChild = (child: TestChild) => void;
async function allocateLiveTestRoots(env: Env, binary: string): Promise<TempRootRetirement | undefined> {
  const endpoint = env.LANDO_TEST_PODMAN_SOCKET;
  if (!endpoint || env.LANDO_TEST_USE_REAL_ROOTS === "1" || intendedRootEnvVariables(env).length > 0) {
    return undefined;
  }
  const directory = await mkdtemp(join(tmpdir(), "lando-live-test-roots-"));
  try {
    await markTempRootDirectory(directory);
  } catch (cause) {
    await rm(directory, { recursive: true, force: true });
    throw cause;
  }
  return ownedLiveTestRoots(directory, endpoint, env, binary);
}

/** The roots, environment, and CLI the runner binds to one owned directory and endpoint. */
function ownedLiveTestRoots(
  directory: string,
  endpoint: string,
  env: Env,
  binary: string,
  requireOnlyRecognizedContents = false,
): TempRootRetirement {
  return {
    directory,
    endpoint,
    requireOnlyRecognizedContents,
    command: [binary],
    env: Object.freeze({
      ...env,
      ...tempPodmanRootEnv(directory, endpoint),
      LANDO_SCENARIO_E2E_BINARY: binary,
    }),
  };
}

/**
 * Runs the per-root part of `lando setup` (provider and local CA tooling) so routed scenarios can
 * issue certificates. Host-global steps (router helper, shell profile, file-sync engine, trust
 * store) are skipped: they belong to the caller's installation, not to disposable roots.
 */
async function prepareLiveTestRoots(owned: TempRootRetirement, track: TrackTestChild): Promise<number> {
  const setup = Bun.spawn([...owned.command, ...TEMP_PODMAN_ROOT_SETUP_ARGS], {
    cwd: owned.directory,
    env: owned.env,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  track(setup);
  return setup.exited;
}

export async function runWithLiveTestRoots(
  options: {
    readonly live: boolean;
    readonly checkBinary?: boolean;
    readonly cwd: string;
    readonly env: Env;
  },
  run: (env: Env, track: TrackTestChild) => Promise<number>,
  retire: (owned: TempRootRetirement) => Promise<RetirementResult> = retireTempRoots,
  prepare: (owned: TempRootRetirement, track: TrackTestChild) => Promise<number> = prepareLiveTestRoots,
): Promise<number> {
  let child: TestChild | undefined;
  let received: RunnerSignal | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const forward = () => {
    if (child === undefined || received === undefined || child.exitCode !== null || child.signalCode !== null)
      return;
    const target = child;
    target.kill(received);
    escalation = setTimeout(() => {
      if (target.exitCode === null && target.signalCode === null) target.kill("SIGKILL");
    }, 5_000);
    void target.exited.finally(() => clearTimeout(escalation));
  };
  const onSignal = (signal: RunnerSignal) => {
    if (received !== undefined) return;
    received = signal;
    forward();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let owned: TempRootRetirement | undefined;
  let testExitCode: number | undefined;
  let retirementFailed = false;
  try {
    const override = options.env.LANDO_SCENARIO_E2E_BINARY;
    const binary =
      options.checkBinary ||
      (options.live && (options.env.LANDO_TEST_PODMAN_SOCKET || override !== undefined))
        ? await requireCurrentLiveTestBinary(options.cwd, override)
        : undefined;
    const env = binary === undefined ? options.env : { ...options.env, LANDO_SCENARIO_E2E_BINARY: binary };
    owned = options.live && binary !== undefined ? await allocateLiveTestRoots(env, binary) : undefined;
    const track: TrackTestChild = (proc) => {
      child = proc;
      forward();
    };
    const prepared = owned === undefined || received !== undefined ? 0 : await prepare(owned, track);
    if (prepared !== 0) testExitCode = prepared;
    else if (received === undefined) testExitCode = await run(owned?.env ?? env, track);
  } catch (error) {
    if (received === undefined) throw error;
  } finally {
    try {
      if (child !== undefined) {
        if (received === undefined && child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
        const reapedStatus = await child.exited;
        testExitCode ??= reapedStatus;
      }
      if (owned !== undefined) {
        const { retained, failed } = await retire(owned).catch(
          (error: unknown): RetirementResult => ({
            removed: [],
            retained: [],
            failed: [
              {
                target: "retirement",
                reason: causeMessage(error),
                _tag: "RetirementDefect",
                remediation: "Preserve the temporary roots and investigate the retirement failure.",
              },
            ],
          }),
        );
        retirementFailed = retained.length > 0 || failed.length > 0;
        if (retirementFailed) {
          console.error(
            "[live tests] temporary root retirement failed",
            JSON.stringify({
              testExitCode: testExitCode ?? null,
              directory: owned.directory,
              endpoint: owned.endpoint,
              retained,
              failed,
              retry: `bun scripts/live-test-roots.ts retire ${owned.directory}`,
            }),
          );
        }
      }
    } finally {
      clearTimeout(escalation);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }
  if (received !== undefined) return SIGNAL_EXIT_CODES[received];
  return testExitCode || (retirementFailed ? 1 : 0);
}

if (import.meta.main) {
  const [command, directory, under, yes, ...extra] = Bun.argv.slice(2);
  const endpoint = process.env.LANDO_TEST_PODMAN_SOCKET;
  if (
    command === "reap" &&
    directory === "--under" &&
    under &&
    under.trim() !== "" &&
    !under.startsWith("--") &&
    (yes === undefined || yes === "--yes") &&
    extra.length === 0 &&
    endpoint
  ) {
    try {
      const { reports, exitCode } = await reapTempRoots({
        under,
        yes: yes === "--yes",
        endpoint,
        env: process.env,
      });
      if (reports.length === 0) console.log("No orphaned resources found.");
      for (const { root, entries } of reports) {
        console.log(root);
        for (const { resource, outcome } of entries) {
          const { kind, name, id, state } = resource;
          const identity = name && name !== id ? `${name} (${id})` : id;
          const status = state ? ` [${state}]` : "";
          const action = outcome.kind === "candidate" ? "" : ` — ${outcome.kind}`;
          const reason = outcome.kind === "failed" ? `: ${outcome.reason}` : "";
          console.log(`  ${kind} ${identity}${status}${action}${reason}`);
        }
      }
      if (reports.length > 0 && yes === undefined)
        console.log("Dry run; pass --yes to remove these resources.");
      process.exit(exitCode);
    } catch (error) {
      console.error(`Cannot reap test roots: ${causeMessage(error)}`);
      process.exit(1);
    }
  }
  if (
    command !== "retire" ||
    directory === undefined ||
    directory.trim() === "" ||
    under !== undefined ||
    yes !== undefined ||
    extra.length > 0 ||
    !endpoint
  ) {
    console.error(
      "usage: LANDO_TEST_PODMAN_SOCKET=<socket> bun scripts/live-test-roots.ts retire <directory>\n" +
        "       LANDO_TEST_PODMAN_SOCKET=<socket> bun scripts/live-test-roots.ts reap --under <directory> [--yes]\n" +
        "Retire purges an existing set of temporary roots. Reap lists orphaned resources under an explicit\n" +
        "disposable directory and removes them only with --yes.",
    );
    process.exit(2);
  }
  const binary = await requireExecutableLiveTestBinary(
    process.cwd(),
    process.env.LANDO_SCENARIO_E2E_BINARY,
  ).catch((error: unknown) => {
    if (!(error instanceof MissingLiveTestBinaryError)) throw error;
    console.error(error.message);
    process.exit(2);
  });
  const owned = ownedLiveTestRoots(resolve(directory), endpoint, process.env, binary, true);
  const result = await retireTempRoots(owned);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.retained.length > 0 || result.failed.length > 0 ? 1 : 0);
}
