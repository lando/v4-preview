import { destroyCommand, isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type AbsolutePath, type EngineIdentity, ProviderId } from "@lando/sdk/schema";
import type { OwnedResourcesCleanupOptions } from "@lando/sdk/services";
import { Context } from "effect";
import { foreignEngineDiagnosis } from "./engine-identity.ts";
import { storageIdentityRefusal } from "./provider-storage-placement.ts";
import type { InventoryGroup, OwnedResource } from "./resource-ownership-inventory.ts";
import type { SkippedVolume } from "./teardown-volumes.ts";

type Holding = Pick<OwnedResource, "appId" | "kind" | "nativeName">;

export const CleanupForgetInstruction = Context.Reference<
  { readonly providerId: string; readonly root: AbsolutePath; readonly command: string } | undefined
>("@lando/container-runtime/CleanupForgetInstruction", { defaultValue: () => undefined });

export const unknownOwnerForgetCommand = (root: AbsolutePath, providerId: string): string => {
  const provider = ProviderId.make(providerId);
  const user = destroyCommand({ kind: "user", id: root }, provider);
  const global = destroyCommand({ kind: "global", id: "global" }, provider);
  const scratch = destroyCommand({ kind: "scratch", id: "<scratch-id>" }, provider);
  return `Choose by owner: user app, \`${user}\` from ${root}, or \`lando destroy --root ${root} --provider=${provider} --keep-data --yes\` if missing; global app, \`${global}\` in this installation; scratch app, \`${scratch}\``;
};

export const checkCleanupPlacement = (input: {
  readonly root: AbsolutePath;
  readonly providerId: string;
  readonly current: EngineIdentity | undefined;
  readonly appIds: OwnedResourcesCleanupOptions["appIds"];
  readonly owned: readonly Holding[];
  readonly foreign: readonly InventoryGroup[];
  readonly forgetCommand: string | undefined;
}): SkippedVolume[] | ProviderUnavailableError => {
  const { root, providerId, current, appIds, owned, foreign } = input;
  const requested = (resource: Holding) => appIds === undefined || appIds.includes(resource.appId);
  const holdings = foreign.flatMap(({ engine, resources, adoptions }) => {
    const seen = new Set<string>();
    return [...resources, ...(adoptions ?? []).flatMap(({ receipts }) => receipts)].flatMap((resource) => {
      if (!requested(resource)) return [];
      const key = JSON.stringify([resource.appId, resource.kind, resource.nativeName]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ engine, resource }];
    });
  });
  const [first] = holdings;
  if (first === undefined) return [];
  const forget =
    current === undefined
      ? "Keep Lando's records until the current engine can be verified."
      : `To forget Lando's records without removing native resources from the original engine: ${input.forgetCommand ?? unknownOwnerForgetCommand(root, providerId)}.`;
  const unbound = {
    message: storageIdentityRefusal(providerId).message,
    remediation: isPodmanStorageIdentity(current)
      ? `${forget} Reconnecting alone cannot verify an unbound record.`
      : "Check the original store connection and keep Lando's records. Reconnecting alone cannot verify an unbound record.",
  };
  if (!owned.some(requested)) {
    const { engine: recorded } = first;
    if (recorded === undefined) {
      return new ProviderUnavailableError({
        providerId,
        operation: "resource-ownership",
        ...unbound,
        details: {
          reason: "foreign-engine",
          root,
          ...(current === undefined
            ? {}
            : { currentEndpoint: current.endpoint, currentEngine: current.fingerprint }),
        },
      });
    }
    const diagnosis = foreignEngineDiagnosis({
      providerId,
      recorded,
      current,
      forget,
    });
    return new ProviderUnavailableError({
      providerId,
      operation: "resource-ownership",
      message: diagnosis.message,
      remediation: diagnosis.remediation,
      details: {
        reason: "foreign-engine",
        root,
        endpoint: recorded.endpoint,
        engine: recorded.fingerprint,
        ...(current === undefined
          ? {}
          : { currentEndpoint: current.endpoint, currentEngine: current.fingerprint }),
      },
    });
  }
  return holdings.map(({ engine: recorded, resource }) => {
    const diagnosis =
      recorded === undefined
        ? unbound
        : foreignEngineDiagnosis({
            providerId,
            recorded,
            current,
            forget,
          });
    return {
      appId: resource.appId,
      kind: resource.kind,
      resource: resource.nativeName,
      reason: diagnosis.message,
      remediation: diagnosis.remediation,
    };
  });
};
