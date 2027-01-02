import { basename, dirname, join, resolve } from "node:path";
import { gitLocalIgnored, requireWorktreeDestinationPath } from "@lando/git/worktrees";
import { findAppRoot } from "@lando/landofile/discovery";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { isPathWithin } from "@lando/paths";
import { AppWorktreeError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlanBase,
  type CreateWorktreeOptions,
  planAppIdentity,
} from "@lando/sdk/schema";
import { FileSystem, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { resolveDesiredAppTargetReadOnly } from "../landofile/app-resolution.ts";
import { readAppDataIdentity } from "../planner/data-identity.ts";
import { worktreeIsolation } from "../planner/worktree-isolation.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { workspaceAround } from "../workspaces/root-record.ts";
import { withAppMutationLock } from "./app-mutation-lock.ts";
import { canonicalAppRoot } from "./app-root-identity.ts";
import { withCheckpointParticipant } from "./checkpoint-stores.ts";
import { observeHostInventory } from "./host-inventory.ts";
import { withRecoveryEvents } from "./recovery-events.ts";
import { startApp } from "./start.ts";
import {
  adoptionRequired,
  missingWorktreeLandofile,
  worktreeCheckoutPreflight,
} from "./worktree-checkout.ts";
import { resolveWorktreeCheckpoint } from "./worktree-checkpoint.ts";
import {
  copyWorktreeLocal,
  preflightWorktreeLocal,
  prepareWorktreeLocal,
  withWorktreeDatabases,
} from "./worktree-local.ts";
import { describeWorktree, refuseTakenWorktreeName } from "./worktree-observation.ts";
import { isolatedNameOverridden, resolveWorktreeStart } from "./worktree-profile.ts";
import {
  advanceProvision,
  provisionAdvice,
  provisionChanged,
  readProvision,
  worktreeDataConflict,
} from "./worktree-provision.ts";
import {
  checkoutWorktree,
  inWorktreeTarget,
  pinWorktreeTarget,
  readWorktreeRepository,
  verifyLinkedWorktree,
  withWorktreeRepository,
  worktreePath,
} from "./worktree-repository.ts";
import { isolatedWorktreeName, seedBinding, worktreeRequest, worktreeSlug } from "./worktree-request.ts";

const startUnseeded = Effect.fnUntraced(function* (
  root: AbsolutePath,
  name: string,
  profiles: readonly string[],
) {
  const launch = yield* resolveWorktreeStart(root, profiles);
  if (launch === undefined) return;
  if (launch.target.plan.name !== name) return yield* isolatedNameOverridden(root);
  yield* startApp(launch.services === undefined ? {} : { services: launch.services }, launch.target);
});

const warnUnignoredLocal = Effect.fnUntraced(function* (path: AbsolutePath) {
  if (yield* gitLocalIgnored(path)) return;
  yield* publishCommandWarnings([
    {
      code: "LANDO_LOCAL_OVERRIDE_GIT",
      message: ".lando.local.yml is not ignored by Git in the new worktree.",
      remediation: "Exclude .lando.local.yml before committing or sharing changes from this worktree.",
      context: { file: join(path, ".lando.local.yml"), layer: "local", reason: "local-file-not-ignored" },
    },
  ]);
});

/** A worktree of a workspace would be an ordinary folder: no record names it, so nothing holds it back. */
const refuseInWorkspace = Effect.fnUntraced(function* (slug: string) {
  const cwd = yield* canonicalAppRoot(yield* discoveryCwd());
  const workspace = yield* workspaceAround(cwd);
  if (workspace === undefined) return;
  return yield* new AppWorktreeError({
    reason: "in-workspace",
    path: workspace.checkout.root,
    message: `This folder is in workspace ${workspace.name} of ${workspace.repository.root}. A worktree made here would be an ordinary project, without the workspace's restrictions.`,
    remediation: `In ${workspace.repository.root}, run \`lando workspace:create ${slug}\`.`,
  });
});

export const createAppWorktree = Effect.fn("AppWorktree.create")(function* (input: CreateWorktreeOptions) {
  const slug = yield* worktreeSlug(input);
  yield* refuseInWorkspace(slug);
  const repository = yield* readWorktreeRepository();
  const seeding = input.seedData === true || input.fromCheckpoint !== undefined;
  return yield* withWorktreeRepository(repository, (current) =>
    Effect.gen(function* () {
      const source = AbsolutePath.make(current.checkout.path);
      const requested = input.path ?? join(dirname(source), `${basename(source)}-${slug}`);
      const fs = yield* FileSystem;
      const stat = yield* fs
        .lstat(resolve(current.cwd, requested))
        .pipe(Effect.catchTag("FileNotFoundError", () => Effect.succeed(undefined)));
      const path = yield* worktreePath(current, requested);
      yield* requireWorktreeDestinationPath(path, current.commonDir);
      if (stat?.isSymbolicLink || isPathWithin(path, current.cwd))
        return yield* new AppWorktreeError({
          reason: "unsafe-destination",
          path,
          message:
            "The destination is a symlink, the calling checkout, or an ancestor of the current folder.",
          remediation: "Choose a different worktree directory.",
        });
      const root = AbsolutePath.make(path);
      const existing = current.trees.find((tree) => tree.path === path);
      const sourceLock = { kind: "user", id: source, root: source } as const;
      const targetLock = { kind: "user", id: root, root } as const;
      const readSource = Effect.fnUntraced(function* (readSettings: boolean) {
        // Check the copy form before planning can evaluate a TypeScript local layer.
        const local = input.copyLocal === true ? yield* copyWorktreeLocal(source, readSettings) : {};
        const base = yield* resolveDesiredAppTargetReadOnly("existing");
        if (base.root !== source)
          return yield* new AppWorktreeError({
            reason: "not-checkout-root",
            path: base.root,
            message: "The source Lando app is not at this Git checkout's root.",
            remediation: "Run worktree creation from a Lando app rooted at the Git checkout.",
          });
        return { base, local };
      });
      // Without a seed, finish reading the source before taking the target lock in either path order.
      const snapshot = seeding ? undefined : yield* withAppMutationLock(sourceLock, readSource(true));
      const create = Effect.gen(function* () {
        const record = yield* readProvision(root);
        const abandoned =
          record?.phase === "staged" &&
          record.appRoot === root &&
          existing === undefined &&
          (yield* fs
            .lstat(root)
            .pipe(Effect.catchTag("FileNotFoundError", () => Effect.succeed(undefined)))) === undefined
            ? record
            : null;
        const pending = abandoned === null ? record : null;
        // A seeded retry only starts the verified target. It never copies the source again.
        if (input.seedData === true && pending?.phase !== "seeded") {
          const conflict = yield* worktreeDataConflict(source);
          if (conflict !== undefined) return yield* new AppWorktreeError({ path: source, ...conflict });
        }
        const { base, local } = snapshot ?? (yield* readSource(pending === null));
        const name = isolatedWorktreeName(base.plan.slug, slug);
        if (
          pending !== null &&
          (!seeding || existing === undefined || pending.name !== name || pending.appRoot !== root)
        )
          return yield* provisionChanged(root);
        if (pending?.phase === "writing")
          return yield* new AppWorktreeError({
            reason: "seed-interrupted",
            path,
            message: "Cannot safely replay a worktree seed that may have written data.",
            remediation: provisionAdvice.writing,
          });
        yield* refuseTakenWorktreeName(current.trees, { path: root, name, slug });

        const identity = { name, "x-lando-worktree": worktreeIsolation(base.plan, slug) };
        let sourcePlan: AppPlanBase = base.plan;
        if (seeding || abandoned !== null) {
          const registry = yield* RuntimeProviderRegistry;
          const data = yield* readAppDataIdentity(planAppIdentity({ root }));
          if (pending?.phase === "seeded") {
            if (data?.appRoot !== root || data.name !== name) return yield* provisionChanged(root);
          } else if (
            data !== null ||
            (yield* registry.resolveAppliedPlan(root, undefined, "exact")) !== undefined
          )
            return yield* new AppWorktreeError({
              reason: "target-app-applied",
              path,
              message: "This worktree already owns an app or retained data; no local override was changed.",
              remediation: "Choose a fresh linked worktree or create a new one for seeding.",
            });
          // Before the first start, bind the expected stores rather than accepting any later source.
          if (seeding)
            sourcePlan = (yield* registry.resolveAppliedPlan(base.root, undefined, "exact")) ?? base.plan;
        }
        if (input.adopt === true && existing === undefined)
          return yield* new AppWorktreeError({
            reason: "not-a-worktree",
            path,
            message: "The adoption path is not listed in this repository.",
            remediation: "Use the exact linked path shown by `lando worktree:list`.",
          });
        const checkTarget = Effect.fnUntraced(function* (tree: typeof current.checkout) {
          const target = yield* pinWorktreeTarget(source, root);
          yield* verifyLinkedWorktree(current, tree);
          if (existing !== undefined && pending === null && input.adopt !== true)
            return yield* adoptionRequired(path, seeding);
          if (abandoned !== null) yield* advanceProvision(abandoned, { operation: "abandon" });
          if ((yield* findAppRoot(path)) !== root) return yield* missingWorktreeLandofile(path);
          return { tree, target };
        });
        const localIntent = { seeding, copyLocal: input.copyLocal === true };
        const retained = existing === undefined ? undefined : yield* checkTarget(existing);
        if (retained !== undefined && pending === null)
          yield* preflightWorktreeLocal(root, { ...local, ...identity }, localIntent);
        const checkpoint =
          input.fromCheckpoint === undefined
            ? undefined
            : yield* resolveWorktreeCheckpoint(sourcePlan, input.fromCheckpoint);
        const data =
          pending !== null || checkpoint === undefined
            ? local
            : withWorktreeDatabases(local, checkpoint.databases, base.root);
        if (data instanceof AppWorktreeError) return yield* data;
        return yield* withRecoveryEvents(
          "worktree-create",
          Effect.gen(function* () {
            const { tree, target } =
              retained ??
              (yield* checkoutWorktree({
                root: base.root,
                path,
                branch: input.branch ?? input.name,
                preflight: worktreeCheckoutPreflight(path),
                ...(input.fromRef === undefined ? {} : { fromRef: input.fromRef }),
              }).pipe(Effect.flatMap(checkTarget)));
            if (pending === null) {
              yield* prepareWorktreeLocal(root, { ...data, ...identity }, localIntent);
              yield* warnUnignoredLocal(root);
            }
            if (seeding) {
              const request = worktreeRequest(current, tree, {
                options: input,
                checkpointId: checkpoint?.id,
              });
              const fingerprint = yield* request;
              if (pending !== null) {
                if (pending.request !== fingerprint) return yield* provisionChanged(root);
                yield* preflightWorktreeLocal(root, identity, { seeding: false });
              }
              const { startSeededWorktree } = yield* Effect.promise(() => import("./checkpoint-seed.ts"));
              yield* startSeededWorktree({
                ...target,
                name,
                source: seedBinding(sourcePlan),
                request: fingerprint,
                verifyRequest: request,
                pending,
                start: input.start === true,
                ...(input.profiles === undefined ? {} : { profiles: input.profiles }),
                ...(checkpoint === undefined ? {} : { fromCheckpoint: checkpoint.id }),
              });
            } else if (input.start === true)
              yield* inWorktreeTarget(target, startUnseeded(root, name, input.profiles ?? []));
            return yield* describeWorktree(tree, yield* observeHostInventory(), name);
          }),
          ({ path, head }) => ({ message: "The worktree app was configured.", context: { path, head } }),
        );
      });
      if (!seeding) return yield* withAppMutationLock(targetLock, create);
      const [first, second] =
        source < root ? ([sourceLock, targetLock] as const) : ([targetLock, sourceLock] as const);
      const seed = withCheckpointParticipant(create);
      return yield* withAppMutationLock(first, withAppMutationLock(second, seed));
    }),
  );
});
