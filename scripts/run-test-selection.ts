#!/usr/bin/env bun
import { runWithLiveTestRoots } from "./live-test-roots.ts";
import { withLiveTestAdmission } from "./test-live-environment.ts";
import { withRunnerOwnedTestRoots } from "./test-preload-roots.ts";
import { testResultsFlags } from "./test-results.ts";
import { TEST_ROOT, collectTestFiles, resolveTestSelection } from "./test-selection-files.ts";
import {
  type ContributorTestPreset,
  TEST_PRESETS,
  TEST_SELECTIONS,
  type TestSelection,
} from "./test-selections.ts";

export class TestSelectionError extends Error {
  constructor(
    readonly reason: "unknown" | "empty" | "runner",
    readonly id: string,
  ) {
    super(
      {
        unknown: `Unknown test selection "${id}"; see scripts/test-selections.ts.`,
        empty: `Test selection "${id}" resolved to zero files; check scripts/test-selections.ts.`,
        runner: `Test selection "${id}" uses the Go container builder, not the Bun runner.`,
      }[reason],
    );
  }
}

export const runTestSelection = async (
  id: string,
  options: {
    readonly root?: string;
    readonly selections?: readonly TestSelection[];
    readonly presets?: readonly ContributorTestPreset[];
  } = {},
): Promise<number> => {
  const selections: readonly TestSelection[] = options.selections ?? TEST_SELECTIONS;
  const selection = selections.find((entry) => entry.id === id);
  const target = selection ?? (options.presets ?? TEST_PRESETS).find((entry) => entry.id === id);
  if (target === undefined) throw new TestSelectionError("unknown", id);
  if (selection?.runner === "go") throw new TestSelectionError("runner", id);
  const root = options.root ?? TEST_ROOT;
  const files = resolveTestSelection(target, await collectTestFiles(root));
  if (files.length === 0) throw new TestSelectionError("empty", id);
  console.error(`[test:selection] ${id}: ${files.length} files`);
  // Live suites depend on Bun's directory walk order (#2231); presets run exact files.
  const targets =
    selection?.paths.flatMap((selector) =>
      selector.endsWith("/")
        ? [`./${selector.slice(0, -1)}`]
        : resolveTestSelection({ ...selection, paths: [selector] }, files).map((path) => `./${path}`),
    ) ?? files.map((path) => `./${path}`);
  const live = selection?.usesInheritedLivePodmanRoots === true;
  const runnerInput = withLiveTestAdmission(process.env, selection?.liveProvider === true);
  const checkBinary =
    selection?.liveProvider === true &&
    (runnerInput.LANDO_SCENARIO_E2E_BINARY !== undefined ||
      (selection.usesDefaultLiveCli === true &&
        Boolean(runnerInput.LANDO_TEST_PODMAN_SOCKET || runnerInput.LANDO_TEST_DOCKER_SOCKET)));
  return withRunnerOwnedTestRoots({ env: runnerInput, live }, (runnerEnv) =>
    runWithLiveTestRoots({ live, checkBinary, cwd: root, env: runnerEnv }, (env, track) => {
      const child = Bun.spawn(
        [
          process.execPath,
          ...(selection?.noOrphans ? ["--no-orphans"] : []),
          "test",
          ...(selection?.args ?? []),
          ...testResultsFlags(id),
          ...(selection?.ignore ?? []).map((pattern) => `--path-ignore-patterns=${pattern}`),
          ...new Set(targets),
        ],
        { cwd: root, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" },
      );
      track(child);
      return child.exited;
    }),
  );
};

if (import.meta.main) {
  try {
    const [id, ...extra] = process.argv.slice(2);
    if (id === undefined || extra.length) throw new Error("usage: bun run test:selection <id>");
    process.exitCode = await runTestSelection(id);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
