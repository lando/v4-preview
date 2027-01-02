import { VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { adoptionReceiptsFromSummary } from "@lando/container-runtime/native-ownership";
import { unusedAppVolumeMatcher } from "@lando/container-runtime/planned-volume-proof";
import type { StorageListResult } from "@lando/sdk/app";
import {
  type AppPlanBase,
  type AppRef,
  LANDO_DATA_ROOT_LABEL,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import {
  type ResolvedAppTarget,
  reloadAppTarget,
  resolveDesiredAppTargetReadOnly,
} from "../landofile/app-resolution.ts";
import { sameVolumeLocation } from "../lifecycle/volume-location.ts";
import {
  ambiguousAppPlacement,
  requireOwningEngine,
  resolveAppPlacement,
} from "../providers/app-placement.ts";
import { observeRuntime } from "../providers/runtime-observation.ts";
import { reconcileAppDataIdentity } from "./data-identity-reconcile.ts";
import { type StorageOwner, classifyStorageHolders } from "./storage-holders.ts";
import { approvalToken, candidateOf, owningEngine } from "./storage-prune-target.ts";
import { mountedVolumes, selectedStore } from "./storage-reset-planned.ts";
import { classifyServiceStorageReset, selectStorageReset } from "./storage-reset-selection.ts";

type Store = StorageListResult["stores"][number];
const metadataLookup = { metadataOnly: true } as const;

/**
 * The provider that owns an app's storage: the one its applied plans name, or the desired provider
 * when nothing was applied, so a changed default never redirects storage commands. Reads applied
 * state only; it never contacts or prepares a runtime. The returned plan names the owner.
 */
export const resolveStorageOwner = Effect.fn("AppStorage.resolveOwner")(function* (input: {
  readonly app: AppRef;
  readonly plan: AppPlanBase;
}) {
  const { app, plan } = input;
  const placement = yield* resolveAppPlacement(app, plan.provider);
  const records = [...(placement.plan === undefined ? [] : [placement.plan]), ...placement.superseded];
  const owners = [...new Set(records.map(({ provider }) => provider))];
  if (owners.length > 1) return yield* ambiguousAppPlacement(app, plan.root, owners);
  const [owner] = owners;
  const providerId = owner ?? plan.provider;
  const registry = yield* RuntimeProviderRegistry;
  yield* registry.readAppliedPlanStrict({ id: plan.id, provider: providerId });
  const provider = yield* registry.select(providerId);
  yield* requireOwningEngine(provider, app.kind, records, "before-preparation");
  return {
    provider,
    records,
    superseded: placement.superseded,
    applied: owner !== undefined,
    plan: { ...plan, provider: providerId },
  };
});

export const unusedAppVolumes = Effect.fn("AppStorage.unusedVolumes")(function* (owner: StorageOwner) {
  const { plan, provider } = owner;
  const engine = yield* owningEngine(provider);
  const volumes = yield* provider.listVolumes({ app: planDataId(plan) }, { requireComplete: true });
  const registry = yield* RuntimeProviderRegistry;
  const readOwnership = registry.resourceOwnership;
  const receipts =
    readOwnership !== undefined &&
    plan.identity?.dataRoot !== undefined &&
    volumes.some(({ labels }) => labels?.[LANDO_DATA_ROOT_LABEL] === undefined)
      ? yield* adoptionReceiptsFromSummary(yield* readOwnership(plan.provider, plan.root), provider)
      : [];
  const matches = unusedAppVolumeMatcher(plan, receipts);
  const root = planAppIdentity(plan).appRoot;
  return yield* Effect.forEach(
    volumes.filter(({ ref, labels }) => matches(ref.store, labels ?? {})),
    (volume) =>
      Effect.gen(function* () {
        const { ref, createdAt, identity } = volume;
        const listed = {
          store: ref.store,
          ...(ref.scope === undefined ? {} : { scope: ref.scope }),
          ...(createdAt === undefined ? {} : { createdAt }),
        };
        const unproven = {
          holders: [],
          candidate: undefined,
          listed: { ...listed, usage: { kind: "unproven" } },
        } as const;
        if (identity === undefined || identity.nativeName !== ref.store || identity.ownerRoot !== root)
          return unproven;
        const binding = yield* provider.locateVolume(ref, metadataLookup);
        if (
          binding.presence !== "present" ||
          !sameVolumeLocation(binding, identity) ||
          binding.identity?.generation !== identity.generation ||
          !sameVolumeLocation(binding, binding.identity) ||
          binding.identity.ownerRoot !== root ||
          binding.labels?.[VOLUME_INSTANCE_LABEL] !== identity.generation ||
          !matches(binding.nativeName, binding.labels)
        )
          return unproven;
        const holders = yield* provider.volumeHolders(ref);
        const { usage } = yield* classifyStorageHolders(owner, holders);
        const entry = { ...listed, usage };
        const candidate = engine === undefined ? undefined : candidateOf(entry, binding.identity, engine);
        return candidate === undefined
          ? { candidate, holders, listed: entry }
          : { candidate, holders, listed: { ...entry, approval: approvalToken(candidate.identity) } };
      }),
  );
});

const plannedStores = (plan: AppPlanBase): readonly Omit<Store, "presence">[] =>
  plan.stores.map((store) => {
    const mounts = mountedVolumes(plan, store.name);
    const [first] = mounts;
    const entry = first === undefined ? undefined : selectedStore({ plan, store, roleFrom: first, mounts });
    return {
      store: store.name,
      scope: store.scope,
      role: entry?.role ?? (store.kind === "cache" ? "cache" : "data"),
      ...(entry?.databaseFamily === undefined ? {} : { databaseFamily: entry.databaseFamily }),
      mounts: (entry?.mounts ?? []).map(({ service, target }) => {
        const path = selectStorageReset(plan, {
          services: [service],
          scope: { kind: "targets", targets: [target] },
        });
        return {
          service,
          target,
          // A reset naming only this service replaces the store unless a protection keeps it.
          serviceReset:
            classifyServiceStorageReset(plan, new Set([service])).kept.find(
              (entry) => entry.store.name === store.name,
            )?.reason ?? "replaced",
          pathReset:
            Result.isSuccess(path) && path.success.reset.some((entry) => entry.store.name === store.name),
        };
      }),
    };
  });

export const listAppStorage = Effect.fn("AppStorage.list")(function* (target?: ResolvedAppTarget) {
  const desired = yield* reconcileAppDataIdentity(
    yield* target === undefined
      ? resolveDesiredAppTargetReadOnly("existing")
      : reloadAppTarget(target, { readOnly: true, capabilities: "available", purpose: "existing" }),
    { capabilities: "available", purpose: "existing", readOnly: true },
  );
  const owner = yield* resolveStorageOwner(desired);
  const { plan, provider } = owner;
  const runtime = yield* observeRuntime(provider);
  const stores = yield* Effect.forEach(plannedStores(plan), (store) =>
    (runtime.kind === "running"
      ? provider
          .locateVolume({ app: planDataId(plan), store: store.store, scope: store.scope }, metadataLookup)
          .pipe(
            Effect.map(({ presence }) => presence ?? "unknown"),
            Effect.catch(() => Effect.succeed("unknown" as const)),
          )
      : Effect.succeed("unknown" as const)
    ).pipe(Effect.map((presence): Store => ({ ...store, presence }))),
  );
  const unused: StorageListResult["unused"] =
    runtime.kind === "running"
      ? yield* unusedAppVolumes(owner).pipe(
          Effect.map((volumes) => ({
            observed: true as const,
            volumes: volumes.map(({ listed }) => listed),
          })),
          Effect.catch((error) => Effect.succeed({ observed: false as const, reason: error.message })),
        )
      : {
          observed: false,
          reason:
            runtime.kind === "idle"
              ? "The container runtime is idle."
              : (runtime.error?.message ?? "The container runtime is unavailable."),
        };
  return { app: plan.name, stores, unused } satisfies StorageListResult;
});
