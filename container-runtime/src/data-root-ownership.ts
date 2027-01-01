import { isPodmanStorageIdentity, readCurrentEngine } from "@lando/sdk/engine-placement";
import { type EngineIdentity, LANDO_DATA_ROOT_LABEL, type ResourceOwnership } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";

type NativeKind = "container" | "network" | "volume";

export type AdoptionReceipt = {
  readonly nativeName: string;
  readonly dataRoot: string;
  readonly providerId: string;
  readonly appRoot: string;
  readonly appId: string;
} & (
  | { readonly kind: "container" | "network"; readonly nativeId: string }
  | { readonly kind: "volume"; readonly volumeInstance?: string | undefined }
);

export type DataRootResource = {
  readonly kind: NativeKind;
  readonly nativeName: string;
  readonly nativeId?: string | undefined;
  readonly volumeInstance?: string | undefined;
  readonly labels: Readonly<Record<string, string>> | null | undefined;
};

export type DataRootOwnershipContext = {
  readonly dataRoot: string;
  readonly receipts: readonly AdoptionReceipt[];
};

/** Discovery only. These receipts do not establish ownership on a connected engine. */
export const adoptionReceiptHints = (summary: ResourceOwnership | undefined): readonly AdoptionReceipt[] => {
  if (summary === undefined) return [];
  return (summary.members ?? []).flatMap((member): readonly AdoptionReceipt[] => {
    if (member.dataRoot === undefined) return [];
    const owner = {
      appId: member.appId,
      nativeName: member.nativeName,
      appRoot: summary.appRoot,
      providerId: summary.providerId,
      dataRoot: member.dataRoot,
    };
    switch (member.kind) {
      case "container":
      case "network":
        return member.nativeId ? [{ ...owner, kind: member.kind, nativeId: member.nativeId }] : [];
      case "volume":
        return [{ ...owner, kind: "volume", volumeInstance: member.volumeInstance }];
      default:
        return member.kind satisfies never;
    }
  });
};

type ReceiptProvider = Pick<RuntimeProviderShape, "id" | "engineIdentity" | "readEngineIdentity">;

/** Scope a summary to the observed storage, never to an endpoint. Docker still accepts unbound receipts. */
export const adoptionReceiptsForEngine = (
  summary: ResourceOwnership,
  observation: { readonly current: EngineIdentity | undefined; readonly requiresMarker: boolean },
): readonly AdoptionReceipt[] => {
  const { current, requiresMarker } = observation;
  // An observed marker needs a reader; a cached marker alone proves neither Podman nor Docker ownership.
  if (requiresMarker !== isPodmanStorageIdentity(current)) return [];
  return adoptionReceiptHints({
    ...summary,
    members: (summary.members ?? []).filter(({ engineFingerprint }) =>
      engineFingerprint === undefined ? !requiresMarker : engineFingerprint === current?.fingerprint,
    ),
  });
};

export const adoptionReceiptsFromSummary = Effect.fnUntraced(function* (
  summary: ResourceOwnership | undefined,
  provider: ReceiptProvider,
) {
  if (summary?.providerId !== provider.id || !summary.members?.some(({ dataRoot }) => dataRoot !== undefined))
    return [];
  return adoptionReceiptsForEngine(summary, {
    current: yield* readCurrentEngine(provider),
    requiresMarker: provider.readEngineIdentity !== undefined,
  });
});

export const decideDataRootOwnership = (
  resource: DataRootResource,
  context: DataRootOwnershipContext,
): "owned" | "foreign" | "unknown" => {
  const label = resource.labels?.[LANDO_DATA_ROOT_LABEL];
  if (label !== undefined) return label === context.dataRoot ? "owned" : "foreign";
  return context.receipts.some((receipt) => {
    if (receipt.nativeName !== resource.nativeName || receipt.dataRoot !== context.dataRoot) return false;
    switch (receipt.kind) {
      case "container":
      case "network":
        return receipt.kind === resource.kind && receipt.nativeId === resource.nativeId;
      case "volume":
        return (
          resource.kind === "volume" &&
          Boolean(receipt.volumeInstance) &&
          receipt.volumeInstance === resource.volumeInstance
        );
      default:
        return receipt satisfies never;
    }
  })
    ? "owned"
    : "unknown";
};

export const dataRootRefusal = ({
  kind,
  nativeName,
  labels,
}: Pick<DataRootResource, "nativeName" | "labels"> & {
  readonly kind: NativeKind | "global app" | "router";
}) => {
  const root = labels?.[LANDO_DATA_ROOT_LABEL];
  const resource = `${kind.charAt(0).toUpperCase()}${kind.slice(1)} ${nativeName}`;
  return root === undefined
    ? {
        message: `Cannot verify which Lando installation owns ${kind} ${nativeName}.`,
        remediation:
          "Use a different app name, or verify and remove the conflicting resource from its owning installation.",
      }
    : {
        message: `${resource} belongs to the Lando installation with data root ${root}.`,
        remediation: `Run this command from that installation (LANDO_USER_DATA_ROOT=${root})${kind === "global app" || kind === "router" ? "." : " or give this app a different name."}`,
      };
};
