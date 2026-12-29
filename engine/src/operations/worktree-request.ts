import { type GitWorktree, worktreeIncarnation } from "@lando/git/worktrees";
import { sha256Hex } from "@lando/sdk/digest";
import { AppWorktreeError } from "@lando/sdk/errors";
import {
  APP_SLUG_MAX_LENGTH,
  type AppPlanBase,
  type CreateWorktreeOptions,
  asciiAppSlug,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { proveWorktreeLocal } from "./worktree-local.ts";
import { provisionChanged } from "./worktree-provision.ts";
import type { WorktreeRepository } from "./worktree-repository.ts";

export function normalizeWorktreeSlug(name: string): string | undefined {
  if (/[/\\\p{Cc}]/u.test(name)) return undefined;
  const slug = asciiAppSlug(name)
    .slice(0, APP_SLUG_MAX_LENGTH - 2)
    .replace(/-+$/u, "");
  return slug === "" ? undefined : slug;
}

export const worktreeSlug = Effect.fnUntraced(function* (input: CreateWorktreeOptions) {
  const slug = normalizeWorktreeSlug(input.name);
  if (slug === undefined)
    return yield* new AppWorktreeError({
      reason: "invalid-name",
      message: "A worktree name must contain letters or digits and cannot be a path.",
      remediation: "Use a name such as preview-api. Supply a branch separately with --branch.",
    });
  if (input.seedData === true && input.fromCheckpoint !== undefined)
    return yield* new AppWorktreeError({
      reason: "conflicting-options",
      message: "Choose either --seed-data or --from-checkpoint.",
      remediation: "Retry with only one seed source.",
    });
  if (
    input.adopt === true &&
    (input.path === undefined || input.branch !== undefined || input.fromRef !== undefined)
  )
    return yield* new AppWorktreeError({
      reason: "conflicting-options",
      message: "Adoption requires --path and cannot change the checkout's branch or starting ref.",
      remediation: "Pass --adopt --path <linked-worktree> without --branch or --from-ref.",
    });
  if (
    input.profiles !== undefined &&
    input.profiles.length > 0 &&
    input.start !== true &&
    input.seedData !== true &&
    input.fromCheckpoint === undefined
  )
    return yield* new AppWorktreeError({
      reason: "profile-without-activation",
      message: "There is no activation or seed operation to select services for.",
      remediation: "Use --profile with --start, --seed-data, or --from-checkpoint.",
    });

  return slug;
});

export function isolatedWorktreeName(sourceSlug: string, slug: string) {
  const base = sourceSlug.slice(0, APP_SLUG_MAX_LENGTH - slug.length - 1).replace(/-+$/u, "");
  return `${base}-${slug}`;
}

/** Ignore runtime-only details such as resolved ports, timestamps and injected credentials. */
export const seedBinding = (plan: AppPlanBase) => {
  const { appRoot, ownerKey, dataRoot } = planAppIdentity(plan);
  const stores = plan.stores.filter(({ kind, scope }) => kind === "data" && scope !== "global");
  const services = Object.values(plan.services).map((service) => {
    const mounts = service.mounts.flatMap((mount) => {
      if (mount.type === "volume" && stores.some(({ name }) => name === mount.store))
        return [[mount.type, mount.store, mount.target, mount.subpath, mount.readOnly]];
      if (service.sqlite && mount.type === "bind") return [[mount.type, mount.source, mount.target]];
      return [];
    });
    return JSON.stringify([
      service.name,
      service.type,
      service.serviceTypeId,
      service.dataVersion?.target,
      service.connection?.creds.database,
      service.sqlite?.path,
      mounts,
    ]);
  });
  return sha256Hex(
    JSON.stringify([
      appRoot,
      ownerKey,
      dataRoot,
      plan.id,
      plan.name,
      planDataId(plan),
      plan.provider,
      stores
        .map(({ name, scope, driver, driverOpts }) =>
          JSON.stringify([name, scope, driver, Object.entries(driverOpts ?? {}).sort()]),
        )
        .sort(),
      services.sort(),
    ]),
  );
};

export const worktreeRequest = Effect.fnUntraced(function* (
  repository: WorktreeRepository,
  tree: GitWorktree,
  {
    options,
    checkpointId,
  }: { readonly options: CreateWorktreeOptions; readonly checkpointId: string | undefined },
) {
  const local = yield* proveWorktreeLocal(tree.path);
  if (local === undefined) return yield* provisionChanged(tree.path);
  const { dev, ino, ctimeNs, mtimeNs } = local.stat;
  const source = yield* worktreeIncarnation(repository.checkout, repository.commonDir, options.fromRef);
  const target = yield* worktreeIncarnation(tree, repository.commonDir);
  if (source.revision !== undefined && source.revision !== target.head)
    return yield* provisionChanged(tree.path);
  return sha256Hex(
    JSON.stringify([
      source,
      target,
      options.name,
      options.branch,
      options.fromRef,
      options.path,
      options.adopt === true,
      options.copyLocal === true,
      options.seedData === true,
      options.fromCheckpoint,
      checkpointId,
      options.start === true,
      options.profiles ?? [],
      local.digest,
      ...[dev, ino, ctimeNs, mtimeNs].map(String),
    ]),
  );
});
