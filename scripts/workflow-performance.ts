#!/usr/bin/env bun
import type { EventEmitter } from "node:events";
import { resolve } from "node:path";

import { valueAfter } from "./_acceptance-harness.ts";
import {
  type WorkflowPerformanceFailure,
  decodeWorkflowPerformanceReport,
  evaluateWorkflowPerformanceReport,
} from "./workflow-performance-report.ts";
import { runWorkflowPerformance } from "./workflow-performance-runner.ts";

type CliOptions = {
  readonly binary: string;
  readonly report: string;
  readonly rootDir: string;
  readonly runId: string;
  readonly runAttempt: number;
  readonly commit: string;
  readonly platform: string;
  readonly architecture: string;
  readonly runner: string;
  readonly binaryVersion: string;
  readonly runtimeVersion: string;
  readonly providerVersion: string;
  readonly fixtureSeed: string;
  readonly startSampleCount: number;
  readonly heavySampleCount: number;
  readonly failingFixtureLane?: "mysql-import" | "postgres-import";
};

class WorkflowPerformanceArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowPerformanceArgumentError";
  }
}

const required = (args: readonly string[], flag: string): string => {
  const value = valueAfter(args, flag);
  if (value === undefined || value.length === 0) {
    throw new WorkflowPerformanceArgumentError(`Missing required ${flag}.`);
  }
  return value;
};

const positiveInteger = (
  args: readonly string[],
  flag: string,
  fallback: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number => {
  const raw = valueAfter(args, flag);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new WorkflowPerformanceArgumentError(
      `${flag} must be an integer from 1 through ${String(maximum)}.`,
    );
  }
  return value;
};

const parseFailingFixtureLane = (
  value: string | undefined,
): "mysql-import" | "postgres-import" | undefined => {
  if (value === undefined || value.length === 0) return undefined;
  if (value === "mysql-import" || value === "postgres-import") return value;
  throw new WorkflowPerformanceArgumentError(
    "--failing-fixture-lane must be mysql-import or postgres-import.",
  );
};

const parseOptions = (args: readonly string[]): CliOptions => {
  const failingFixtureLane = parseFailingFixtureLane(valueAfter(args, "--failing-fixture-lane"));
  return {
    binary: resolve(required(args, "--binary")),
    report: resolve(required(args, "--report")),
    rootDir: resolve(required(args, "--root-dir")),
    runId: required(args, "--run-id"),
    runAttempt: positiveInteger(args, "--run-attempt", 1),
    commit: required(args, "--commit"),
    platform: required(args, "--platform"),
    architecture: required(args, "--architecture"),
    runner: required(args, "--runner"),
    binaryVersion: required(args, "--binary-version"),
    runtimeVersion: required(args, "--runtime-version"),
    providerVersion: required(args, "--provider-version"),
    fixtureSeed: required(args, "--fixture-seed"),
    startSampleCount: positiveInteger(args, "--start-samples", 5, 10),
    heavySampleCount: positiveInteger(args, "--heavy-samples", 3, 10),
    ...(failingFixtureLane === undefined ? {} : { failingFixtureLane }),
  };
};

const describeFailure = (failure: WorkflowPerformanceFailure): string => {
  const message = `${failure.sample} failed at ${failure.step} with exit code ${failure.exitCode}`;
  const error = failure.commandFailure;
  if (error === undefined) return message;
  const identity = [error._tag, error.cause, error.reason, error.status, error.smokeOperation];
  return `${message} (${identity.filter((field) => field !== undefined).join(" / ")})`;
};

// The automation issue quotes the final enforcement step, long after the original annotations.
// Repeat one failure per lane there. Never print a decode error containing untrusted report data.
const summarizeFailures = async (path: string) => {
  try {
    const report = decodeWorkflowPerformanceReport(await Bun.file(path).json());
    const evaluation = evaluateWorkflowPerformanceReport(report);
    if (evaluation.exitCode !== 0 && evaluation.failures.length === 0)
      process.stdout.write(`${evaluation.reason} (report status ${report.status ?? "completed"})\n`);
    const seen = new Set<string>();
    for (const failure of evaluation.failures) {
      if (seen.has(failure.lane)) continue;
      seen.add(failure.lane);
      process.stdout.write(`${describeFailure(failure)}\n`);
    }
  } catch {
    process.stderr.write("Workflow performance report unavailable or invalid.\n");
    process.exitCode = 1;
  }
};

const main = async (args: readonly string[]): Promise<void> => {
  if (args[0] === "--summarize-failures") return summarizeFailures(required(args, "--summarize-failures"));
  const options = parseOptions(args);
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const signals: EventEmitter = process;
  signals.on("SIGINT", interrupt);
  signals.on("SIGTERM", interrupt);
  const report = await runWorkflowPerformance({ ...options, signal: controller.signal }).finally(() => {
    signals.removeListener("SIGINT", interrupt);
    signals.removeListener("SIGTERM", interrupt);
  });
  const evaluation = evaluateWorkflowPerformanceReport(report);
  process.stdout.write(`${JSON.stringify({ report: options.report, ...evaluation })}\n`);
  if (process.env.GITHUB_ACTIONS === "true") {
    for (const failure of evaluation.failures)
      process.stdout.write(
        `::error title=workflow-performance ${failure.lane}::${describeFailure(failure)}\n`,
      );
    if (evaluation.exitCode !== 0 && evaluation.failures.length === 0)
      process.stdout.write(
        `::error title=workflow-performance::${evaluation.reason} (report status ${report.status ?? "completed"})\n`,
      );
  }
  process.exitCode = evaluation.exitCode;
};

if (import.meta.main) await main(process.argv.slice(2));
