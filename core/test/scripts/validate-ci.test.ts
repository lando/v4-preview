import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("the CI gate reports abandoned and failed jobs and exits nonzero", () => {
  const result = Bun.spawnSync(
    [process.execPath, resolve(import.meta.dirname, "../../../scripts/validate-ci.ts")],
    {
      env: {
        ...process.env,
        CI_PROFILE: "providers",
        CI_BROAD: "false",
        CI_MERGE_QUEUE: "false",
        CI_ARM64_PLANNING_CHANGES: "false",
        CI_WINDOWS_APP_CHANGES: "false",
        CI_NEEDS: JSON.stringify({
          "process-signal-tests-darwin": { result: "abandoned", outputs: {} },
          "docs-build": { result: "failure" },
        }),
      },
    },
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toBe("process-signal-tests-darwin: abandoned\ndocs-build: failure\n");
});

test.each([
  ["true", "false", 1],
  ["false", "true", 1],
  ["false", "false", 0],
] as const)(
  "the CI gate with merge queue=%s and arm64 planning changes=%s exits %d for a skipped Linux arm64 guide run",
  (mergeQueue, arm64PlanningChanges, exitCode) => {
    const result = Bun.spawnSync(
      [process.execPath, resolve(import.meta.dirname, "../../../scripts/validate-ci.ts")],
      {
        env: {
          ...process.env,
          CI_PROFILE: "guides",
          CI_BROAD: "false",
          CI_MERGE_QUEUE: mergeQueue,
          CI_ARM64_PLANNING_CHANGES: arm64PlanningChanges,
          CI_WINDOWS_APP_CHANGES: "false",
          CI_NEEDS: JSON.stringify({ "guide-scenarios-linux-arm64": { result: "skipped" } }),
        },
      },
    );

    expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({
      exitCode,
      stderr: exitCode === 1 ? "guide-scenarios-linux-arm64: skipped\n" : "",
    });
  },
);

test.each([
  ["true", 1],
  ["false", 0],
] as const)(
  "the CI gate with Windows app changes=%s exits %d when the Windows app job was skipped",
  (windowsAppChanges, exitCode) => {
    const result = Bun.spawnSync(
      [process.execPath, resolve(import.meta.dirname, "../../../scripts/validate-ci.ts")],
      {
        env: {
          ...process.env,
          CI_PROFILE: "providers",
          CI_BROAD: "false",
          CI_MERGE_QUEUE: "false",
          CI_ARM64_PLANNING_CHANGES: "false",
          CI_WINDOWS_APP_CHANGES: windowsAppChanges,
          CI_NEEDS: JSON.stringify({ "provider-integration-windows-x64": { result: "skipped" } }),
        },
      },
    );

    expect(result.exitCode).toBe(exitCode);
  },
);
