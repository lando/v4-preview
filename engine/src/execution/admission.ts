import { hostPathIsAbsolute } from "@lando/paths/host-directory";
import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import type { ExecutionPolicy } from "@lando/sdk/execution";
import { Cause, Context, Effect } from "effect";

export type AdmissionError = ExecutionPolicyError | ExecutionSessionClosedError;
export const isAdmissionError = (error: unknown): error is AdmissionError =>
  error instanceof ExecutionPolicyError || error instanceof ExecutionSessionClosedError;

export const hasAdmissionFailure = (cause: Cause.Cause<unknown>) =>
  // A release defect can turn the original typed refusal into a Die. Stop
  // dispatch in either case without reclassifying the cause for reporting.
  cause.reasons.some((reason) =>
    Cause.isFailReason(reason)
      ? isAdmissionError(reason.error)
      : Cause.isDieReason(reason) && isAdmissionError(reason.defect),
  );

type HostKind = Extract<ExecutionPolicy["operations"][number], "host-argv" | "host-shell">;
type HostPreflight = (kind: HostKind) => Effect.Effect<void, AdmissionError>;
type HostDecision = (kind: HostKind, cwd: string) => Effect.Effect<string, AdmissionError>;

const denied = () =>
  new ExecutionPolicyError({
    message: "Host execution is not authorized for this invocation.",
    remediation: "Grant the requested host operation and an authorized source directory.",
  });

/** Snapshot operation grants and consult the owner's live scope at preflight and dispatch.
 * Dispatch also checks the pinned directory. Its caller resolves cwd against its own root. */
export const makeHostDecision = (
  operations: ExecutionPolicy["operations"],
  ensureOpen: Effect.Effect<void, ExecutionSessionClosedError>,
  sourceDirectory: (cwd: string) => Effect.Effect<string, ExecutionPolicyError>,
): { readonly preflightHost: HostPreflight; readonly authorizeHost: HostDecision } => {
  const grants = new Set(operations.filter((kind) => kind === "host-argv" || kind === "host-shell"));
  const preflightHost: HostPreflight = Effect.fnUntraced(function* (kind) {
    yield* ensureOpen;
    if (!grants.has(kind)) return yield* denied();
  });
  const authorizeHost: HostDecision = Effect.fnUntraced(function* (kind, cwd) {
    yield* preflightHost(kind);
    if (!hostPathIsAbsolute(cwd)) return yield* denied();
    const canonical = yield* sourceDirectory(cwd);
    yield* ensureOpen;
    if (!hostPathIsAbsolute(canonical)) return yield* denied();
    return canonical;
  });
  return { preflightHost, authorizeHost };
};

/**
 * Private invocation state, never a retained service. A receiver needs the caller's
 * live decision, not a snapshot of grants taken when the app was opened.
 * No session installs this until admission is implemented at the receivers.
 */
interface InvocationAdmission {
  readonly preflightHost?: HostPreflight;
  readonly authorizeHost?: HostDecision;
  readonly authorizeSecret: (reference: string) => Effect.Effect<void, AdmissionError>;
}

export const ExecutionAdmission = Context.Reference<InvocationAdmission | undefined>(
  "@lando/engine/ExecutionAdmission",
  { defaultValue: () => undefined },
);

/** Only an absent invocation retains legacy dispatch. A secret-only decision cannot grant host work. */
export const authorizeHost: HostDecision = Effect.fnUntraced(function* (kind, cwd) {
  const admission = yield* ExecutionAdmission;
  if (admission === undefined) return cwd;
  if (!admission.authorizeHost) return yield* denied();
  return yield* admission.authorizeHost(kind, cwd);
});

/** Decide only the operation kind. Dispatch still authorizes its own source directory. */
export const preflightHost: HostPreflight = Effect.fnUntraced(function* (kind) {
  const admission = yield* ExecutionAdmission;
  if (admission === undefined) return;
  if (!admission.preflightHost) return yield* denied();
  yield* admission.preflightHost(kind);
});
