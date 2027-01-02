import { AppWorktreeError } from "@lando/sdk/errors";
import type { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import {
  planLoadedApp,
  plannedAppTarget,
  resolveDesiredAppTargetAtRoot,
  resolveDesiredAppTargetReadOnlyAtRoot,
  withTargetPlan,
} from "../landofile/app-resolution.ts";
import { seedRefused, selectSeedProfiles } from "./checkpoint-seed-selection.ts";
import { reconcileDesiredDataIdentity } from "./data-identity-reconcile.ts";
import { selectRebuildPlan } from "./service-selection.ts";
import {
  type WorktreeProvision,
  advanceProvision,
  provisionChanged,
  sameProvision,
} from "./worktree-provision.ts";
import type { WorktreeTarget } from "./worktree-repository.ts";
import { seedBinding, type worktreeRequest } from "./worktree-request.ts";

export const isolatedNameOverridden = (path: AbsolutePath) =>
  new AppWorktreeError({
    reason: "isolated-name-overridden",
    path,
    message: "The target's Landofile overrides the isolated app name.",
    remediation: "Remove the overriding app name from the worktree's .lando.user configuration.",
  });

/** `check` makes the plan `start` would use, without repairing files or asking the provider. */
type WorktreeStartMode = "start" | "check";

/** Worktree activation consumes profiles before handing a create request to the provider. */
export const selectWorktreeStart = Effect.fnUntraced(function* (
  root: AbsolutePath,
  profiles: readonly string[],
  mode: WorktreeStartMode = "start",
) {
  const resolve = mode === "check" ? resolveDesiredAppTargetReadOnlyAtRoot : resolveDesiredAppTargetAtRoot;
  const preview = yield* resolve(root, "available", "existing");
  const selected = yield* selectSeedProfiles(preview.plan, profiles);
  return { preview, selected, mode };
});

export const planWorktreeStart = Effect.fnUntraced(function* ({
  preview,
  selected,
  mode,
}: Effect.Success<ReturnType<typeof selectWorktreeStart>>) {
  const root = preview.root;
  const services = Object.values(selected.services).map(({ name }) => name);
  if (services.length === 0) return undefined;

  if (preview.landofile === undefined)
    return yield* new AppWorktreeError({
      reason: "missing-landofile",
      path: root,
      message: "The selected worktree has no loaded Landofile for profile activation.",
      remediation: "Restore the worktree Landofile and retry.",
    });
  const { document, ...loaded } = preview.landofile;
  const authored = document.services;
  const landofile = {
    ...loaded,
    document:
      authored === undefined
        ? document
        : {
            ...document,
            services: Object.fromEntries(
              Object.entries(authored).map(([name, { profiles: _profiles, ...config }]) => [name, config]),
            ),
          },
  };
  const check = mode === "check";
  const options = { capabilities: check ? "available" : "live", purpose: "create", readOnly: check } as const;
  const plan = yield* planLoadedApp(landofile, options);
  const launch = yield* selectRebuildPlan(plan, services);
  if (Object.values(launch.services).some(({ name }) => !Object.hasOwn(selected.services, name)))
    return yield* new AppWorktreeError({
      reason: "inactive-dependency",
      path: root,
      message: "The live provider's service graph adds a dependency outside the selected worktree profiles.",
      remediation: "Select the dependency's profile explicitly or remove the dependency.",
    });
  return {
    target: plannedAppTarget(plan, landofile, options),
    services: services.length === Object.keys(plan.services).length ? undefined : services,
  };
});

export const resolveWorktreeStart = (
  root: AbsolutePath,
  profiles: readonly string[],
  mode?: WorktreeStartMode,
) => selectWorktreeStart(root, profiles, mode).pipe(Effect.flatMap(planWorktreeStart));

export type WorktreeSeed = WorktreeTarget & {
  readonly fromCheckpoint?: string;
  readonly profiles?: readonly string[];
  readonly start: boolean;
  readonly name: string;
  readonly source: string;
  readonly request: string;
  readonly verifyRequest: ReturnType<typeof worktreeRequest>;
  readonly pending: WorktreeProvision | null;
};

/** The target Landofile can require approval before its data bindings are knowable. */
export const planSeedTarget = Effect.fnUntraced(function* (seed: WorktreeSeed) {
  const { targetRoot, profiles, name, source, request, pending } = seed;
  const staged = { appRoot: targetRoot, name, request, source, target: pending?.target ?? null };
  if (pending === null) yield* advanceProvision(staged, { operation: "stage" });
  else if (!sameProvision(pending, staged)) return yield* provisionChanged(targetRoot);
  const selection = yield* selectWorktreeStart(targetRoot, profiles ?? []);
  if (selection.selected.name !== name) return yield* isolatedNameOverridden(targetRoot);
  const intent = { ...staged, target: seedBinding(selection.selected) };
  if (staged.target === null) yield* advanceProvision(intent, { operation: "bind" });
  else if (staged.target !== intent.target) return yield* provisionChanged(targetRoot);
  const launch = yield* planWorktreeStart(selection);
  if (launch === undefined)
    return yield* seedRefused(
      targetRoot,
      "no-active-services",
      "There are no active target services to seed.",
    );
  const current = yield* reconcileDesiredDataIdentity(launch.target, {
    capabilities: "live",
    purpose: "create",
  });
  const plan = yield* selectRebuildPlan(current.plan, launch.services);
  if (plan.name !== name) return yield* isolatedNameOverridden(targetRoot);
  if (seedBinding(plan) !== intent.target) return yield* provisionChanged(targetRoot);
  return { intent, target: withTargetPlan(current, plan) };
});
