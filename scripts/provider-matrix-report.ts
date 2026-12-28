import { bounded, writeJsonReport } from "./_acceptance-harness.ts";
import type { ProviderAcceptanceCellPlan, ProviderAcceptanceCheckPlan } from "./provider-matrix-plan.ts";
import { withLiveTestAdmission } from "./test-live-environment.ts";
import { withRunnerOwnedTestRoots } from "./test-preload-roots.ts";

type ProviderAcceptanceOutcome = "passed" | "failed" | "skipped";

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface ProviderAcceptanceEvidence {
  readonly id: string;
  readonly command: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface ProviderAcceptanceCheckReport {
  readonly id: string;
  readonly label: string;
  readonly outcome: Exclude<ProviderAcceptanceOutcome, "skipped">;
  readonly command: readonly string[];
  readonly evidence: ProviderAcceptanceEvidence;
}

interface ProviderAcceptanceSkip {
  readonly reason: string;
  readonly blocksRelease: boolean;
}

interface ProviderAcceptanceReport {
  readonly schemaVersion: 1;
  readonly cellId: string;
  readonly provider: string;
  readonly engine: string;
  readonly platform: string;
  readonly releaseBlocking: boolean;
  readonly outcome: ProviderAcceptanceOutcome;
  readonly checks: readonly ProviderAcceptanceCheckReport[];
  readonly skip?: ProviderAcceptanceSkip;
}

interface ProviderAcceptancePrerequisites {
  readonly available: boolean;
  readonly reason?: string;
}

interface ProviderAcceptancePreflightInput {
  readonly cell: ProviderAcceptanceCellPlan;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly isSocket: (path: string) => boolean;
  readonly isCommand?: (command: string) => boolean;
}

export interface RunProviderAcceptanceCellInput {
  readonly cell: ProviderAcceptanceCellPlan;
  readonly runCommand: (command: readonly string[]) => Promise<CommandResult>;
  readonly prerequisites?: ProviderAcceptancePrerequisites;
}

export interface WriteProviderAcceptanceReportInput {
  readonly report: ProviderAcceptanceReport;
  readonly path: string;
}

interface ProviderAcceptanceEvaluation {
  readonly exitCode: 0 | 1;
  readonly reason: string;
}

const skippedReport = (
  cell: ProviderAcceptanceCellPlan,
  skip: ProviderAcceptanceSkip,
): ProviderAcceptanceReport => ({
  schemaVersion: 1,
  cellId: cell.id,
  provider: cell.provider,
  engine: cell.engine,
  platform: cell.platform,
  releaseBlocking: cell.releaseBlocking,
  outcome: "skipped",
  checks: [],
  skip,
});

/** `bun test` exits 0 when every test in the file skipped, which proves nothing. */
const ranTests = ({ stderr }: CommandResult): boolean =>
  /^\s*[1-9]\d* pass\s*$/mu.test(Bun.stripANSI(stderr));

const checkReport = (
  cell: ProviderAcceptanceCellPlan,
  check: ProviderAcceptanceCheckPlan,
  result: CommandResult,
): ProviderAcceptanceCheckReport => ({
  id: check.id,
  label: check.label,
  outcome: result.exitCode === 0 && ranTests(result) ? "passed" : "failed",
  command: check.command,
  evidence: {
    id: `${cell.id}.${check.id}`,
    command: check.command,
    exitCode: result.exitCode,
    stdout: bounded(result.stdout),
    stderr: bounded(result.stderr),
  },
});

const missingPrerequisiteSkip = (
  cell: ProviderAcceptanceCellPlan,
  prerequisites: ProviderAcceptancePrerequisites,
): ProviderAcceptanceReport | undefined => {
  if (prerequisites.available) return undefined;
  return skippedReport(cell, {
    reason: prerequisites.reason ?? "Required provider acceptance prerequisite was not available.",
    blocksRelease: cell.releaseBlocking,
  });
};

const dockerSocketPath = (value: string): string =>
  value.startsWith("unix://") ? value.slice("unix://".length) : value;

export const preflightProviderAcceptanceCell = ({
  cell,
  env,
  platform,
  isSocket,
  isCommand = (command) => Bun.which(command) !== null,
}: ProviderAcceptancePreflightInput): ProviderAcceptancePrerequisites => {
  if (platform !== cell.platform) {
    return { available: false, reason: `${cell.id} requires ${cell.platform}, received ${platform}.` };
  }
  if (cell.requiredEnv === undefined) return { available: true };
  const value = env[cell.requiredEnv];
  if (cell.requiredEnvValue !== undefined) {
    if (value !== cell.requiredEnvValue) {
      return { available: false, reason: `${cell.requiredEnv}=${cell.requiredEnvValue} is required.` };
    }
  } else if (value === undefined || value.length === 0) {
    return { available: false, reason: `${cell.requiredEnv} was not set.` };
  }
  if (cell.requiredCommand !== undefined) {
    const command = env[cell.requiredCommand.env] || cell.requiredCommand.defaultValue;
    if (!isCommand(command)) {
      return { available: false, reason: `${cell.requiredCommand.label} was not found.` };
    }
    return { available: true };
  }
  if (cell.requiredEnvValue !== undefined) return { available: true };
  const socketPath = cell.provider === "docker" ? dockerSocketPath(value) : value;
  return isSocket(socketPath)
    ? { available: true }
    : { available: false, reason: `${cell.requiredEnv} is not a socket: ${value}` };
};

export const runProviderAcceptanceCell = async ({
  cell,
  runCommand,
  prerequisites = { available: true },
}: RunProviderAcceptanceCellInput): Promise<ProviderAcceptanceReport> => {
  const skipped = missingPrerequisiteSkip(cell, prerequisites);
  if (skipped !== undefined) return skipped;

  const checks: ProviderAcceptanceCheckReport[] = [];
  for (const check of cell.checks) {
    checks.push(checkReport(cell, check, await runCommand(check.command)));
  }
  return {
    schemaVersion: 1,
    cellId: cell.id,
    provider: cell.provider,
    engine: cell.engine,
    platform: cell.platform,
    releaseBlocking: cell.releaseBlocking,
    outcome: checks.every((check) => check.outcome === "passed") ? "passed" : "failed",
    checks,
  };
};

export const evaluateProviderAcceptanceReport = (
  report: ProviderAcceptanceReport,
): ProviderAcceptanceEvaluation => {
  const cell = report.releaseBlocking ? "release-blocking cell" : "advisory cell";
  switch (report.outcome) {
    case "passed":
      return { exitCode: 0, reason: `${cell} passed` };
    case "failed":
      return { exitCode: 1, reason: `${cell} failed` };
    // The workflow skips the job of a cell that has no runner, so a cell that got one must run.
    case "skipped":
      return { exitCode: 1, reason: `${cell} skipped` };
    default:
      return assertNever(report.outcome);
  }
};

export const writeProviderAcceptanceReport = async ({
  report,
  path,
}: WriteProviderAcceptanceReportInput): Promise<void> => {
  await writeJsonReport(path, report);
};

export const runBunCommand = (command: readonly string[]): Promise<CommandResult> =>
  withRunnerOwnedTestRoots({ env: withLiveTestAdmission(process.env, true), live: false }, async (env) => {
    const proc = Bun.spawn({ cmd: Array.from(command), env, stdout: "pipe", stderr: "pipe" });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  });

const assertNever = (value: never): never => {
  throw new Error(`Unexpected provider acceptance outcome: ${String(value)}`);
};
