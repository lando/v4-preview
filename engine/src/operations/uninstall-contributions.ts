import type { LandoPaths } from "@lando/paths";
import { UninstallContributionConflictError, causeMessage } from "@lando/sdk/errors";
import type { HostMaintenanceContribution, HostUninstallInput } from "@lando/sdk/plugins";
import type {
  HostChangeReceipt,
  HostPlatform,
  HostUninstallOutcome,
  HostUninstallStep,
  UninstallStepResult,
} from "@lando/sdk/schema";
import type { HostChangeStepRunner, PrivilegeService, StateStoreShape } from "@lando/sdk/services";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, type Exit } from "effect";

import { hostChangeOwnerName } from "../host-changes/plan.ts";
import type { HostChangeReceiptStore } from "../host-changes/receipts.ts";
import { makeContextStateStore, preparePluginStateRoot } from "../plugins/context-state.ts";
import type { HostMaintenanceRegistryShape } from "../runtime/host-maintenance";
import type { UninstallMode, UninstallPlanStep, UninstallStepOutcome } from "./uninstall.ts";
import { GIT_IGNORE_STEP } from "./uninstall-git-ignore.ts";
import { gateContributedUndo, keepDataDetail } from "./uninstall-host-changes.ts";

const BUILT_IN_UNINSTALL_STEP_IDS = [
  "running-apps",
  "managed-provider-machines",
  "podman-network-definitions",
  "runtime-service",
  "managed-provider-runtime",
  "mutagen-binary",
  "mutagen-agents",
  "global-app-state",
  "caches",
  "host-proxy-sessions",
  "installed-binary",
  "shell-entries",
  GIT_IGNORE_STEP,
  "user-conf-root",
  "user-data-root",
  "user-cache-root",
  "install-record",
  "host-change-receipts",
] as const;

const builtInIdSet: ReadonlySet<string> = new Set(BUILT_IN_UNINSTALL_STEP_IDS);

export interface ContributionBinding {
  readonly localStep: HostUninstallStep;
  readonly input: HostUninstallInput;
  readonly uninstall: NonNullable<HostMaintenanceContribution["uninstall"]>;
}

export type ElevateCapability = PrivilegeService["Service"]["elevate"];

export const contributedStepId = (maintainerId: string, localStepId: string): string =>
  `${maintainerId}:${localStepId}`;

export const independentUndoStepId = (pluginId: string, localStepId: string): string =>
  contributedStepId(hostChangeOwnerName(pluginId), localStepId);

export interface UninstallMaintenanceInput {
  readonly platform: HostPlatform;
  readonly receipts: ReadonlyArray<HostChangeReceipt>;
  readonly state: {
    readonly paths: Pick<LandoPaths, "roots" | "pluginsDir" | "pluginStateDir">;
    readonly stateStore: StateStoreShape;
    readonly privateFileAccess: PrivateFileAccess;
  };
}

export const hostUninstallInput = (
  { platform, receipts, state }: UninstallMaintenanceInput,
  pluginId: string,
  access: "read" | "write",
): HostUninstallInput => {
  const { paths } = state;
  const store = makeContextStateStore({
    ...state,
    pluginStateRoot: () => preparePluginStateRoot(paths, pluginId, access),
  });
  return {
    platform,
    userDataRoot: paths.roots.userDataRoot,
    receipts: receipts.filter(({ owner }) => owner === pluginId),
    // A default bucket read could quarantine a corrupt file.
    stateStore:
      access === "write" ? store : { ...store, open: (spec) => store.open({ ...spec, onCorrupt: "fail" }) },
  };
};

const toPlanStep = (id: string, local: HostUninstallStep): UninstallPlanStep => ({
  id,
  label: local.label,
  target: local.target,
  destructive: local.destructive,
  status: local.status,
  detail: local.detail,
});

export const planHostUninstallContributions = (
  registry: HostMaintenanceRegistryShape | undefined,
  input: UninstallMaintenanceInput & {
    readonly mode?: UninstallMode;
    readonly undo: ReadonlyArray<string>;
  },
): Effect.Effect<
  {
    readonly steps: ReadonlyArray<UninstallPlanStep>;
    readonly bindings: ReadonlyMap<string, ContributionBinding>;
  },
  UninstallContributionConflictError
> => {
  if (registry === undefined) {
    return Effect.succeed({ steps: [], bindings: new Map() });
  }

  return Effect.gen(function* () {
    const steps: UninstallPlanStep[] = [];
    const bindings = new Map<string, ContributionBinding>();
    const seen = new Set<string>();

    for (const maintainer of registry.maintainers) {
      const uninstall = maintainer.uninstall;
      if (uninstall === undefined) continue;

      const planInput = hostUninstallInput(input, maintainer.pluginId, "read");
      const planned = yield* uninstall.plan(planInput);
      const executeInput = hostUninstallInput(input, maintainer.pluginId, "write");

      for (const raw of planned) {
        const independentId =
          raw.receiptId === undefined && uninstall.undoSteps?.includes(raw.id)
            ? independentUndoStepId(maintainer.pluginId, raw.id)
            : undefined;
        const local: HostUninstallStep =
          input.mode === "keep-data" && raw.preserveOnKeepData === true && raw.status !== "skipped"
            ? { ...raw, status: "skipped", detail: keepDataDetail(raw.receiptId ?? independentId) }
            : gateContributedUndo(raw, input.undo, independentId);
        if (builtInIdSet.has(local.id)) {
          return yield* Effect.fail(
            new UninstallContributionConflictError({
              message: `Host maintainer "${maintainer.id}" contributed reserved uninstall step id "${local.id}".`,
              remediation:
                "Rename the contributed step id so it does not collide with a built-in uninstall step, then rerun uninstall.",
              maintainerId: maintainer.id,
              stepId: local.id,
              reason: "reserved",
            }),
          );
        }

        const composite =
          local.receiptId !== undefined && planInput.receipts.some(({ id }) => id === local.receiptId)
            ? local.receiptId
            : (independentId ?? contributedStepId(maintainer.id, local.id));
        if (seen.has(composite)) {
          return yield* Effect.fail(
            new UninstallContributionConflictError({
              message: `Duplicate host uninstall step id "${composite}" from maintainer "${maintainer.id}".`,
              remediation: "Ensure each host maintainer contributes unique step ids, then rerun uninstall.",
              maintainerId: maintainer.id,
              stepId: local.id,
              reason: "duplicate",
            }),
          );
        }
        seen.add(composite);

        steps.push(toPlanStep(composite, local));
        bindings.set(composite, {
          localStep: local,
          input: executeInput,
          uninstall,
        });
      }
    }

    return { steps, bindings };
  });
};

export const conflictResultStep = (error: UninstallContributionConflictError): UninstallStepResult => ({
  id: "host-maintenance-contributions",
  label: "host maintenance contributions",
  target: contributedStepId(error.maintainerId, error.stepId),
  destructive: false,
  status: "manual",
  detail: `${error.message} ${error.remediation}`,
  outcome: "failed",
  error: error.message,
});

/** Moves the receipt a step undoes through its undo lifecycle; absent when the step undoes none. */
const receiptLifecycle = (store: HostChangeReceiptStore | undefined, step: HostUninstallStep) => {
  const id = step.receiptId;
  if (store === undefined || id === undefined) return undefined;
  return {
    begin: store.write({ operation: "begin-undo", id }),
    settle: (outcome: HostUninstallOutcome) =>
      store
        .write(
          // A step that found the change already gone settles it too.
          outcome.outcome === "completed" || outcome.outcome === "skipped"
            ? { operation: "forget", id }
            : { operation: "undo-failed", id },
        )
        .pipe(Effect.ignore),
  };
};

export const executeHostUninstallContribution = (
  binding: ContributionBinding,
  input: {
    /** Runs the step's declared change; absent when it declared none or no session exists. */
    readonly run?: HostChangeStepRunner;
    readonly receipts?: HostChangeReceiptStore;
  },
): Effect.Effect<HostUninstallOutcome> => {
  const { localStep, uninstall } = binding;
  return Effect.gen(function* () {
    const lifecycle = receiptLifecycle(input.receipts, localStep);
    if (lifecycle !== undefined) {
      const begun = yield* Effect.result(lifecycle.begin);
      if (begun._tag === "Failure") return { outcome: "failed" as const, error: begun.failure.message };
    }
    const exit = yield* Effect.exit(
      uninstall.execute({
        ...binding.input,
        step: localStep,
        ...(input.run === undefined ? {} : { run: input.run }),
      }),
    );
    const outcome = normalizeOutcome(exit);
    if (lifecycle !== undefined) yield* lifecycle.settle(outcome);
    return outcome;
  });
};

const normalizeOutcome = (exit: Exit.Exit<HostUninstallOutcome>): HostUninstallOutcome => {
  if (exit._tag === "Failure") {
    return { outcome: "failed", error: causeMessage(exit.cause) };
  }
  const result = exit.value;
  // Rebuild from known fields: the caller spreads this over the plan step, so
  // extra keys a plugin returns (status, id) must not overwrite plan fields.
  const detail = result.detail === undefined ? {} : { detail: result.detail };
  switch (result.outcome) {
    case "completed":
      return { outcome: "completed", ...detail };
    case "skipped":
      return { outcome: "skipped", ...detail };
    case "manual":
      return { outcome: "manual", detail: result.detail };
    case "failed":
      return { outcome: "failed", error: result.error, ...detail };
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
};

/** True when an originally-owned contribution must block user-data-root deletion.
 * SDK execute outcomes do not prove absence on non-completed results (including
 * skipped), so any non-completed outcome from an owned plan step preserves the root.
 */
export const contributionBlocksUserDataRoot = (
  plannedStatus: UninstallPlanStep["status"],
  outcome: UninstallStepOutcome,
): boolean => plannedStatus === "owned" && outcome !== "completed";
