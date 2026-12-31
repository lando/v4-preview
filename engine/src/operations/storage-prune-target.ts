import type { StorageListResult, StoragePruneResult } from "@lando/sdk/app";
import { sha256Hex } from "@lando/sdk/digest";
import { readCurrentEngine } from "@lando/sdk/engine-placement";
import type { DataStorePlan, VolumeIdentity } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";

export type ListedVolume = Extract<StorageListResult["unused"], { observed: true }>["volumes"][number];
type Identity = Omit<VolumeIdentity, "origin"> & {
  readonly engine: string;
  readonly containers: StoragePruneResult["containersRemoved"];
};
export type Candidate = { readonly store: DataStorePlan; readonly identity: Identity };

export const owningEngine = (
  provider: Pick<RuntimeProviderShape, "id" | "engineIdentity" | "readEngineIdentity">,
) =>
  readCurrentEngine(provider).pipe(
    Effect.map((identity) =>
      identity !== undefined
        ? `${provider.id}@${identity.fingerprint}`
        : provider.readEngineIdentity === undefined
          ? provider.id
          : undefined,
    ),
  );

export const frozenIdentity = (
  engine: string,
  { ownerRoot, nativeName, coordinationKey, generation }: VolumeIdentity,
  containers: Identity["containers"],
): Identity => ({ ownerRoot, engine, nativeName, coordinationKey, generation, containers });

export const approvalToken = (candidate: Identity): string => {
  const key = JSON.stringify([
    candidate.ownerRoot,
    candidate.engine,
    candidate.nativeName,
    candidate.coordinationKey,
    candidate.generation,
    candidate.containers.map(({ container, service }) => JSON.stringify([container, service])).sort(),
  ]);
  return `v1:${sha256Hex(key).slice(0, 32)}`;
};

/** Freeze only a created, exactly bound volume whose holders are helpers or removable services. */
export const candidateOf = (
  { store, scope, usage }: ListedVolume,
  identity: VolumeIdentity,
  engine: string,
): Candidate | undefined => {
  if (identity.origin !== "created" || scope === undefined || scope === "global") return undefined;
  switch (usage.kind) {
    case "unheld":
    case "helpers":
    case "removed-service":
      return {
        store: { name: store, scope, kind: "data" },
        identity: frozenIdentity(engine, identity, usage.kind === "removed-service" ? usage.containers : []),
      };
    case "held":
    case "unproven":
      return undefined;
    default:
      return usage satisfies never;
  }
};
