import { sha256Hex } from "@lando/sdk/digest";
import { engineEndpointDisplay } from "@lando/sdk/engine-placement";
import type { ProviderUnavailableError } from "@lando/sdk/errors";
import type {
  PluginStateStore,
  ProviderPurgeClaim,
  ProviderPurgeForgottenEngine,
  ProviderPurgeUnattributableRecord,
} from "@lando/sdk/plugins";
import type { AbsolutePath, AppId, AppliedStateInventory, EngineIdentity } from "@lando/sdk/schema";
import { Effect } from "effect";
import { makeResourceOwnershipStore } from "./resource-ownership.ts";
import { listResourceOwnershipRecords } from "./resource-ownership-records.ts";

type UnidentifiedClaim = Omit<ProviderPurgeClaim, "id" | "engine" | "appRoots" | "kind"> & {
  readonly identity: EngineIdentity;
  readonly appRoot: AbsolutePath;
  readonly state: PluginStateStore;
} & (
    | { readonly kind: "inventory"; readonly adoptedNames: readonly string[] }
    | { readonly kind: "applied-plan"; readonly planId: AppId }
  );

export type RecordedClaim = UnidentifiedClaim & { readonly id: string };

const withUniqueIds = (claims: readonly UnidentifiedClaim[]): RecordedClaim[] => {
  const fingerprints = [...new Set(claims.map((claim) => claim.identity.fingerprint))];
  const digestFor = (fingerprint: string) => {
    const digest = fingerprint.slice(fingerprint.lastIndexOf(":") + 1);
    return /^[a-f0-9]{64}$/u.test(digest) ? digest : sha256Hex(fingerprint);
  };
  const rawDigests = new Map(
    fingerprints.map((fingerprint) => [fingerprint, digestFor(fingerprint)] as const),
  );
  const occurrences = new Map<string, number>();
  for (const digest of rawDigests.values()) occurrences.set(digest, (occurrences.get(digest) ?? 0) + 1);
  const digestEntries = [...rawDigests].map(
    ([fingerprint, digest]) =>
      [fingerprint, (occurrences.get(digest) ?? 0) > 1 ? digest + sha256Hex(fingerprint) : digest] as const,
  );
  const digests = new Map(digestEntries);
  const ids = new Map<string, string>();
  return claims.map((claim) => {
    const { fingerprint } = claim.identity;
    const cached = ids.get(fingerprint);
    if (cached !== undefined) return { ...claim, id: cached };
    const digest = digests.get(fingerprint) ?? digestFor(fingerprint);
    let length = 12;
    while (
      length < digest.length &&
      digestEntries.some(
        ([other, value]) => other !== fingerprint && value.slice(0, length) === digest.slice(0, length),
      )
    )
      length += 4;
    const id = digest.slice(0, length);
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

export const readPurgeRecords = Effect.fnUntraced(function* (sources: ReadonlyArray<PurgeRecordSource>) {
  const claims: UnidentifiedClaim[] = [];
  const unattributable: ProviderPurgeUnattributableRecord[] = [];
  for (const source of sources) {
    for (const plan of source.plans) {
      const appRoot = plan.identity?.appRoot ?? plan.root;
      const resources = Object.keys(plan.services).length + plan.stores.length;
      if (plan.engineIdentity === undefined) {
        unattributable.push({ kind: "applied-plan", appRoots: [appRoot], resources });
        continue;
      }
      claims.push({
        identity: plan.engineIdentity,
        endpoint: engineEndpointDisplay(plan.engineIdentity.endpoint),
        kind: "applied-plan",
        appRoot,
        resources,
        planId: plan.id,
        state: source.state,
      });
    }
    for (const { appRoot, groups } of yield* readOwnershipInventories(source)) {
      for (const group of groups) {
        const adoptedNames = (group.adoptions ?? []).flatMap(({ receipts }) =>
          receipts.map(({ nativeName }) => nativeName),
        );
        const resources = new Set([...group.resources.map(({ nativeName }) => nativeName), ...adoptedNames])
          .size;
        if (group.engine === undefined) {
          if (resources > 0) unattributable.push({ kind: "inventory", appRoots: [appRoot], resources });
          continue;
        }
        claims.push({
          identity: group.engine,
          endpoint: engineEndpointDisplay(group.engine.endpoint),
          kind: "inventory",
          appRoot,
          resources,
          adoptedNames,
          state: source.state,
        });
      }
    }
  }
  return { claims: withUniqueIds(claims), unattributable };
});

export const forgetPurgeClaims = Effect.fn("DataRootPurge.forgetEngines")(function* (input: {
  readonly providerId: string;
  readonly claims: readonly RecordedClaim[];
  readonly removeAppliedPlan: (
    state: PluginStateStore,
    id: AppId,
  ) => Effect.Effect<void, ProviderUnavailableError>;
}) {
  const forgotten = new Map<string, ProviderPurgeForgottenEngine>();
  for (const claim of input.claims) {
    let resources: readonly string[] = [];
    switch (claim.kind) {
      case "inventory": {
        const released = yield* makeResourceOwnershipStore(
          input.providerId,
          claim.state,
          claim.identity,
        ).forgetEngine(claim.appRoot);
        resources = [...released, ...claim.adoptedNames];
        break;
      }
      case "applied-plan":
        yield* input.removeAppliedPlan(claim.state, claim.planId);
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
