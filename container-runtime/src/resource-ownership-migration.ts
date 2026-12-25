import { AbsolutePath, AppId, ProviderId } from "@lando/sdk/schema";
import { Schema } from "effect";
import {
  AdoptionBatch,
  type InventoryGroup,
  OwnedResource,
  type ResourceInventory,
  groupIsEmpty,
} from "./resource-ownership-inventory.ts";

const LegacyResourceInventory = Schema.Struct({
  appRoot: AbsolutePath,
  ownerKey: Schema.String,
  providerId: ProviderId,
  appIds: Schema.Array(AppId),
  resources: Schema.Array(OwnedResource),
  adoptions: Schema.optionalKey(Schema.Array(AdoptionBatch)),
});

/** Versions 1–3 did not record which engine held the resources. */
export const migrateLegacyInventory = (raw: unknown): ResourceInventory => {
  const { resources, adoptions, ...owner } = Schema.decodeUnknownSync(LegacyResourceInventory)(raw);
  const group: InventoryGroup = { resources, ...(adoptions === undefined ? {} : { adoptions }) };
  return { ...owner, groups: groupIsEmpty(group) ? [] : [group] };
};
