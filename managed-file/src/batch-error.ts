import { ManagedFileTransactionError, StateStoreError, fileIoReason } from "@lando/sdk/errors";
import { NativeLockError, UnsafeSentinelError } from "@lando/state-store/lock";
import { PrivateFileAccessError } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { HardlinkUnsupportedError, PathSafetyError, PublishConflictError } from "./fs-safety.ts";

export { ManagedFileTransactionError };

const DEFAULT_REMEDIATION =
  "Review the listed files and backups, resolve any conflict, then retry the command.";
const PENDING_REMEDIATION =
  "An interrupted multi-file update is pending recovery. Run a mutating command such as `lando app:config` or `lando start` to complete recovery, then retry.";
const CONFLICT_REMEDIATION =
  "A file changed outside Lando while a multi-file update was in progress. Compare conflicting files against the listed backups, resolve them, then retry.";
const HARDLINK_PUBLICATION_REMEDIATION =
  "Exclusive create publish was refused because the filesystem rejected hard links. Use a hardlink-capable filesystem.";

const clampRemediation = (text: string): string => (text.length <= 256 ? text : `${text.slice(0, 253)}...`);

const causeForReason = (
  reason: ManagedFileTransactionError["reason"],
): "filesystem" | "interrupted-checkpoint" | "invariant" => {
  switch (reason) {
    case "io":
      return "filesystem";
    case "checkpoint":
      return "interrupted-checkpoint";
    case "path":
    case "conflict":
    case "journal":
    case "lock":
    case "pending-transaction":
      return "invariant";
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
};

const defaultRemediationFor = (reason: ManagedFileTransactionError["reason"]): string => {
  switch (reason) {
    case "pending-transaction":
      return PENDING_REMEDIATION;
    case "conflict":
      return CONFLICT_REMEDIATION;
    case "io":
    case "path":
    case "journal":
    case "lock":
    case "checkpoint":
      return DEFAULT_REMEDIATION;
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
};

export interface TransactionErrorDetails {
  readonly path?: string;
  readonly remediation?: string;
  readonly detail?: string;
  readonly applied?: readonly string[];
  readonly pending?: readonly string[];
  readonly conflicting?: readonly string[];
  readonly backups?: readonly string[];
}

export const batchError = (
  reason: ManagedFileTransactionError["reason"],
  phase: ManagedFileTransactionError["phase"],
  extra: TransactionErrorDetails = {},
): ManagedFileTransactionError =>
  new ManagedFileTransactionError({
    reason,
    phase,
    path: (extra.path ?? "").slice(0, 4096),
    cause: causeForReason(reason),
    ...(extra.detail === undefined ? {} : { detail: extra.detail }),
    ...(extra.applied === undefined || extra.applied.length === 0 ? {} : { applied: [...extra.applied] }),
    ...(extra.pending === undefined || extra.pending.length === 0 ? {} : { pending: [...extra.pending] }),
    ...(extra.conflicting === undefined || extra.conflicting.length === 0
      ? {}
      : { conflicting: [...extra.conflicting] }),
    ...(extra.backups === undefined || extra.backups.length === 0 ? {} : { backups: [...extra.backups] }),
    remediation: clampRemediation(extra.remediation ?? defaultRemediationFor(reason)),
  });

const safeDiagnostic = (cause: unknown): string | undefined => {
  if (cause instanceof PrivateFileAccessError) {
    return cause.reason === "timeout"
      ? "Private file ACL worker timed out."
      : "Private file ACL enforcement or verification failed.";
  }
  if (cause instanceof NativeLockError || cause instanceof UnsafeSentinelError) return cause.message;
  const reason = fileIoReason(cause);
  return reason === "unknown" ? undefined : `Filesystem error: ${reason}.`;
};

export const storeAwareBatchError = (
  reason: ManagedFileTransactionError["reason"],
  phase: ManagedFileTransactionError["phase"],
  cause: unknown,
  path = "",
): ManagedFileTransactionError => {
  if (!(cause instanceof StateStoreError)) return batchError(reason, phase, { path });
  if (cause.reason === "newer-version") {
    return new ManagedFileTransactionError({
      reason,
      phase,
      path: (cause.path ?? path).slice(0, 4096),
      cause,
      remediation: clampRemediation(
        `A newer Lando wrote this journal (envelope version ${cause.storedVersion}; this Lando supports ${cause.supportedVersion}). Run the newer Lando or upgrade Lando, and leave the file in place.`,
      ),
    });
  }
  const detail =
    safeDiagnostic(cause.cause) ??
    (cause.lockFailure === undefined
      ? `State store failure: ${cause.reason}.`
      : `Advisory lock ${cause.lockFailure}.`);
  return batchError(reason, phase, {
    path: cause.path ?? path,
    detail,
    ...(reason === "lock" ? { remediation: cause.remediation } : {}),
  });
};

/** The transaction error for whatever a file operation threw. */
export const toBatchError = (
  phase: ManagedFileTransactionError["phase"],
  cause: unknown,
  fallbackReason: "io" | "journal" = "io",
): ManagedFileTransactionError => {
  if (cause instanceof ManagedFileTransactionError) return cause;
  if (cause instanceof PathSafetyError) {
    return batchError(cause.kind, phase, { path: cause.targetPath });
  }
  if (cause instanceof PublishConflictError) {
    return batchError("conflict", phase, { path: cause.targetPath });
  }
  if (cause instanceof HardlinkUnsupportedError) {
    return batchError("io", phase, {
      path: cause.targetPath,
      remediation: HARDLINK_PUBLICATION_REMEDIATION,
    });
  }
  const detail = safeDiagnostic(cause);
  return batchError(fallbackReason, phase, detail === undefined ? {} : { detail });
};

export const batchIO = <A>(
  phase: ManagedFileTransactionError["phase"],
  action: () => Promise<A>,
  fallbackReason: "io" | "journal" = "io",
): Effect.Effect<A, ManagedFileTransactionError> =>
  Effect.tryPromise({ try: action, catch: (cause) => toBatchError(phase, cause, fallbackReason) });
