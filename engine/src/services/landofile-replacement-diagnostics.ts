import { isDeepStrictEqual } from "node:util";
import type { validateLandofileReplacement } from "@lando/landofile/service";
import {
  ComposeKeyRejectedError,
  HostApprovalRequiredError,
  LandofileLoadError,
  LandofileLoadFailure,
  LandofileValidationError,
  NotImplementedError,
  landofileLoadFailures,
} from "@lando/sdk/errors";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import { REDACTED } from "@lando/sdk/secrets";
import { Context, type Effect, Schema } from "effect";

type Replacement = Parameters<typeof validateLandofileReplacement>[0];
type ReplacementFailure = Effect.Error<ReturnType<typeof validateLandofileReplacement>>;

export interface ReplacementDiagnostics {
  readonly path: ValidationIssuePath;
  /** Saved configuration without the selected value, or no proof when it cannot be removed safely. */
  readonly comparisonText: () => string | undefined;
}

export const ReplacementPolicyDiagnostics = Context.Reference<ReplacementDiagnostics | undefined>(
  "@lando/engine/ReplacementPolicyDiagnostics",
  { defaultValue: () => undefined },
);

const isLoadFailure = Schema.is(LandofileLoadFailure);
export const hasReplacementDiagnostics = (error: ReplacementFailure) =>
  error instanceof NotImplementedError ||
  error instanceof ComposeKeyRejectedError ||
  error instanceof HostApprovalRequiredError ||
  error instanceof LandofileLoadError ||
  isLoadFailure(error);

const checkValue =
  "Check the supplied value and any files it references, then retry the write. The file was left unchanged.";
const loadMessage = "The Landofile could not load with the supplied value.";

/** Emit matching diagnostics from the baseline, never the candidate's copy. */
export const projectReplacementFailure = (
  error: ReplacementFailure,
  target: Pick<Replacement, "appRoot" | "targetFile"> & Pick<ReplacementDiagnostics, "path">,
  baseline: readonly ReplacementFailure[],
): ReplacementFailure => {
  const unchanged = baseline.find((previous) => isDeepStrictEqual(error, previous));
  if (unchanged !== undefined) return unchanged;
  if (error instanceof NotImplementedError)
    return new NotImplementedError({
      commandId: error.commandId,
      message: "The supplied value uses a Landofile feature that is not supported.",
      remediation: "Use supported Landofile syntax in the value, then retry. The file was left unchanged.",
    });
  if (error instanceof ComposeKeyRejectedError)
    return new ComposeKeyRejectedError({
      source: REDACTED,
      keyPath: REDACTED,
      message: "The supplied value uses a Compose key that Lando does not support.",
      remediation: "Remove the unsupported Compose key, then retry. The file was left unchanged.",
    });
  if (error instanceof HostApprovalRequiredError) {
    const knownItems = baseline.flatMap((previous) =>
      previous instanceof HostApprovalRequiredError ? previous.items : [],
    );
    const [item, ...rest] = error.items;
    const safeItem = (entry: typeof item): typeof item =>
      knownItems.find((previous) => isDeepStrictEqual(entry, previous)) ??
      (entry.detail === undefined
        ? { kind: entry.kind, file: REDACTED, path: [] }
        : { kind: entry.kind, file: REDACTED, path: [], detail: [REDACTED] });
    return new HostApprovalRequiredError({
      appRoot: target.appRoot,
      items: [safeItem(item), ...rest.map(safeItem)],
      message: "Validating the supplied value requires project host approval.",
      remediation: "Review the relevant project settings, run `lando app:trust`, and retry the write.",
    });
  }
  if (error instanceof LandofileLoadError || isLoadFailure(error)) {
    const known = baseline.flatMap((previous) =>
      previous instanceof LandofileLoadError || isLoadFailure(previous)
        ? landofileLoadFailures(previous)
        : [],
    );
    const safeFailure = (failure: LandofileLoadFailure) =>
      known.find((previous) => isDeepStrictEqual(failure, previous)) ??
      new LandofileValidationError({
        file: target.targetFile,
        message: loadMessage,
        issues: [{ path: target.path, reason: failure._tag, message: loadMessage }],
        remediation: checkValue,
      });
    const [first, ...rest] = error instanceof LandofileLoadError ? error.failures : ([error] as const);
    return new LandofileLoadError({
      file: target.targetFile,
      message: loadMessage,
      failures: [safeFailure(first), ...rest.map(safeFailure)],
      remediation: checkValue,
    });
  }
  return error;
};
