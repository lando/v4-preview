import { StateStoreError } from "@lando/sdk/errors";
import type { StateRoot } from "@lando/sdk/services";
import { Effect } from "effect";

export const validateBucketSpec = (spec: {
  readonly root: StateRoot;
  readonly key: string;
  readonly version: number;
  readonly default?: unknown;
  readonly onCorrupt?: unknown;
  readonly onVersionMismatch?: unknown;
  readonly onNewerVersion?: unknown;
  readonly strict?: unknown;
}): Effect.Effect<void, StateStoreError> => {
  if (!Number.isInteger(spec.version) || spec.version < 1 || spec.version > 0xffffffff) {
    return Effect.fail(
      new StateStoreError({
        reason: "version",
        operation: "open",
        remediation: `Declare an integer version from 1 through 4294967295 for bucket ${spec.key}.`,
      }),
    );
  }
  const strict = spec.strict === true;
  const invalidStrictFlag = spec.strict !== undefined && spec.strict !== true;
  const strictOnDurable = spec.root !== "userCache" && spec.strict !== undefined;
  const strictWithPolicy =
    strict &&
    (spec.onCorrupt !== undefined ||
      spec.onVersionMismatch !== undefined ||
      spec.onNewerVersion !== undefined);
  const invalidCache =
    spec.root === "userCache" &&
    (!Object.hasOwn(spec, "default") ||
      (spec.onCorrupt !== undefined && spec.onCorrupt !== "discard" && spec.onCorrupt !== "quarantine") ||
      (spec.onVersionMismatch !== undefined && spec.onVersionMismatch !== "discard") ||
      (spec.onNewerVersion !== undefined && spec.onNewerVersion !== "discard"));
  if (!strict && invalidCache) {
    return Effect.fail(
      new StateStoreError({
        reason: "decode",
        operation: "open",
        remediation: `Cache bucket ${spec.key} requires a default, onCorrupt discard or quarantine, and discard for both version policies; use a durable root for non-regenerable state.`,
      }),
    );
  }
  if (strict) {
    if (invalidStrictFlag || strictOnDurable || strictWithPolicy) {
      return Effect.fail(
        new StateStoreError({
          reason: "decode",
          operation: "open",
          remediation: `Strict cache bucket ${spec.key} cannot set onCorrupt, onVersionMismatch, or onNewerVersion; omit them to fail every unreadable frame.`,
        }),
      );
    }
    if (!Object.hasOwn(spec, "default")) {
      return Effect.fail(
        new StateStoreError({
          reason: "decode",
          operation: "open",
          remediation: `Cache bucket ${spec.key} requires a default relative to a userCache root; use a durable root for non-regenerable state.`,
        }),
      );
    }
  }
  if (invalidStrictFlag && !strict) {
    return Effect.fail(
      new StateStoreError({
        reason: "decode",
        operation: "open",
        remediation: `Cache or durable bucket ${spec.key} only accepts strict: true when set.`,
      }),
    );
  }
  return Effect.void;
};
