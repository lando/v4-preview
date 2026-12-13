import type { UninstallPlanStep, UninstallStepResult } from "@lando/sdk/schema";
import { Effect } from "effect";
import { inspectGitGlobalIgnore, planGitGlobalIgnore } from "../services/git-global-ignore.ts";
import type { GitIgnoreHost } from "../services/git-global-ignore-file.ts";
import type { UninstallMode } from "./uninstall.ts";

export const GIT_IGNORE_STEP = "git-global-ignore";

export const gitIgnoreUninstallStep = Effect.fnUntraced(function* (
  host: GitIgnoreHost,
  mode: UninstallMode | undefined,
): Effect.fn.Return<UninstallPlanStep> {
  const { discoveredPath, plan } = yield* inspectGitGlobalIgnore(host);
  const base = {
    id: GIT_IGNORE_STEP,
    label: "global Git ignore rules",
    target: discoveredPath ?? "Git global excludes file",
    destructive: false,
  };
  if (plan.status !== "inspected")
    return {
      ...base,
      status: "skipped",
      detail: "Could not verify the global Git ignore file. Review it manually.",
    };
  switch (plan.ownership) {
    case "absent":
      return { ...base, status: "skipped", detail: "No Lando Git ignore block is present." };
    case "foreign":
      return {
        ...base,
        status: "user-owned",
        detail: "Leave another installation's Git ignore block in place.",
      };
    case "modified":
      return {
        ...base,
        status: "manual",
        detail: "The Lando Git ignore block was edited. Review it manually.",
      };
    case "owned":
      return mode === "purge"
        ? { ...base, status: "owned", detail: "Remove only this installation's unchanged Git ignore block." }
        : { ...base, status: "skipped", detail: "Preserve the Git ignore block unless purging." };
  }
});

export const removeGitIgnoreBlock = Effect.fnUntraced(function* (
  host: GitIgnoreHost,
  step: Extract<UninstallPlanStep, { readonly status: "owned" }>,
): Effect.fn.Return<UninstallStepResult> {
  const plan = yield* planGitGlobalIgnore(host);
  if (plan.status !== "inspected" || plan.path !== step.target || !plan.remove)
    return {
      ...step,
      outcome: "manual",
      detail: "Git configuration or block ownership changed. Review it manually.",
    };
  return (yield* plan.remove)
    ? { ...step, outcome: "completed" }
    : {
        ...step,
        outcome: "failed",
        error: "Could not safely update the Git ignore file. Check access and retry purge.",
      };
});
