import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import type { AbsolutePath, AppId, EngineIdentity, ProviderId } from "@lando/sdk/schema";
import { Effect, Option } from "effect";
import { EngineRecords } from "../providers/engine-records.ts";

/** Summary hints and a batch's previousAppId are not ownership proof. */
export const hasConnectedInventory = Effect.fnUntraced(function* (owner: {
  readonly providerId: ProviderId;
  readonly root: AbsolutePath;
  readonly appId: AppId;
  readonly identity: EngineIdentity;
}) {
  if (!isPodmanStorageIdentity(owner.identity)) return false;
  const records = yield* Effect.serviceOption(EngineRecords);
  if (Option.isNone(records)) return false;
  const groups = yield* records.value.groups(owner.providerId, owner.root);
  return (
    groups?.some(
      ({ engine, resources, adoptions }) =>
        engine?.fingerprint === owner.identity.fingerprint &&
        (resources.some(({ appId }) => appId === owner.appId) ||
          adoptions?.some(({ receipts }) => receipts.some(({ appId }) => appId === owner.appId))),
    ) === true
  );
});
