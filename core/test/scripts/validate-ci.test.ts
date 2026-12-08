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
  ["true", 1],
  ["false", 0],
] as const)(
  "the CI gate with CI_MERGE_QUEUE=%s exits %d for a skipped Linux arm64 guide run",
  (mergeQueue, exitCode) => {
    const result = Bun.spawnSync(
      [process.execPath, resolve(import.meta.dirname, "../../../scripts/validate-ci.ts")],
      {
        env: {
          ...process.env,
          CI_PROFILE: "guides",
          CI_BROAD: "false",
          CI_MERGE_QUEUE: mergeQueue,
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
