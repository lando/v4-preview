import { ServiceFeatureError } from "@lando/sdk/errors";
import {
  containerDestinationRefusalMessage,
  parseContainerDestination,
  withDefaultKey,
} from "@lando/sdk/schema";
import { DataStoreOwnershipIntent } from "@lando/sdk/services";
import { Result, Schema } from "effect";
import type { StorageOwnership } from "./draft.ts";

const [planned, shared] = DataStoreOwnershipIntent.members;
const plannedTree = Schema.Struct({ target: Schema.String, ...planned.fields });
const sharedTree = Schema.Struct({ target: Schema.String, ...shared.fields });
// Only recorded trees may predate the owner discriminator.
const recordedTree = Schema.Struct({
  ...plannedTree.fields,
  owner: planned.fields.owner.pipe(withDefaultKey("planned-user")),
});

const ownershipReader = (plannedOwner: typeof plannedTree | typeof recordedTree) => {
  const decodeTrees = Schema.decodeUnknownResult(Schema.Array(Schema.Union([plannedOwner, sharedTree])), {
    onExcessProperty: "error",
  });
  return (trees: unknown): StorageOwnership[] | ServiceFeatureError => {
    if (trees === undefined) return [];
    const decoded = decodeTrees(trees);
    if (Result.isFailure(decoded)) {
      return new ServiceFeatureError({
        feature: "storage",
        message: "Invalid storage ownership metadata in service-features.dataTrees.",
        remediation: "Update the plugin or correct its addStorage ownership declaration.",
      });
    }
    const ownership: StorageOwnership[] = [];
    for (const tree of decoded.success) {
      const target = parseContainerDestination(tree.target);
      if (!target.ok)
        return new ServiceFeatureError({
          feature: "storage",
          message: containerDestinationRefusalMessage(target.reason, tree.target),
          remediation: "Use an absolute, non-root container path for the storage target.",
        });
      ownership.push({ ...tree, target: target.value });
    }
    return ownership;
  };
};

export const readStorageOwnership = ownershipReader(recordedTree);
export const finalizeStorageOwnership = ownershipReader(plannedTree);
