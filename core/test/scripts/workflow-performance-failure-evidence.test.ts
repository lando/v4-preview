import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandResultEnvelope } from "@lando/sdk/schema";
import { Schema } from "effect";

import { runWorkflowPerformanceCommand } from "../../../scripts/workflow-performance-command.ts";
import {
  decodeWorkflowPerformanceReport,
  evaluateWorkflowPerformanceReport,
} from "../../../scripts/workflow-performance-report.ts";
import { runWorkflowPerformance } from "../../../scripts/workflow-performance-runner.ts";

test("failed sample evidence omits free-form diagnostics without authoritative secret context", async () => {
  // Given a setup failure containing a custom non-environment secret and private paths.
  const rootDir = await mkdtemp(join(tmpdir(), "workflow-performance-redaction-"));
  const reportPath = join(rootDir, "report.json");
  const secret = "custom-nonenv-secret-989";

  try {
    // When the real sample boundary retains the failed setup result.
    const report = await runWorkflowPerformance({
      report: reportPath,
      binary: "/fake/lando",
      rootDir,
      runId: "redaction",
      runAttempt: 1,
      commit: "abc123",
      platform: "linux-x64",
      architecture: "x64",
      runner: "ubuntu-24.04",
      binaryVersion: "4.0.0",
      runtimeVersion: "6.0.0",
      providerVersion: "4.0.0",
      fixtureSeed: "fixture-v1",
      startSampleCount: 1,
      heavySampleCount: 1,
      runCommand: async (command) => {
        if (command.id === "prepare:setup") {
          return {
            id: command.id,
            durationMs: 12,
            exitCode: 17,
            stdout: JSON.stringify(
              Schema.encodeSync(CommandResultEnvelope)({
                apiVersion: "v4",
                command: "meta:setup",
                ok: false,
                error: {
                  _tag: "CaError",
                  message: `setup ${secret} /var/private/lando`,
                  caId: "local",
                  remediation: "Retry CA setup.",
                  cause: {
                    _tag: "DownloadFetchError",
                    message: `failed to fetch ${secret}`,
                    urlOrigin: "https://example.test",
                    reason: "http-status",
                    status: 504,
                    remediation: "Retry the download.",
                  },
                },
                warnings: [],
                deprecations: [],
              }),
            ),
            stderr:
              "failed at /home/private/runtime C:\\Users\\private\\lando \\\\private-host\\lando$\\runtime",
            diagnostic: {
              domain: "image-pull",
              failureKind: "generic",
              transportKind: "connect",
            },
          };
        }
        return { id: command.id, durationMs: 1, exitCode: 0, stdout: "", stderr: "" };
      },
    });

    // Then command identity/status remain while all untrusted diagnostics are omitted.
    const step = report.lanes[0]?.samples[0]?.steps[0];
    expect(step).toMatchObject({ id: "prepare:setup", exitCode: 17, durationMs: 12 });
    expect(step?.stdout).toBe("");
    expect(step?.stderr).toBe("[diagnostic evidence omitted]");
    expect(step?.diagnostic).toEqual({
      domain: "image-pull",
      failureKind: "generic",
      transportKind: "connect",
    });
    const commandFailure = {
      _tag: "CaError",
      cause: "DownloadFetchError",
      reason: "http-status",
      status: 504,
    } as const;
    expect(step?.commandFailure).toEqual(commandFailure);
    const evaluation = evaluateWorkflowPerformanceReport(report);
    expect(evaluation.failures.find((failure) => failure.step === "prepare:setup")?.commandFailure).toEqual(
      commandFailure,
    );
    const rawReport = await Bun.file(reportPath).text();
    const persisted = decodeWorkflowPerformanceReport(JSON.parse(rawReport));
    expect(persisted.lanes[0]?.samples[0]?.steps[0]).toMatchObject({
      commandFailure,
      diagnostic: { domain: "image-pull", failureKind: "generic", transportKind: "connect" },
    });
    const summarize = () =>
      runWorkflowPerformanceCommand({
        id: "entry",
        cwd: rootDir,
        env: process.env,
        argv: [
          process.execPath,
          join(import.meta.dir, "../../../scripts/workflow-performance.ts"),
          "--summarize-failures",
          reportPath,
        ],
      });
    const summary = await summarize();
    expect(summary.exitCode).toBe(0);
    expect(summary.stdout).toContain(
      "perf-cold-first-start-1 failed at prepare:setup with exit code 17 (CaError / DownloadFetchError / http-status / 504)",
    );
    expect(summary.stderr).toBe("");
    await Bun.write(reportPath, rawReport.replace("DownloadFetchError", secret));
    const invalid = await summarize();
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stdout).toBe("");
    expect(invalid.stderr).toBe("Workflow performance report unavailable or invalid.\n");
    const retained = `${summary.stdout}\n${JSON.stringify(report)}\n${JSON.stringify(evaluation)}\n${rawReport}`;
    expect(retained).not.toContain(secret);
    expect(retained).not.toContain("/home/private");
    expect(retained).not.toContain("/var/private");
    expect(retained).not.toContain(JSON.stringify("C:\\Users\\private").slice(1, -1));
    expect(retained).not.toContain(JSON.stringify("\\\\private-host\\lando$").slice(1, -1));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
