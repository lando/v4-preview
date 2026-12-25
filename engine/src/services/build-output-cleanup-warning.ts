import type { LandoCommandWarning } from "@lando/sdk/schema";
import type { Effect } from "effect";
import { publishCommandWarnings } from "./command-warnings.ts";

interface BuildOutputCleanupFailureBase {
  readonly providerId: string;
  readonly message: string;
  readonly redact?: (text: string) => string;
}

/**
 * Which build-record store could not be read. One owner has two of them, so an artifact failure and
 * an app failure are two warnings; `composite` names a cleanup that failed before it reached one.
 */
type BuildOutputCleanupPhase = "artifact" | "app" | "composite";

/**
 * What a best-effort cleanup failed on decides what a user can do about it. A records read names
 * its owner and store; a directory names itself. Only removing the whole build output makes
 * deleting a path the remedy, because a swept directory can still hold the transcripts an index
 * references.
 */
type BuildOutputCleanupFailure =
  | (BuildOutputCleanupFailureBase & {
      readonly kind: "index";
      readonly owner: string;
      readonly phase: BuildOutputCleanupPhase;
    })
  | (BuildOutputCleanupFailureBase & { readonly kind: "remove" | "sweep"; readonly path: string });

const cleanupRetryRemediation = "Fix the reported error; the next build or sweep retries cleanup.";

const cleanupFailureWarning = (input: BuildOutputCleanupFailure): LandoCommandWarning => {
  const message = input.redact === undefined ? input.message : input.redact(input.message);
  const base = { code: "LANDO_BUILD_OUTPUT_CLEANUP_FAILED" as const, message };
  switch (input.kind) {
    case "index":
      return {
        ...base,
        remediation: cleanupRetryRemediation,
        // The owner is the same for both stores, so the phase keeps them two warnings.
        context: { provider: input.providerId, owner: input.owner, phase: input.phase },
      };
    case "remove":
      return {
        ...base,
        remediation: "Delete the reported path manually or fix its permissions, then rebuild.",
        context: { provider: input.providerId, path: input.path },
      };
    case "sweep":
      return {
        ...base,
        remediation: cleanupRetryRemediation,
        context: { provider: input.providerId, path: input.path },
      };
    default:
      return input satisfies never;
  }
};

export const warnBuildOutputCleanupFailure = (input: BuildOutputCleanupFailure): Effect.Effect<void> =>
  publishCommandWarnings([cleanupFailureWarning(input)]);
