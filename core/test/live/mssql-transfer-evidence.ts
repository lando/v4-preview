import { expect } from "bun:test";
import { decodeResultFrameEnvelope } from "./convergence-cli.ts";
import { databaseCliTimeout } from "./database-transfer-fixture.ts";

const errorTags = [
  "AppLockTimeoutError",
  "ArtifactBuildError",
  "HealthcheckError",
  "HealthcheckTimeoutError",
  "ProcessExecError",
  "ProcessTimeoutError",
  "ProviderInternalError",
  "ProviderUnavailableError",
  "ServiceExecError",
  "ServiceNotReadyError",
  "ServiceStartError",
  "SqlCommandFailedError",
] as const;
const maxEnvelopeLength = 8_192;

const failureTag = (stdout: string) => {
  try {
    const { error } = decodeResultFrameEnvelope(stdout.slice(-maxEnvelopeLength));
    const tag = error?._tag;
    if (tag !== undefined) return errorTags.find((known) => known === tag) ?? "unlisted";
  } catch {
    // A killed CLI can leave no terminal frame; do not print its partial output.
  }
  return "unavailable";
};

export const expectMssqlTransferPhaseSuccess = async (
  phase: "start" | "set-online",
  run: () => Promise<{ readonly exitCode: number; readonly stdout: string }>,
) => {
  const began = performance.now();
  const { exitCode, stdout } = await run();
  const elapsedMs = Math.round(performance.now() - began);
  const evidence = exitCode
    ? JSON.stringify({
        phase,
        exitCode,
        elapsedMs,
        timeoutMs: databaseCliTimeout,
        errorTag: failureTag(stdout),
      })
    : undefined;
  // Required CI collects this test failure even after the app directory is removed.
  expect(exitCode, evidence && `MSSQL_TRANSFER_FAILURE ${evidence}`).toBe(0);
};
