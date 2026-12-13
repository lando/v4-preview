import { ScratchAppError } from "@lando/sdk/errors";
import {
  IsolateMode,
  type PortablePath,
  ScratchForkExcludes,
  ScratchForkPattern,
  containerDestinationRefusalMessage,
  parseContainerDestination,
} from "@lando/sdk/schema";
import type { ScratchAcquireInput } from "@lando/sdk/services";
import { isGitSource, parseGitLocator } from "@lando/source-acquisition/locator";
import { Result, Schema } from "effect";

export interface ScratchIsolation {
  readonly mode: IsolateMode;
  readonly cwdTarget: PortablePath | undefined;
  readonly excludes: ScratchForkExcludes;
}

const isIsolationMode = Schema.is(IsolateMode);
const decodeExcludes = Schema.decodeUnknownResult(ScratchForkExcludes);
const decodePattern = Schema.decodeUnknownResult(ScratchForkPattern);

const invalidExcludeArgument = (excludes: unknown): string | undefined => {
  if (!Array.isArray(excludes)) return undefined;
  for (const [index, pattern] of excludes.entries()) {
    const decoded = decodePattern(pattern);
    if (Result.isFailure(decoded))
      return `Invalid --exclude argument ${index + 1}: ${decoded.failure.message}`;
  }
  return undefined;
};

export const resolveScratchIsolation = (
  source: ScratchAcquireInput["source"],
  options: Pick<ScratchAcquireInput, "isolate" | "cwdMountTarget" | "excludes">,
): Result.Result<ScratchIsolation, ScratchAppError> => {
  // Admission precedes registry reservation, which stores the authored recipe reference.
  if (source.kind === "recipe" && isGitSource(source.ref.trim()) && !parseGitLocator(source.ref.trim())) {
    return Result.fail(
      new ScratchAppError({
        operation: "acquire",
        message: "Invalid Git recipe source.",
        remediation: "Use a Git URL without credentials, a literal ref and a relative recipe path.",
      }),
    );
  }
  if ("mountCwd" in options) {
    return Result.fail(
      new ScratchAppError({
        operation: "acquire",
        message: "Scratch input contains the obsolete mountCwd field.",
        remediation:
          'Use isolate: "cwd" to share app-relative mounts, or cwdMountTarget to add a single bind.',
      }),
    );
  }
  const explicit = options.isolate;
  if (explicit !== undefined && !isIsolationMode(explicit)) {
    return Result.fail(
      new ScratchAppError({
        operation: "acquire",
        message: "Invalid scratch isolation mode.",
        remediation: 'Set isolate to "full", "baked", or "cwd", or omit it to use the source default.',
      }),
    );
  }
  const requestedTarget = options.cwdMountTarget;
  let cwdTarget: PortablePath | undefined;
  if (requestedTarget !== undefined) {
    if (typeof requestedTarget !== "string") {
      return Result.fail(
        new ScratchAppError({
          operation: "acquire",
          message: "The scratch cwd mount target must be a string.",
          remediation: 'Set cwdMountTarget to an absolute container path, for example "/app".',
        }),
      );
    }
    const destination = parseContainerDestination(requestedTarget);
    if (!destination.ok) {
      return Result.fail(
        new ScratchAppError({
          operation: "acquire",
          message: `Invalid scratch cwd mount target. ${containerDestinationRefusalMessage(destination.reason, requestedTarget)}`,
          remediation:
            'Use an absolute container path other than /, such as cwdMountTarget: "/app" or --mount-cwd=/app.',
        }),
      );
    }
    cwdTarget = destination.value;
  }
  const mode = explicit ?? (source.kind === "fork" ? "full" : "baked");
  const excludes = decodeExcludes(options.excludes === undefined ? [] : options.excludes);
  if (Result.isFailure(excludes)) {
    return Result.fail(
      new ScratchAppError({
        operation: "acquire",
        message:
          invalidExcludeArgument(options.excludes) ??
          `Invalid scratch exclusions: ${excludes.failure.message}`,
        remediation:
          "Pass up to 128 nonblank path patterns of at most 512 UTF-8 bytes each, without control characters.",
      }),
    );
  }
  if (excludes.success.length > 0 && (source.kind !== "fork" || mode !== "full")) {
    return Result.fail(
      new ScratchAppError({
        operation: "acquire",
        message: "Exclusions (--exclude or excludes) require a full scratch fork.",
        remediation: "Use --fork --isolate=full or remove the exclusions.",
      }),
    );
  }
  return Result.succeed({
    mode,
    cwdTarget,
    excludes: excludes.success,
  });
};
