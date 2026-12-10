import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeWorkflowPerformanceReport } from "../../../scripts/workflow-performance-report.ts";
import { runWorkflowPerformance } from "../../../scripts/workflow-performance-runner.ts";

test("measures only unchanged starts on independently prepared running apps", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "workflow-noop-start-"));
  try {
    const running = new Set<string>();
    const measuredRoots: string[] = [];
    const path = join(rootDir, "report.json");
    const report = await runWorkflowPerformance({
      binary: "/fake/lando",
      rootDir,
      report: path,
      runId: "noop",
      runAttempt: 1,
      commit: "abc",
      platform: "linux-x64",
      architecture: "x64",
      runner: "ubuntu",
      binaryVersion: "4",
      runtimeVersion: "6",
      providerVersion: "4",
      fixtureSeed: "fixture-v1",
      startSampleCount: 3,
      heavySampleCount: 1,
      runCommand: (command) => {
        const root = command.env.LANDO_USER_DATA_ROOT;
        let durationMs = 100;
        let exitCode = 0;
        if (root !== undefined && command.cwd.includes("/samples/perf-noop-start-")) {
          switch (command.argv[1]) {
            case "start":
              if (running.has(root)) {
                measuredRoots.push(root);
                durationMs = [10, 30, 20][measuredRoots.length - 1] ?? 100;
              } else {
                running.add(root);
              }
              break;
            case "stop":
              running.delete(root);
              break;
            case "rebuild":
              exitCode = 1;
              break;
          }
        }
        return Promise.resolve({ id: command.id, durationMs, exitCode, stdout: "", stderr: "" });
      },
    });

    const lane = report.lanes.find((candidate) => candidate.id === "noop-start");
    expect(lane?.outcome).toBe("passed");
    expect(lane?.samples.map((sample) => sample.steps.map((step) => step.durationMs))).toEqual([
      [10],
      [30],
      [20],
    ]);
    expect(new Set(measuredRoots).size).toBe(3);
    const retained = decodeWorkflowPerformanceReport(await Bun.file(path).json());
    expect(retained.lanes.find((candidate) => candidate.id === "noop-start")?.statistics).toEqual({
      successfulSamples: 3,
      minMs: 10,
      medianMs: 20,
      p95Ms: 30,
      maxMs: 30,
    });
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
