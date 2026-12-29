import { causeRemediation } from "@lando/sdk/command-result";
import { ProviderCapabilityError } from "@lando/sdk/errors";
import type { ProviderError } from "@lando/sdk/services";
import { volumeHoldersAdvice } from "./ephemeral-data-helpers.ts";
import type { QuietVolumeHolder } from "./quiet-volume.ts";
import { snapshotRecoveryAdvice } from "./snapshot-engine.ts";

/** Why an interrupted publication could not be finished. The record stays in every case. */
export type InterruptedPublicationRefusal = { readonly kind: "refused" } & (
  | { readonly reason: "held"; readonly holders: ReadonlyArray<QuietVolumeHolder> }
  | { readonly reason: "helper-unavailable"; readonly cause: unknown }
  | {
      readonly reason: "helper-failed";
      readonly exitCode?: number;
      readonly stderrTail?: string;
      readonly cause?: unknown;
    }
  | {
      readonly reason: "observation-failed";
      readonly step: "record" | "volume" | "holders" | "container";
      readonly cause?: unknown;
    }
  | { readonly reason: "volume-moved" }
  | { readonly reason: "engine-unverified"; readonly cause?: ProviderError }
  | { readonly reason: "engine-unavailable"; readonly cause: unknown }
  | { readonly reason: "lock-not-held" }
);

/**
 * Why an interrupted publication is still unfinished, as a clause, and what to do about it. Without
 * `continueWith` the caller changed nothing, and retrying is enough unless the restore may have committed.
 */
export const interruptedPublicationRefusalText = (
  refusal: InterruptedPublicationRefusal,
  continueWith?: string,
): { readonly reason: string; readonly remediation: string; readonly beforeStart?: string } => {
  const next = continueWith ?? "retry";
  const causeAdvice = (cause: unknown) => {
    const advice = causeRemediation(cause);
    return advice === undefined || continueWith === undefined ? advice : `${advice} Then ${next}.`;
  };
  switch (refusal.reason) {
    case "engine-unavailable":
    case "engine-unverified": {
      const unavailable = refusal.reason === "engine-unavailable";
      // Runtime repair advice may end with a retry that is unsafe once publication has begun.
      const repair =
        causeRemediation(refusal.cause)?.replace(
          /(?:, then (?:retry(?: the command)?|try again)| and try again)\./gu,
          ".",
        ) ?? "Run `lando doctor` to check the container runtime.";
      const beforeStart = unavailable
        ? `Do not repeat the restore. ${repair} Check that Lando is connected to the original engine.`
        : snapshotRecoveryAdvice;
      return {
        reason: unavailable
          ? "the container runtime could not report the restore engine's identity"
          : "Lando could not verify the engine that began the restore",
        beforeStart,
        remediation: `${beforeStart} Then ${continueWith ?? "run `lando start` to finish it"}.`,
      };
    }
    case "held":
      return volumeHoldersAdvice(refusal.holders, next);
    case "helper-unavailable":
      return {
        reason: "Lando's storage helper image is not available",
        remediation:
          (refusal.cause instanceof ProviderCapabilityError ? causeAdvice(refusal.cause) : undefined) ??
          `Check network access to the container registry, then ${next}.`,
      };
    case "helper-failed":
      return {
        reason: `Lando's storage helper failed${refusal.stderrTail === undefined ? "" : `: ${refusal.stderrTail.trim()}`}`,
        remediation: `Check that the container runtime has free disk space, then ${next}.`,
      };
    case "observation-failed":
      return refusal.step === "record"
        ? {
            reason: "Lando could not read what it saved about it",
            remediation:
              causeAdvice(refusal.cause) ?? `Restore access to your Lando data directory, then ${next}.`,
          }
        : {
            reason: "the container runtime could not report the state of the volume and its containers",
            remediation: `Run \`lando doctor\` to check the container runtime, then ${next}.`,
          };
    case "volume-moved":
    case "lock-not-held":
      return {
        reason: "the volume changed while Lando was checking it",
        remediation: `Wait for any other Lando command on this app to finish, then ${next}.`,
      };
    default:
      return refusal satisfies never;
  }
};
