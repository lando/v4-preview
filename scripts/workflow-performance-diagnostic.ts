import { CommandResultEnvelope, StreamFrame } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

import { type FileSyncStatus, SetupResultSchema } from "../core/src/cli/commands/setup/setup-inputs.ts";
import {
  FAILURE_EVIDENCE_PREFIX,
  FailureEvidenceSchema,
  type ImagePullFailureDiagnostic,
} from "../core/src/cli/failure-diagnostic.ts";

// Keep this vocabulary closed: even an error tag or a transport code can be arbitrary plugin text.
const FailureTag = Schema.Literals([
  "CaError",
  "LandofileNotFoundError",
  "CommandInputValidationError",
  "SqlDumpNotFoundError",
  "DownloadFetchError",
  "DownloadChecksumError",
  "DownloadSizeMismatchError",
  "ToolManifestError",
  "ToolExtractError",
  "ToolInstallPathError",
  "HttpTrustError",
  "ProviderUnavailableError",
  "ProviderInternalError",
  "ContainerTransportError",
  "SetupStepFailedError",
  "HostChangeFailedError",
  "ArtifactBuildError",
  "BuildPhaseFailedError",
  "BuildStepFailedError",
  "ServiceStartError",
  "ServiceNotReadyError",
  "ServiceExecError",
  "ToolingExecError",
  "ProxyApplyError",
  "DataTransferError",
  "SqlCommandFailedError",
  "SqlDumpIncompleteError",
  "SqlDumpIncompatibleError",
  "SqlDumpCompressionError",
  "SqlCredentialApplyError",
  "SqlCredentialAdminAuthError",
  "SqlRecoveryOperationError",
]);
const Reason = Schema.Literals([
  "connection-reset",
  "connection-refused",
  "timeout",
  "dns-temporary",
  "host-not-found",
  "network-unreachable",
  "tls-handshake",
  "trust",
  "redirect",
  "http-status",
  "transport",
  "exit",
  "protocol",
  "provider",
  "stdout-limit",
  "insufficient-privilege",
  "admin-password-required",
]);
const HttpStatus = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 }));
const SmokeOperation = Schema.Literals(["base-image", "run", "build", "health", "resource-limits"]);

export const CommandFailureSchema = Schema.Struct({
  _tag: FailureTag,
  cause: Schema.optionalKey(FailureTag),
  reason: Schema.optionalKey(Reason),
  status: Schema.optionalKey(HttpStatus),
  smokeOperation: Schema.optionalKey(SmokeOperation),
});

const isStreamFrame = Schema.is(StreamFrame);
const isCommandResultEnvelope = Schema.is(CommandResultEnvelope);
const isFailureTag = Schema.is(FailureTag);
const isReason = Schema.is(Reason);
const isHttpStatus = Schema.is(HttpStatus);
const isSmokeOperation = Schema.is(SmokeOperation);
const isCause = Schema.is(
  Schema.Struct({
    _tag: FailureTag,
    reason: Schema.optionalKey(Schema.Unknown),
    status: Schema.optionalKey(Schema.Unknown),
    smokeOperation: Schema.optionalKey(Schema.Unknown),
  }),
);

/** Only the terminal envelope owns the command failure. Ignore earlier frames and other output. */
export const commandFailureFromStdout = (stdout: string): typeof CommandFailureSchema.Type | undefined => {
  const tail = stdout
    .trimEnd()
    .replace(/\n\[truncated\]$/u, "")
    .trimEnd();
  const line = tail.slice(tail.lastIndexOf("\n") + 1);
  if (!line) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  const envelope =
    isStreamFrame(parsed) && parsed._tag === "result"
      ? parsed.envelope
      : isCommandResultEnvelope(parsed)
        ? parsed
        : undefined;
  const error = envelope?.ok === false ? envelope.error : undefined;
  if (!error || !isFailureTag(error._tag)) return undefined;
  const nested =
    error._tag === "BuildPhaseFailedError" && Array.isArray(error.failures) ? error.failures[0] : error.cause;
  const cause = isCause(nested) ? nested : undefined;
  const reason = cause && isReason(cause.reason) ? cause.reason : error.reason;
  const status = cause && isHttpStatus(cause.status) ? cause.status : error.status;
  const smokeOperation = isSmokeOperation(error.smokeOperation)
    ? error.smokeOperation
    : cause?.smokeOperation;
  return {
    _tag: error._tag,
    ...(cause ? { cause: cause._tag } : {}),
    ...(isReason(reason) ? { reason } : {}),
    ...(isHttpStatus(status) ? { status } : {}),
    ...(isSmokeOperation(smokeOperation) ? { smokeOperation } : {}),
  };
};

export const imagePullDiagnosticFromStderr = (stderr: string): ImagePullFailureDiagnostic | undefined => {
  for (const line of stderr.split(/\r?\n/u)) {
    const marker = line.indexOf(FAILURE_EVIDENCE_PREFIX);
    if (marker < 0) continue;
    const encoded = line.slice(marker + FAILURE_EVIDENCE_PREFIX.length).trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(encoded);
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      continue;
    }
    const decoded = Schema.decodeUnknownResult(FailureEvidenceSchema)(parsed);
    if (Result.isSuccess(decoded) && decoded.success.imagePull !== undefined)
      return decoded.success.imagePull;
  }
  return undefined;
};

export const setupFileSyncStatusFromStdout = (stdout: string): FileSyncStatus | undefined => {
  for (const line of stdout.split(/\r?\n/u)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      continue;
    }
    const envelope = Schema.decodeUnknownResult(CommandResultEnvelope)(parsed);
    if (Result.isFailure(envelope) || envelope.success.command !== "meta:setup" || !envelope.success.ok)
      continue;
    const result = Schema.decodeUnknownResult(SetupResultSchema)(envelope.success.result);
    if (Result.isSuccess(result) && !result.success.dryRun) return result.success.fileSyncStatus;
  }
  return undefined;
};
