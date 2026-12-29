import { realpath } from "node:fs/promises";
import type { ManagedRuntimeTeardownResolution } from "@lando/container-runtime/podman/managed-runtime-dir";
import { isPathWithin } from "@lando/paths";
import { isErrnoCode } from "@lando/sdk/errors";
import type { PreparedUninstallCleanup, UninstallPlanStep } from "./uninstall";
import type { ContributionBinding } from "./uninstall-contributions";
import { canonicalRoot } from "./uninstall-input";
import {
  type PurgeProtection,
  UninstallProtectedPathError,
  keptDetail,
  type makePurgePathGuard,
  overlappingHoles,
} from "./uninstall-protected-paths.ts";

export const RETAIN_INSTALL_DETAIL = "Preserve for a rerun after the protected-path refusal is resolved.";

/** ENOENT means the target is already gone. Any other resolution failure must not become a delete. */
export const canonicalPurgeTarget = async (path: string): Promise<string | undefined> => {
  try {
    return await realpath(path);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw new UninstallProtectedPathError({
      message: `Lando could not prove that protected paths are outside "${path}".`,
      remediation: `Make "${path}" accessible, then rerun uninstall.`,
    });
  }
};

export interface UninstallPlanBuild {
  readonly steps: ReadonlyArray<UninstallPlanStep>;
  readonly contributionBindings: ReadonlyMap<string, ContributionBinding>;
  readonly resourceCleanup?: PreparedUninstallCleanup;
  /** One teardown resolution carrying protection, preparation, and cleanup for this operation. */
  readonly privateRuntimeResolution?: ManagedRuntimeTeardownResolution;
  readonly protection?: {
    readonly targets: ReadonlyMap<string, readonly string[]>;
    readonly read: NonNullable<ReturnType<typeof makePurgePathGuard>>;
    readonly state: PurgeProtection;
    readonly kept: ReadonlyMap<string, readonly string[]>;
    readonly installFiles: readonly string[];
    readonly skippedSweep?: readonly string[];
  };
}

export const refusalDetail = (error: UninstallProtectedPathError): string =>
  `${error.message} ${error.remediation}`;

const holdsInstallFile = (target: string, installFiles: readonly string[]): boolean => {
  const root = canonicalRoot(target);
  return installFiles.some((file) => isPathWithin(root, canonicalRoot(file)));
};

const keptPaths = (
  targets: readonly string[],
  kept: ReadonlyMap<string, readonly string[]>,
): readonly string[] => [...new Set(targets.flatMap((target) => kept.get(target) ?? []))];

export const skippedSweepDetail = (kept: readonly string[]): string =>
  `Skipped provider resource cleanup because ${keptDetail(kept)} Managed storage is kept. Remove leftover containers yourself if any remain.`;

export const presentUninstallPlan = ({
  steps,
  protection,
}: UninstallPlanBuild): readonly UninstallPlanStep[] =>
  steps.map((step) => {
    if (step.status !== "owned" || protection === undefined) return step;
    const targets = protection.targets.get(step.id) ?? [];
    if (protection.state._tag === "blocked") {
      if (targets.length > 0)
        return { ...step, status: "manual", detail: refusalDetail(protection.state.error) };
      if (
        step.id === "installed-binary" ||
        step.id === "install-record" ||
        targets.some((target) => holdsInstallFile(target, protection.installFiles))
      ) {
        return { ...step, status: "manual", detail: RETAIN_INSTALL_DETAIL };
      }
      return step;
    }
    if (step.id === "running-apps" && protection.skippedSweep !== undefined) {
      return { ...step, detail: skippedSweepDetail(protection.skippedSweep) };
    }
    const kept = keptPaths(targets, protection.kept);
    if (kept.length === 0) return step;
    return {
      ...step,
      detail: `${step.detail} Will keep ${kept.map((path) => `"${path}"`).join(", ")}.`,
    };
  });

export const inspectPlanProtection = async (input: {
  readonly read: ReturnType<typeof makePurgePathGuard>;
  readonly targets: ReadonlyMap<string, readonly string[]>;
  readonly storage: string;
  readonly installFiles: readonly string[];
}): Promise<UninstallPlanBuild["protection"]> => {
  const { read, targets, storage, installFiles } = input;
  if (read === undefined) return undefined;
  const state = await read();
  const kept = new Map<string, readonly string[]>();
  let skippedSweep: readonly string[] | undefined;
  let resolvedState = state;
  if (resolvedState?._tag === "open") {
    try {
      for (const target of new Set([...targets.values()].flat())) {
        const canonical = await canonicalPurgeTarget(target);
        if (canonical === undefined) continue;
        const pathsKept = overlappingHoles(canonical, resolvedState.holes).map((hole) => hole.path);
        if (pathsKept.length > 0) kept.set(target, pathsKept);
      }
      const canonical = await canonicalPurgeTarget(storage);
      if (canonical !== undefined) {
        const pathsKept = overlappingHoles(canonical, resolvedState.holes).map((hole) => hole.path);
        if (pathsKept.length > 0) skippedSweep = pathsKept;
      }
    } catch (cause) {
      if (!(cause instanceof UninstallProtectedPathError)) throw cause;
      resolvedState = { _tag: "blocked", error: cause };
      kept.clear();
      skippedSweep = undefined;
    }
  }
  return {
    targets,
    read,
    state: resolvedState,
    kept,
    installFiles,
    ...(skippedSweep === undefined ? {} : { skippedSweep }),
  };
};
