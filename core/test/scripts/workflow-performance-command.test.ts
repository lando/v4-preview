import { describe, expect, test } from "bun:test";

import {
  DEFAULT_WORKFLOW_PERFORMANCE_SAMPLE_TIMEOUT_MS,
  DRUPAL_JOURNEY_SAMPLE_TIMEOUT_MS,
  DRUPAL_JOURNEY_START_TIMEOUT_MS,
  runWorkflowPerformanceCommand,
  timeoutMsForPerformanceCommand,
  workflowPerformanceDeadlineRunner,
} from "../../../scripts/workflow-performance-command.ts";
import { commandFailureFromStdout } from "../../../scripts/workflow-performance-diagnostic.ts";
import { buildMeasuredCommands } from "../../../scripts/workflow-performance-measurement.ts";
import { buildWorkflowPerformancePlan } from "../../../scripts/workflow-performance-plan.ts";

describe("workflow performance command runner", () => {
  test("kills and reaps a stalled child while retaining its failure evidence", async () => {
    // Given a real child that ignores graceful termination and emits evidence.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    // When its command deadline expires (the external abort bounds the red test). The deadline leaves
    // a loaded machine time to start the child and print.
    const result = await runWorkflowPerformanceCommand({
      id: "prepare:start",
      argv: [
        process.execPath,
        "-e",
        "process.on('SIGTERM',()=>{}); process.stdout.write(String(process.pid)); process.stderr.write('stalled'); setTimeout(()=>process.exit(7),30000)",
      ],
      cwd: import.meta.dir,
      env: process.env,
      timeoutMs: 2_000,
      signal: controller.signal,
    });
    clearTimeout(timer);
    // Then this is a timeout, not a fast successful sample.
    expect(result.exitCode).toBe(124);
    expect(result.stderr).toContain("stalled");
    expect(result.durationMs).toBeGreaterThanOrEqual(2_000);
    expect(result.durationMs).toBeLessThan(10_000);
    expect(() => process.kill(Number(result.stdout), 0)).toThrow();
  }, 15_000);
  test("records duration and preserves a nonzero correctness failure", async () => {
    const result = await runWorkflowPerformanceCommand({
      id: "prepare:failure",
      argv: [process.execPath, "-e", "process.stderr.write('fixture rejected'); process.exit(7)"],
      cwd: import.meta.dir,
      env: process.env,
    });
    expect(result.exitCode).toBe(7);
    expect(result.stderr).toBe("fixture rejected");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("bounds subprocess evidence", async () => {
    const result = await runWorkflowPerformanceCommand({
      id: "info",
      argv: [process.execPath, "-e", "process.stdout.write('x'.repeat(13000))"],
      cwd: import.meta.dir,
      env: process.env,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.endsWith("\n[truncated]")).toBe(true);
  });

  test("keeps a terminal result intact across chunks after a long progress stream", async () => {
    const envelope = JSON.stringify({
      apiVersion: "v4",
      command: "db:import",
      ok: false,
      warnings: [],
      deprecations: [],
      error: { _tag: "SqlCommandFailedError", message: "failed", remediation: "Check the fixture." },
    });
    const result = await runWorkflowPerformanceCommand({
      id: "db:import",
      argv: [
        process.execPath,
        "-e",
        `
        process.stdout.write("x".repeat(13000) + "\\n" + ${JSON.stringify(envelope.slice(0, 50))});
        await Bun.sleep(30);
        console.log(${JSON.stringify(envelope.slice(50))});
        process.exitCode = 1;
      `,
      ],
      cwd: import.meta.dir,
      env: process.env,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.endsWith("\n[truncated]")).toBe(true);
    expect(commandFailureFromStdout(result.stdout)).toEqual({ _tag: "SqlCommandFailedError" });
  });

  test("captures a closed image-pull diagnostic before raw stderr is omitted", async () => {
    // Given a child emits one private closed failure-evidence payload and unrelated raw text.
    const evidence = JSON.stringify({
      causes: [],
      imagePull: {
        domain: "image-pull",
        failureKind: "registry-auth",
        httpStatus: 401,
        transportKind: "http",
      },
    });

    // When the real command runner captures the child.
    const result = await runWorkflowPerformanceCommand({
      id: "prepare:setup",
      argv: [
        process.execPath,
        "-e",
        `process.stderr.write(${JSON.stringify(`failure-cause-evidence ${evidence}\nraw secret text`)})`,
      ],
      cwd: import.meta.dir,
      env: process.env,
    });

    // Then only the closed diagnosis is projected into the structured result.
    expect(JSON.stringify(result)).toContain(
      '"diagnostic":{"domain":"image-pull","failureKind":"registry-auth","httpStatus":401,"transportKind":"http"}',
    );
  });

  test("assigns bounded phase-specific budgets that fit the 360-minute job", () => {
    expect(timeoutMsForPerformanceCommand("prepare:setup")).toBe(180_000);
    expect(timeoutMsForPerformanceCommand("prepare:pre-pull")).toBe(180_000);
    expect(timeoutMsForPerformanceCommand("prepare:start")).toBe(180_000);
    expect(timeoutMsForPerformanceCommand("start")).toBe(180_000);
    expect(timeoutMsForPerformanceCommand("rebuild")).toBe(180_000);
    expect(timeoutMsForPerformanceCommand("db:import")).toBe(120_000);
    expect(timeoutMsForPerformanceCommand("prepare:import")).toBe(120_000);
    expect(timeoutMsForPerformanceCommand("prepare:snapshot")).toBe(120_000);
    expect(DEFAULT_WORKFLOW_PERFORMANCE_SAMPLE_TIMEOUT_MS).toBe(900_000);
    expect(DEFAULT_WORKFLOW_PERFORMANCE_SAMPLE_TIMEOUT_MS).toBeLessThan(360 * 60_000);
    // Drupal scaffold-on-start is lane-local; global start and sample defaults stay put.
    expect(timeoutMsForPerformanceCommand("start")).toBe(180_000);
    expect(DRUPAL_JOURNEY_START_TIMEOUT_MS).toBe(900_000);
    expect(DRUPAL_JOURNEY_START_TIMEOUT_MS).toBeGreaterThan(timeoutMsForPerformanceCommand("start"));
    expect(DRUPAL_JOURNEY_SAMPLE_TIMEOUT_MS).toBe(1_800_000);
    expect(DRUPAL_JOURNEY_SAMPLE_TIMEOUT_MS).toBeGreaterThan(DEFAULT_WORKFLOW_PERFORMANCE_SAMPLE_TIMEOUT_MS);
    expect(DRUPAL_JOURNEY_SAMPLE_TIMEOUT_MS).toBeLessThan(360 * 60_000);
  });

  test("gives Drupal site installation a five-minute command deadline", () => {
    const lane = buildWorkflowPerformancePlan({ runId: "inputs" }).lanes.find(
      (lane) => lane.id === "drupal-journey",
    );
    if (lane === undefined) throw new Error("missing Drupal journey lane");
    const commands = buildMeasuredCommands({ lane, binary: "/lando", appRoot: "/app", env: {} });
    expect(commands.find((command) => command.id === "site-install")?.timeoutMs).toBe(300_000);
  });

  test("deadline runner uses the phase budget unless a command timeout is set", async () => {
    const seen: number[] = [];
    const run = workflowPerformanceDeadlineRunner({
      sampleTimeoutMs: 600_000,
      runCommand: async (command) => {
        seen.push(command.timeoutMs ?? 0);
        return { id: command.id, durationMs: 1, exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await run({
      id: "prepare:setup",
      argv: [process.execPath, "-e", ""],
      cwd: import.meta.dir,
      env: process.env,
    });
    await run({
      id: "db:import",
      argv: [process.execPath, "-e", ""],
      cwd: import.meta.dir,
      env: process.env,
    });
    expect(seen[0]).toBe(180_000);
    expect(seen[1]).toBe(120_000);
  });
});
