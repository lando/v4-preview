import { Schema } from "effect";

export class UninstallResourceCleanupError extends Schema.TaggedError<UninstallResourceCleanupError>()(
  "UninstallResourceCleanupError",
  {
    message: Schema.String,
    removed: Schema.Array(Schema.String),
    retained: Schema.Array(Schema.String),
    failed: Schema.Array(Schema.String),
    remediation: Schema.String,
    cause: Schema.optional(Schema.Unknown),
  },
) {}

export const UNINSTALL_CLEANUP_REMEDIATION =
  "Lando kept the managed runtime and its state; resolve the listed failures, then rerun the same command.";

const MAX_CLEANUP_DETAILS = 5;

export const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Bound a failure list so one broken sweep does not print hundreds of resources. */
export const boundedCleanupList = (entries: readonly string[]): string => {
  const trimmed = entries.map((entry) => entry.replace(/[.;\s]+$/u, ""));
  if (trimmed.length <= MAX_CLEANUP_DETAILS) return trimmed.join("; ");
  return `${trimmed.slice(0, MAX_CLEANUP_DETAILS).join("; ")}; and ${trimmed.length - MAX_CLEANUP_DETAILS} more`;
};

export const uninstallCleanupFailure = (message: string, cause?: unknown) =>
  new UninstallResourceCleanupError({
    message,
    removed: [],
    retained: [],
    failed: [message],
    remediation:
      "Preserve the managed runtime, machine and state. Inspect failed resources, recover their data and restore runtime access before retrying purge.",
    ...(cause === undefined ? {} : { cause }),
  });
