import { AbsolutePath, AppId, ProviderId } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { TeardownProvider, requireOwningEngine } from "../providers/app-placement.ts";
import { matchesAppPlanIdentity } from "../providers/app-plan-identity.ts";
import { prepareTeardownOwners } from "../providers/runtime-observation.ts";
import { readDiscardableStart } from "./accelerated-start-disposal.ts";
import { canonicalMissingAppRoot } from "./app-mutation-lock.ts";
import { PinnedAppRoot } from "./app-root-identity.ts";
import { ownedSnapshots } from "./destroy-snapshots.ts";

/** Gather durable ownership before evidence resolution can contact a runtime. */
export const prepareDestroyOwners = Effect.fn("AppOperation.prepareDestroyOwners")(function* (
  path: string,
  options: {
    readonly providerId?: ProviderId;
    readonly purgeSnapshots?: boolean;
    readonly target?: ResolvedAppTarget;
    readonly roots?: readonly AbsolutePath[];
  },
) {
  const root = AbsolutePath.make(yield* canonicalMissingAppRoot(path));
  const registry = yield* RuntimeProviderRegistry;
  const selected = yield* TeardownProvider;
  const roots = options.roots ?? [root];
  // An explicit provider reads only its own applied state; another provider's failure cannot block it.
  const plans = (yield* Effect.forEach(roots, (root) =>
    registry.appliedPlansFor(
      root,
      selected === undefined ? undefined : { providerId: ProviderId.make(selected) },
    ),
  )).flat();
  const ownership =
    registry.resourceOwnership === undefined
      ? []
      : yield* Effect.forEach(selected === undefined ? yield* registry.list : [selected], (id) =>
          Effect.forEach(
            roots,
            (root) => registry.resourceOwnership?.(id, root) ?? Effect.succeed(undefined),
          ),
        );
  const journals = yield* Effect.forEach(roots, (root) =>
    readDiscardableStart({ kind: "user", id: AppId.make(root), root }).pipe(
      Effect.provideService(PinnedAppRoot, { requestedRoot: root, canonicalRoot: root }),
      Effect.map(({ pending }) => pending),
    ),
  );
  const snapshots = options.purgeSnapshots === true ? yield* ownedSnapshots(roots) : [];
  const app = options.target?.app ?? { kind: "user" as const, id: "" };
  const matching = plans.filter((plan) => matchesAppPlanIdentity(plan, app));
  const appOwners = [
    ...matching.map((plan) => plan.provider),
    // A target without a Landofile is the caller's applied evidence; a desired target proves nothing.
    ...(options.target === undefined || options.target.landofile !== undefined
      ? []
      : [options.target.plan.provider]),
    ...ownership.flat().flatMap((hint) => (hint === undefined ? [] : [hint.providerId])),
    ...journals.flatMap((pending) =>
      pending === null || pending.phase === "completed" || !roots.includes(AbsolutePath.make(pending.appRoot))
        ? []
        : [pending.providerId],
    ),
  ];
  // --provider scopes app teardown, but --purge still removes this folder's snapshots everywhere.
  const owners = new Set(appOwners.filter((id) => selected === undefined || id === selected));
  for (const snapshot of snapshots) if (snapshot.native) owners.add(snapshot.native.provider);
  const providers = yield* Effect.forEach(owners, (id) => registry.select(ProviderId.make(id)));
  for (const provider of providers)
    if (provider.id !== options.providerId) yield* requireOwningEngine(provider, app.kind, matching);
  yield* prepareTeardownOwners(providers);
  return new Set(providers.map((provider) => provider.id));
});
