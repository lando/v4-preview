import { resolve as resolvePath } from "node:path";
import { findDiscoveredLandofilePath } from "@lando/landofile/service";
import { mapFailures } from "@lando/sdk/command-result";
import { AppResolveError } from "@lando/sdk/errors";
import { AbsolutePath, type ProviderId } from "@lando/sdk/schema";
import { FileSystem, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { TeardownProvider } from "../providers/app-placement.ts";
import {
  appResourceMatcher,
  matchesAppPlanIdentity,
  ownershipMismatch,
} from "../providers/app-plan-identity.ts";
import { canonicalMissingAppRoot, withAppMutationLock } from "./app-mutation-lock.ts";
import {
  type TeardownResolution,
  missingRootAppliedTarget,
  teardownResolutionAt,
} from "./applied-state-target.ts";
import { prepareDestroyOwners } from "./destroy-owners.ts";
import { snapshotLeftoverRoots } from "./destroy-snapshots.ts";
import type { HostInventory } from "./host-inventory.ts";

/** With no Landofile, plan or live resources, cleanup hints or purge leftovers can still be a target. */
export const requireDestroyLeftovers = Effect.fnUntraced(function* (
  root: AbsolutePath,
  { providerIds, appliedPlans }: HostInventory,
  purge: boolean,
) {
  if (purge && (yield* snapshotLeftoverRoots([root])).length > 0) return;
  const { resourceOwnership } = yield* RuntimeProviderRegistry;
  if (resourceOwnership !== undefined) {
    const belongsToApp = appResourceMatcher(appliedPlans, root, { kind: "user", id: "" });
    for (const providerId of providerIds) {
      const hints = yield* resourceOwnership(providerId, root);
      if (hints === undefined) continue;
      const mismatch = ownershipMismatch(hints, providerId, root);
      if (mismatch !== undefined) return yield* mismatch;
      if (hints.appIds.some((id) => belongsToApp(providerId, id))) return;
    }
  }
  yield* findDiscoveredLandofilePath();
});

const resolveDestroyRoots = Effect.fnUntraced(function* (root: string) {
  const requested = AbsolutePath.make(resolvePath(root));
  const canonical = AbsolutePath.make(
    yield* canonicalMissingAppRoot(root).pipe(
      mapFailures(
        (error) =>
          new AppResolveError({
            reason: "missing-root",
            detail: "unresolvable-root",
            message: `The app folder path ${requested} cannot be resolved.`,
            remediation:
              typeof error.cause === "object" &&
              error.cause !== null &&
              "code" in error.cause &&
              error.cause.code === "ENOENT"
                ? `Part of ${requested} is a symlink whose target no longer exists. Remove or fix that symlink, then run the same command again.`
                : `Check that you can read every folder in ${requested}, then rerun.`,
            cause: error,
          }),
      ),
    ),
  );
  return { requested, canonical, candidates: requested === canonical ? [requested] : [requested, canonical] };
});

type DestroyRoots = Effect.Success<ReturnType<typeof resolveDestroyRoots>>;

export const missingDestroyRoots = Effect.fnUntraced(function* (root: string) {
  const roots = yield* resolveDestroyRoots(root);
  const fs = yield* FileSystem;
  for (const candidate of roots.candidates) {
    if (yield* fs.exists(candidate))
      return yield* Effect.fail(
        new AppResolveError({
          reason: "mismatch",
          detail: "root-exists",
          message: `The app folder ${candidate} still exists.`,
          remediation: `Run \`lando destroy --keep-data\` from inside ${candidate} to retain named data volumes. --root is only for app folders that no longer exist.`,
        }),
      );
  }
  return roots;
});

/** A link on the way to a recorded root leads to a folder this app was never started in. */
export const recordedDestroyRoots = Effect.fnUntraced(function* (root: AbsolutePath) {
  const roots = yield* resolveDestroyRoots(root);
  if (roots.canonical !== root)
    return yield* Effect.fail(
      new AppResolveError({
        reason: "mismatch",
        detail: "canonical-root",
        message: `The app folder ${root} now leads to ${roots.canonical}.`,
        remediation: `Remove the symlink on the way to ${root}, then run the same command again.`,
      }),
    );
  return roots;
});

/** Finds what the records say an app folder owns. Whether the folder exists does not matter here. */
export const withDestroyRoots = Effect.fn("AppOperation.withDestroyRoots")(function* <A, E, R>(
  { requested, canonical, candidates }: DestroyRoots,
  options: { readonly purgeSnapshots?: boolean; readonly providerId?: ProviderId },
  body: (resolved: {
    readonly resolution: TeardownResolution;
    readonly candidates: readonly AbsolutePath[];
    readonly preparedOwners: ReadonlySet<string>;
  }) => Effect.Effect<A, E, R>,
) {
  return yield* withAppMutationLock(
    { kind: "user", id: canonical, root: canonical },
    Effect.gen(function* () {
      const preparedOwners = yield* prepareDestroyOwners(requested, { ...options, roots: candidates });
      const registry = yield* RuntimeProviderRegistry;
      const providerId = yield* TeardownProvider;
      const resolveAt = Effect.fnUntraced(function* (recorded: AbsolutePath) {
        const plans = (yield* registry.appliedPlansFor(
          recorded,
          providerId === undefined ? undefined : { providerId },
        )).filter(
          (plan) =>
            (providerId === undefined || plan.provider === providerId) &&
            matchesAppPlanIdentity(plan, { kind: "user", id: "" }),
        );
        return yield* teardownResolutionAt(
          recorded,
          false,
          (plan) => missingRootAppliedTarget(plan, recorded),
          plans[0] === undefined ? undefined : { kind: "user", id: plans[0].id },
        );
      });
      const requestedResolution = yield* resolveAt(requested);
      const resolution =
        requestedResolution.kind === "absent" && canonical !== requested
          ? yield* resolveAt(canonical)
          : requestedResolution;
      return yield* body({ resolution, candidates, preparedOwners });
    }),
  );
});
