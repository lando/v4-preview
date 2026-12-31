import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlanBase,
  EngineIdentity,
  ProviderId,
  ServiceName,
  landoOwnedNetworkNames,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import { SCRATCH_ID_LABEL, scratchLabelsForPlan } from "./labels.ts";
import { isSharedNetwork } from "./native-ownership.ts";
import { serviceContainerName } from "./plan.ts";
import { volumeClassForStore } from "./volume-classes.ts";

const ResourceOwner = Schema.Struct({
  nativeName: Schema.String,
  appId: AppId,
  appRoot: AbsolutePath,
  dataRoot: Schema.optionalKey(AbsolutePath),
  ownerKey: Schema.String,
  providerId: ProviderId,
});
const ContainerIdentity = Schema.Struct({
  ...ResourceOwner.fields,
  kind: Schema.Literal("container"),
  service: ServiceName,
});
const NetworkIdentity = Schema.Struct({
  ...ResourceOwner.fields,
  kind: Schema.Literal("network"),
  role: Schema.optionalKey(Schema.Literal("authored")),
  scratchId: Schema.optionalKey(AppId),
});
const VolumeIdentity = Schema.Struct({
  ...ResourceOwner.fields,
  kind: Schema.Literal("volume"),
  volumeClass: Schema.Literals(["data", "cache"]),
  volumeScope: Schema.Literals(["app", "service", "global"]),
});
const ResourceIdentity = Schema.Union([ContainerIdentity, NetworkIdentity, VolumeIdentity]);
export const OwnedResource = Schema.Union([
  Schema.Struct({ ...ContainerIdentity.fields, identityDigest: Schema.String }),
  Schema.Struct({ ...NetworkIdentity.fields, identityDigest: Schema.String }),
  Schema.Struct({
    ...VolumeIdentity.fields,
    identityDigest: Schema.String,
    volumeInstance: Schema.optionalKey(Schema.String),
  }),
]);
export type OwnedResource = typeof OwnedResource.Type;
const ReceiptOwner = {
  nativeName: Schema.NonEmptyString,
  dataRoot: AbsolutePath,
  providerId: ProviderId,
  appRoot: AbsolutePath,
  appId: AppId,
};
const AdoptionReceipt = Schema.Union([
  Schema.Struct({
    ...ReceiptOwner,
    kind: Schema.Literals(["container", "network"]),
    nativeId: Schema.NonEmptyString,
  }),
  Schema.Struct({
    ...ReceiptOwner,
    kind: Schema.Literal("volume"),
    volumeInstance: Schema.optionalKey(Schema.String),
  }),
]);
export const AdoptionBatch = Schema.Struct({
  previousAppId: AppId,
  dataRoot: AbsolutePath,
  receipts: Schema.Array(AdoptionReceipt),
});
export type AdoptionBatch = typeof AdoptionBatch.Type;

export const RESOURCE_OWNERSHIP_NAMESPACE = "resource-ownership";
/** v5 fences storage-backed Podman claims from older readers that could fall back to the endpoint. */
export const RESOURCE_OWNERSHIP_VERSION = 5;

/**
 * Records written against one engine. `engine` is absent on the single group a provider with no
 * identity writes; that group holds records no run can attribute to an engine, so it never proves
 * another engine's absence.
 */
export const InventoryGroup = Schema.Struct({
  engine: Schema.optionalKey(EngineIdentity),
  resources: Schema.Array(OwnedResource),
  adoptions: Schema.optionalKey(Schema.Array(AdoptionBatch)),
});
export type InventoryGroup = typeof InventoryGroup.Type;

export const ResourceOwnershipInventory = Schema.Struct({
  appRoot: AbsolutePath,
  ownerKey: Schema.String,
  providerId: ProviderId,
  appIds: Schema.Array(AppId),
  groups: Schema.Array(InventoryGroup),
});
export type ResourceInventory = typeof ResourceOwnershipInventory.Type;

export const groupIsEmpty = (group: InventoryGroup): boolean =>
  group.resources.length === 0 && (group.adoptions?.length ?? 0) === 0;

export const inventoryResources = (inventory: ResourceInventory | undefined): OwnedResource[] =>
  inventory?.groups.flatMap((group) => group.resources) ?? [];
export const inventoryAdoptions = (inventory: ResourceInventory | undefined): AdoptionBatch[] =>
  inventory?.groups.flatMap((group) => group.adoptions ?? []) ?? [];

const OWNERSHIP_REMEDIATION = "Repair the provider plugin state and retry cleanup before starting this app.";

/** Map ownership store failures; keep upgrade remediation for newer envelopes. */
export const ownershipFailure = (providerId: string, cause?: unknown) =>
  new ProviderUnavailableError({
    providerId,
    operation: "resource-ownership",
    message: "Resource ownership inventory could not be verified or persisted.",
    remediation:
      cause instanceof StateStoreError && cause.reason === "newer-version"
        ? cause.remediation
        : OWNERSHIP_REMEDIATION,
    ...(cause === undefined ? {} : { cause }),
  });

const digest = (resource: typeof ResourceIdentity.Type) => sha256Hex(canonicalJson(resource));
export const legacyResourceDigest = ({
  dataRoot: _root,
  identityDigest: _digest,
  ...identity
}: OwnedResource) => digest(identity);
const identify = (resource: typeof ResourceIdentity.Type): OwnedResource => ({
  ...resource,
  identityDigest: digest(resource),
});

export const resourcesForPlan = (plan: AppPlanBase): OwnedResource[] => {
  const owner = planAppIdentity(plan);
  const identity = {
    appRoot: owner.appRoot,
    ...(owner.dataRoot === undefined ? {} : { dataRoot: owner.dataRoot }),
    ownerKey: owner.ownerKey,
    appId: plan.id,
    providerId: plan.provider,
  };
  const resources: OwnedResource[] = [];
  const scratchId = scratchLabelsForPlan(plan)[SCRATCH_ID_LABEL];
  for (const service of Object.values(plan.services))
    resources.push(
      identify({
        ...identity,
        kind: "container",
        nativeName: serviceContainerName(plan, service.name),
        service: service.name,
      }),
    );
  for (const name of landoOwnedNetworkNames(plan)) {
    const authored = plan.networking?.authoredNetworks?.some(
      (network) => !network.external && network.name === name,
    );
    if (!isSharedNetwork(plan, name))
      resources.push(
        identify({
          ...identity,
          kind: "network",
          nativeName: name,
          ...(authored ? { role: "authored" as const } : {}),
          ...(scratchId === undefined ? {} : { scratchId: AppId.make(scratchId) }),
        }),
      );
  }
  for (const store of plan.stores)
    resources.push(
      identify({
        ...identity,
        kind: "volume",
        appId: planDataId(plan),
        nativeName: store.name,
        volumeClass: volumeClassForStore(store),
        volumeScope: store.scope,
      }),
    );
  return resources;
};

export const validate = (inventory: ResourceInventory, root: AbsolutePath, providerId: string) => {
  const owner = planAppIdentity({ root });
  if (
    inventory.appRoot !== root ||
    inventory.ownerKey !== owner.ownerKey ||
    inventory.providerId !== providerId
  )
    throw ownershipFailure(providerId);
  const resources = inventoryResources(inventory);
  const appIds = new Set(resources.map((resource) => resource.appId));
  if (inventory.appIds.length !== appIds.size || inventory.appIds.some((id) => !appIds.has(id)))
    throw ownershipFailure(providerId);
  const fingerprints = new Set<string>();
  let unattributed = 0;
  for (const group of inventory.groups) {
    if (groupIsEmpty(group)) throw ownershipFailure(providerId);
    if (group.engine === undefined) {
      if (++unattributed > 1) throw ownershipFailure(providerId);
    } else {
      if (fingerprints.has(group.engine.fingerprint)) throw ownershipFailure(providerId);
      fingerprints.add(group.engine.fingerprint);
    }
    for (const resource of group.resources) {
      const { identityDigest, ...identity } = resource;
      if (
        resource.appRoot !== root ||
        resource.ownerKey !== owner.ownerKey ||
        resource.providerId !== providerId ||
        (resource.kind === "network" && isSharedNetwork({}, resource.nativeName)) ||
        (resource.kind === "network" &&
          resource.scratchId !== undefined &&
          resource.scratchId !== resource.appId) ||
        identityDigest !== digest(identity.kind === "volume" ? withoutVolumeInstance(identity) : identity) ||
        !inventory.appIds.includes(resource.appId)
      )
        throw ownershipFailure(providerId);
    }
    for (const batch of group.adoptions ?? []) {
      for (const receipt of batch.receipts) {
        if (
          receipt.appRoot !== root ||
          receipt.providerId !== providerId ||
          receipt.dataRoot !== batch.dataRoot ||
          (receipt.kind === "network" && isSharedNetwork({}, receipt.nativeName))
        )
          throw ownershipFailure(providerId);
      }
    }
  }
  return inventory;
};

const withoutVolumeInstance = ({
  volumeInstance: _witness,
  ...identity
}: typeof VolumeIdentity.Type & { readonly volumeInstance?: string }) => identity;
