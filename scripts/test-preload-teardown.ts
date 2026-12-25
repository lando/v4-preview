import { afterAll } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseCreatedTestRoots, testFixtureRoot } from "./test-preload-roots.ts";

// Bun 1.4 rewrites process.argv to the current file and leaves --isolate, --rerun-each and
// --parallel out of execArgv. Only Linux exposes the full invocation, so other hosts keep
// their tree rather than risk removing it while a later file or rerun still uses it.
const invocationArgs = (): readonly string[] | undefined => {
  if (process.platform !== "linux") return undefined;
  try {
    return readFileSync("/proc/self/cmdline", "utf8").split("\0");
  } catch {
    return undefined;
  }
};

const treeKeepingFlags = ["--bail", "--isolate", "--parallel", "--rerun-each"];
const keepsTree = (arg: string): boolean =>
  treeKeepingFlags.some((flag) => arg === flag || arg.startsWith(`${flag}=`));

const serialTestProcessTeardownIsFinal = (): boolean => {
  if (process.env.BUN_TEST_WORKER_ID !== undefined) return false;
  const args = invocationArgs();
  return args !== undefined && !args.some(keepsTree);
};

if (serialTestProcessTeardownIsFinal()) afterAll(releaseCreatedTestRoots);

const processCleanups: Array<() => Promise<void>> = [];

export const afterTestProcess = (cleanup: () => Promise<void>): void => {
  processCleanups.push(cleanup);
};

/** Import-time fixtures may be shared by multiple test files. */
export const makeProcessTestDir = (prefix: string): string => {
  const root = testFixtureRoot();
  const directory = mkdtempSync(join(root ?? tmpdir(), prefix));
  if (root === undefined) afterTestProcess(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

// Only a preload hook runs after every file's teardown, even for a focused selection.
afterAll(async () => {
  const results = await Promise.allSettled(processCleanups.splice(0).map((cleanup) => cleanup()));
  const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (failures.length > 0) throw new AggregateError(failures, "Test process cleanup failed");
}, 120_000);
