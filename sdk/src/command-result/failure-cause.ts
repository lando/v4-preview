import { Cause, Context } from "effect";
import { LandoInternalError } from "../errors/internal.ts";
import type { FailureRole } from "../schema/failure-role.ts";
import type { WorkspaceReceipt } from "../schema/workspace.ts";
import { internalErrorReportGuidance, isDiagnosticError } from "./diagnostic.ts";
import { storageWorkRecovery } from "./storage-recovery.ts";

/** Reason-local metadata, never inferred from cause ordering. */
export class FailureRoleAnnotation extends Context.Service<FailureRoleAnnotation, FailureRole>()(
  "@lando/sdk/FailureRoleAnnotation",
) {}

/**
 * Marks a defect that Lando made from a typed failure on purpose (`failureDefectCause`), so projection
 * never reads it as a typed failure that Effect elected into a defect.
 */
export class ConvertedDefectAnnotation extends Context.Service<ConvertedDefectAnnotation, true>()(
  "@lando/sdk/ConvertedDefectAnnotation",
) {}

export type FailureContext = Readonly<Record<string, string | readonly string[]>>;

export const FailureContextAnnotation = Context.Service<FailureContext>(
  "@lando/sdk/FailureContextAnnotation",
);
export const WorkspaceReceiptAnnotation = Context.Service<WorkspaceReceipt>(
  "@lando/sdk/WorkspaceReceiptAnnotation",
);

export interface ProjectedFailure {
  readonly error: unknown;
  readonly failureContext?: FailureContext;
  readonly workspaceReceipt?: WorkspaceReceipt;
  readonly additionalErrors: ReadonlyArray<{ readonly role: FailureRole; readonly error: unknown }>;
}

/**
 * How the primary was classified. `fail`: a typed `Fail` reason. `elected`: a typed failure that Effect
 * turned into a `Die` because a finalizer or sibling also died. `defect`: an unexpected defect.
 * `none`: the Cause holds no `Fail` or `Die` reason, such as an interruption.
 */
export type FailureOutcome<E = unknown> = ProjectedFailure & { readonly _tag: "failure" } & (
    | { readonly kind: "typed"; readonly source: "fail"; readonly error: E }
    | { readonly kind: "typed"; readonly source: "elected" }
    | { readonly kind: "defect" | "none" }
  );

export const roleOf = (reason: Cause.Reason<unknown>): FailureRole | undefined =>
  Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation);

const isConvertedDefect = (reason: Cause.Reason<unknown>): boolean =>
  Context.getOrUndefined(Cause.reasonAnnotations(reason), ConvertedDefectAnnotation) === true;

export const unscopedFailureReason = <E>(cause: Cause.Cause<E>): Cause.Reason<E> | undefined => {
  const [reason] = cause.reasons;
  return cause.reasons.length === 1 && reason !== undefined && roleOf(reason) === undefined
    ? reason
    : undefined;
};
interface ClassifiedPrimary<E> {
  readonly reason: Cause.Fail<E> | Cause.Die;
  readonly typed?: "elected";
}

/**
 * Effect turns every typed `Fail` into a `Die` (keeping its error and annotations) once a Cause also holds a
 * defect, so a typed primary can arrive as a `Die`. Such a Cause always has at least two `Die` reasons; a lone
 * `orDie` has one. A role-less `Die` that Lando did not convert itself and that carries a diagnostic error is
 * read back as the typed failure it was.
 */
const isElectedTypedFailure = <E>(
  cause: Cause.Cause<E>,
  reason: Cause.Reason<E>,
  index: number,
): reason is Cause.Die =>
  Cause.isDieReason(reason) &&
  roleOf(reason) === undefined &&
  !isConvertedDefect(reason) &&
  isDiagnosticError(reason.defect) &&
  cause.reasons.some((other, otherIndex) => otherIndex !== index && Cause.isDieReason(other));

export const classifyPrimary = <E>(cause: Cause.Cause<E>): ClassifiedPrimary<E> | undefined => {
  const unscoped = (reason: Cause.Reason<E>) => roleOf(reason) === undefined;
  const fail = cause.reasons.find(
    (reason): reason is Cause.Fail<E> => Cause.isFailReason(reason) && unscoped(reason),
  );
  if (fail !== undefined) return { reason: fail };
  const elected = cause.reasons.find((reason, index) => isElectedTypedFailure(cause, reason, index));
  if (elected !== undefined) return { reason: elected, typed: "elected" };
  const defect = cause.reasons.find(
    (reason): reason is Cause.Die => Cause.isDieReason(reason) && unscoped(reason),
  );
  if (defect !== undefined) return { reason: defect };
  const scopedFail = cause.reasons.find(Cause.isFailReason);
  if (scopedFail !== undefined) return { reason: scopedFail };
  const scopedDefect = cause.reasons.find(Cause.isDieReason);
  return scopedDefect === undefined ? undefined : { reason: scopedDefect };
};

/** The reason the projection reports as primary, or `undefined` when the Cause has no Fail or Die. */
export const primaryFailureReason = <E>(cause: Cause.Cause<E>): Cause.Reason<E> | undefined =>
  classifyPrimary(cause)?.reason;

export const failureOutcomeFromCause = <E>(
  cause: Cause.Cause<E>,
  projectDefect: (defect: unknown) => unknown = (defect) => defect,
): FailureOutcome<E> => {
  const primary = classifyPrimary(cause);
  const additionalErrors = cause.reasons.flatMap((reason) => {
    if (reason === primary?.reason || Cause.isInterruptReason(reason)) return [];
    return [
      {
        role: roleOf(reason) ?? "peer",
        error: Cause.isFailReason(reason) ? reason.error : projectDefect(reason.defect),
      },
    ];
  });
  const contextReason = primary?.reason ?? cause.reasons[0];
  const context =
    contextReason === undefined
      ? undefined
      : Context.getOrUndefined(Cause.reasonAnnotations(contextReason), FailureContextAnnotation);
  const receipt =
    primary === undefined
      ? undefined
      : Context.getOrUndefined(Cause.reasonAnnotations(primary.reason), WorkspaceReceiptAnnotation);
  const extras = {
    additionalErrors,
    ...(context === undefined ? {} : { failureContext: context }),
    ...(receipt === undefined ? {} : { workspaceReceipt: receipt }),
  };
  if (primary === undefined) return { _tag: "failure", kind: "none", error: Cause.squash(cause), ...extras };
  const { reason, typed } = primary;
  switch (reason._tag) {
    case "Fail":
      return { _tag: "failure", kind: "typed", source: "fail", error: reason.error, ...extras };
    case "Die": {
      if (typed === "elected")
        return { _tag: "failure", kind: "typed", source: "elected", error: reason.defect, ...extras };
      const error = projectDefect(reason.defect);
      const recovery = storageWorkRecovery(context);
      const presentation =
        recovery !== undefined && error !== reason.defect && error instanceof LandoInternalError
          ? new LandoInternalError({
              message: error.message,
              remediation: `${recovery.remediation} ${recovery.diagnostics} ${internalErrorReportGuidance}`,
            })
          : error;
      return { _tag: "failure", kind: "defect", error: presentation, ...extras };
    }
    default:
      return reason satisfies never;
  }
};
