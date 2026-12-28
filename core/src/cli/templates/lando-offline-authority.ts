import { exposedValues } from "@lando/engine/project-approval/exposure-facts";
import type { ProjectHostItem } from "@lando/landofile/project-host-inventory";
import { canonicalJson } from "@lando/sdk/digest";
import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";

/** Tooling and events are compared through grants, not exposure identities. */
export const offlineExposureKeys = (value: Record<string, unknown>, items: readonly ProjectHostItem[]) =>
  items.flatMap((item) => {
    const [field] = item.path;
    return field === "tooling" || field === "toolingDefaults" || field === "events"
      ? []
      : [{ item, key: canonicalJson([item.kind, item.status, item.source, exposedValues(value, item)]) }];
  });

const isLiteralNonHostService = (value: unknown): boolean =>
  typeof value === "string" && value.length > 0 && value !== ":host" && !containsExpressionOpener(value);

/** Across an opaque layer, only explicitly service-local work can be included automatically. */
export const isFragmentSelfEvidentlyServiceOnly = (
  fragment: Record<string, unknown>,
  opaqueTasks: ReadonlySet<string>,
): boolean => {
  if (Object.hasOwn(fragment, "toolingDefaults") && fragment.toolingDefaults !== undefined) return false;
  if (Object.hasOwn(fragment, "tooling") && fragment.tooling !== undefined) {
    if (!isPlainRecord(fragment.tooling)) return false;
    for (const [name, task] of Object.entries(fragment.tooling)) {
      if (!isPlainRecord(task) || opaqueTasks.has(name)) return false;
      if (!isLiteralNonHostService(task.service)) return false;
      if (Array.isArray(task.cmds)) {
        for (const step of task.cmds) {
          if (isPlainRecord(step) && step.service !== undefined && !isLiteralNonHostService(step.service)) {
            return false;
          }
        }
      }
      if (isPlainRecord(task.vars)) {
        for (const variable of Object.values(task.vars)) {
          if (
            isPlainRecord(variable) &&
            typeof variable.sh === "string" &&
            variable.service !== undefined &&
            !isLiteralNonHostService(variable.service)
          ) {
            return false;
          }
        }
      }
    }
  }
  if (Object.hasOwn(fragment, "events") && fragment.events !== undefined) {
    if (!isPlainRecord(fragment.events)) return false;
    for (const steps of Object.values(fragment.events)) {
      if (!Array.isArray(steps)) return false;
      for (const step of steps) {
        if (!isPlainRecord(step)) return false;
        if (step.task !== undefined || step.lando !== undefined) return false;
        if (
          (step.cmd !== undefined || typeof step.defer === "string") &&
          !isLiteralNonHostService(step.service)
        ) {
          return false;
        }
      }
    }
  }
  return true;
};
