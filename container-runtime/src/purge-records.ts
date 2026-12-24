import { engineEndpointDisplay } from "@lando/sdk/engine-placement";
import type { ProviderUnavailableError } from "@lando/sdk/errors";
import type {
  PluginStateStore,
  ProviderPurgeClaim,
  ProviderPurgeForgottenEngine,
  ProviderPurgeUnattributableRecord,
} from "@lando/sdk/plugins";
import type { AbsolutePath, AppCoordinate, AppliedStateInventory, EngineIdentity } from "@lando/sdk/schema";
import { Effect } from "effect";
import { makeResourceOwnershipStore } from "./resource-ownership.ts";
import { listResourceOwnershipRecords } from "./resource-ownership-records.ts";

type UnidentifiedClaim = Omit<ProviderPurgeClaim, "id" | "engine" | "appRoots" | "kind"> & {
  readonly identity: EngineIdentity;
  readonly appRoot: AbsolutePath;
} & ({ readonly kind: "inventory" } | { readonly kind: "applied-plan"; readonly plan: AppCoordinate });

export type RecordedClaim = UnidentifiedClaim & { readonly id: string };

const withUniqueIds = (claims: readonly UnidentifiedClaim[]): RecordedClaim[] => {
  const fingerprints = [...new Set(claims.map((claim) => claim.identity.fingerprint))];
  const ids = new Map<string, string>();
  return claims.map((claim) => {
    const { fingerprint } = claim.identity;
    const cached = ids.get(fingerprint);
    if (cached !== undefined) return { ...claim, id: cached };
    let length = 12;
    while (
      length < fingerprint.length &&
      fingerprints.some(
        (other) => other !== fingerprint && other.slice(0, length) === fingerprint.slice(0, length),
      )
    )
      length += 4;
    const id = fingerprint.slice(0, length);
    ids.set(fingerprint, id);
    return { ...claim, id };
  });
};

export const publicClaim = (claim: RecordedClaim): ProviderPurgeClaim => ({
  id: claim.id,
  engine: claim.identity.fingerprint,
  endpoint: claim.endpoint,
  kind: claim.kind,
  appRoots: [claim.appRoot],
  resources: claim.resources,
});

type PurgeRecordSource = {
  readonly providerId: string;
  readonly pluginRoot: string;
  readonly state: PluginStateStore;
  readonly plans: AppliedStateInventory["plans"];
};

const readOwnershipInventories = Effect.fnUntraced(function* (source: PurgeRecordSource) {
  const { providerId, pluginRoot, state } = source;
  const summaries = yield* listResourceOwnershipRecords(providerId, pluginRoot, state);
  const store = makeResourceOwnershipStore(providerId, state);
  return yield* Effect.forEach(summaries, ({ appRoot }) =>
    store.load(appRoot).pipe(Effect.map((inventory) => ({ appRoot, groups: inventory?.groups ?? [] }))),
  );
});

export const readUnattributablePurgeRecords = Effect.fnUntraced(function* (source: PurgeRecordSource) {
  const records: ProviderPurgeUnattributableRecord[] = [];
  for (const plan of source.plans) {
    if (plan.engineIdentity !== undefined) continue;
    records.push({
      kind: "applied-plan",
      appRoots: [plan.identity?.appRoot ?? plan.root],
      resources: Object.keys(plan.services).length + plan.stores.length,
    });
  }
  for (const { appRoot, groups } of yield* readOwnershipInventories(source)) {
    for (const group of groups) {
      if (group.engine !== undefined || group.resources.length === 0) continue;
      records.push({ kind: "inventory", appRoots: [appRoot], resources: group.resources.length });
    }
  }
  return records;
});

export const readPurgeClaims = Effect.fnUntraced(function* (source: PurgeRecordSource) {
  const claims: UnidentifiedClaim[] = [];
  for (const plan of source.plans) {
    if (plan.engineIdentity === undefined) continue;
    claims.push({
      identity: plan.engineIdentity,
      endpoint: engineEndpointDisplay(plan.engineIdentity.endpoint),
      kind: "applied-plan",
      appRoot: plan.identity?.appRoot ?? plan.root,
      resources: Object.keys(plan.services).length + plan.stores.length,
      plan,
    });
  }
  for (const { appRoot, groups } of yield* readOwnershipInventories(source)) {
    for (const group of groups) {
      if (group.engine === undefined) continue;
      claims.push({
        identity: group.engine,
        endpoint: engineEndpointDisplay(group.engine.endpoint),
        kind: "inventory",
        appRoot,
        resources: group.resources.length,
      });
    }
  }
  return withUniqueIds(claims);
});

export const forgetPurgeClaims = Effect.fn("DataRootPurge.forgetEngines")(function* (input: {
  readonly providerId: string;
  readonly state: PluginStateStore;
  readonly claims: readonly RecordedClaim[];
  readonly removeAppliedPlan: (app: AppCoordinate) => Effect.Effect<void, ProviderUnavailableError>;
}) {
  const forgotten = new Map<string, ProviderPurgeForgottenEngine>();
  for (const claim of input.claims) {
    let resources: readonly string[] = [];
    switch (claim.kind) {
      case "inventory":
        resources = yield* makeResourceOwnershipStore(
          input.providerId,
          input.state,
          claim.identity,
        ).forgetEngine(claim.appRoot);
        break;
      case "applied-plan":
        yield* input.removeAppliedPlan(claim.plan);
        break;
      default:
        claim satisfies never;
    }
    const key = claim.identity.fingerprint;
    const existing = forgotten.get(key);
    forgotten.set(key, {
      engine: key,
      endpoint: claim.endpoint,
      appRoots: [...new Set([...(existing?.appRoots ?? []), claim.appRoot])],
      resources: [...new Set([...(existing?.resources ?? []), ...resources])],
    });
  }
  return [...forgotten.values()];
});
