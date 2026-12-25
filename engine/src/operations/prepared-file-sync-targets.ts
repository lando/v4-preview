import { isDeepStrictEqual } from "node:util";
import { FileSyncStartError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  PreparedFileSyncTarget,
  type PreparedFileSyncTarget as PreparedFileSyncTargetType,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { fileSyncBundle } from "./file-sync-bundle.ts";

const mismatch = (engineId: string, message: string) =>
  new FileSyncStartError({
    engineId,
    message,
    remediation:
      "Inspect the provider's prepared sync targets and retry with the complete planned session set.",
  });

/** Reject any target set that could direct a planned session to another volume. */
export const verifyPreparedFileSyncTargets = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  targets: ReadonlyArray<PreparedFileSyncTargetType>,
): Effect.fn.Return<void, FileSyncStartError> {
  const bundle = yield* fileSyncBundle(plan);
  const engineId = bundle.kind === "accelerated" ? bundle.id : "unknown";
  if (bundle.kind === "ordinary" || !Array.isArray(targets) || targets.length !== bundle.sessions.length) {
    return yield* Effect.fail(
      mismatch(engineId, "The provider did not prepare one target for every planned file-sync session."),
    );
  }
  const keys = new Set<string>();
  for (const session of bundle.sessions) {
    const key = JSON.stringify([session.service, session.mountKey]);
    if (keys.has(key)) {
      return yield* Effect.fail(mismatch(engineId, "The file-sync plan has duplicate session identities."));
    }
    keys.add(key);
  }

  const endpointKeys = new Set<string>();
  const volumeNames = new Set<string>();
  for (const target of targets) {
    if (!Schema.is(PreparedFileSyncTarget)(target)) {
      return yield* Effect.fail(mismatch(engineId, "The provider returned an invalid file-sync endpoint."));
    }
    const endpointKey = JSON.stringify([target.endpoint.containerId, target.endpoint.path]);
    if (endpointKeys.has(endpointKey) || volumeNames.has(target.endpoint.volumeName)) {
      return yield* Effect.fail(
        mismatch(engineId, "The provider returned duplicate file-sync endpoint identities."),
      );
    }
    endpointKeys.add(endpointKey);
    volumeNames.add(target.endpoint.volumeName);
  }

  const remaining = [...targets];
  for (const session of bundle.sessions) {
    const match = remaining.findIndex((target) => isDeepStrictEqual(target.session, session));
    if (match < 0) {
      return yield* Effect.fail(
        mismatch(engineId, "A planned file-sync session has no exact prepared target."),
      );
    }
    const [prepared] = remaining.splice(match, 1);
    if (
      prepared === undefined ||
      !Schema.is(PreparedFileSyncTarget)(prepared) ||
      session.target._tag !== "volume" ||
      prepared.endpoint.volumeName !== session.target.name
    ) {
      return yield* Effect.fail(
        mismatch(engineId, "A prepared file-sync endpoint does not match its planned volume."),
      );
    }
  }
  if (remaining.length !== 0) {
    return yield* Effect.fail(mismatch(engineId, "The provider returned an unplanned file-sync target."));
  }
});
