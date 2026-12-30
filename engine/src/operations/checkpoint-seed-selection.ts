import { AppWorktreeError } from "@lando/sdk/errors";
import { type AppPlanBase, type SnapshotMetadata, clonedServiceParent } from "@lando/sdk/schema";
import { Effect, Predicate } from "effect";
import type { CheckpointStore } from "./checkpoint-stores.ts";
import { filteredPlan } from "./service-selection.ts";

export const seedRefused = (
  path: string,
  reason: string,
  message: string,
  remediation = "Use a new worktree with compatible services and unused storage; do not remove any existing data unless you intend to discard it.",
) =>
  new AppWorktreeError({
    path,
    reason,
    message,
    remediation,
  });

/** Match logical mount destinations, not the app-specific spelling of native stores. */
export const seedTargetStore = (
  target: AppPlanBase,
  member: CheckpointStore,
  candidates: readonly CheckpointStore[],
) => {
  const matches = candidates.filter((candidate) => {
    if (member.kind === "sqlite")
      return (
        candidate.kind === "sqlite" &&
        candidate.service === member.service &&
        candidate.store === member.store &&
        candidate.physical === undefined
      );
    if (candidate.kind !== member.kind) return false;
    if (member.kind === "sql" && candidate.service !== member.service) return false;
    return member.mounts.some(
      (source) =>
        source.service === member.service &&
        candidate.mounts.some(
          (mount) =>
            mount.service === member.service &&
            mount.target === source.target &&
            mount.subpath === source.subpath,
        ),
    );
  });
  const [match] = matches;
  return matches.length === 1 && match !== undefined
    ? Effect.succeed(match)
    : Effect.fail(
        seedRefused(
          target.root,
          "store-incompatible",
          `No unique compatible target for ${member.service}/${member.store}.`,
        ),
      );
};

/** The mount alone cannot distinguish MySQL from MariaDB, or a store repurposed since capture. */
export const matchesSeedMetadata = (
  plan: AppPlanBase,
  store: CheckpointStore,
  metadata: SnapshotMetadata | undefined,
) => {
  switch (store.kind) {
    case "volume":
      return metadata === undefined;
    case "sqlite":
      return metadata?.service === store.service && metadata.family === "sqlite";
    case "sql":
      return (
        metadata?.service === store.service &&
        metadata.family === plan.services[store.service]?.connection?.family
      );
    default:
      return store satisfies never;
  }
};

export const selectSeedProfiles = Effect.fnUntraced(function* <P extends AppPlanBase>(
  plan: P,
  profiles: readonly string[],
) {
  const known = new Set<string>();
  const selected = new Set<string>();
  const profileName = /^[a-z][a-z0-9-]{0,31}$/u;
  for (const requested of profiles)
    if (!profileName.test(requested))
      return yield* seedRefused(
        plan.root,
        "invalid-profile",
        `Invalid profile ${JSON.stringify(requested)}; use 1–32 lowercase letters, digits or hyphens, starting with a letter.`,
      );
  for (const { name, extensions } of Object.values(plan.services)) {
    const compose = extensions.compose;
    const declared =
      Predicate.isObject(compose) && Array.isArray(compose.profiles)
        ? compose.profiles.filter(Predicate.isString)
        : [];
    for (const profile of declared) {
      if (!profileName.test(profile))
        return yield* seedRefused(
          plan.root,
          "invalid-profile",
          `Service ${name} uses invalid profile ${JSON.stringify(profile)}.`,
        );
      known.add(profile);
    }
    if (declared.length === 0 || declared.some((profile) => profiles.includes(profile))) selected.add(name);
  }
  for (const requested of profiles)
    if (!known.has(requested))
      return yield* seedRefused(
        plan.root,
        "unknown-profile",
        `The worktree has no profile named ${requested}.`,
      );
  for (const service of Object.values(plan.services)) {
    const parent = clonedServiceParent(service);
    if (parent !== undefined && !selected.has(parent)) selected.delete(service.name);
  }
  if (selected.size === 0)
    return yield* seedRefused(
      plan.root,
      "no-active-services",
      "No worktree services are active for the selected profiles.",
    );
  for (const service of Object.values(plan.services)) {
    if (!selected.has(service.name)) continue;
    const missing = service.dependsOn.find(({ service: dependency }) => !selected.has(dependency));
    if (missing !== undefined)
      return yield* seedRefused(
        plan.root,
        "inactive-dependency",
        `${service.name} depends on ${missing.service}, which has an inactive profile.`,
      );
  }
  return filteredPlan(plan, [...selected]);
});
