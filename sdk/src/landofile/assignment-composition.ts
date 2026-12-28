import type { AssignmentSyntax } from "../schema/layer-merge.ts";
import { normalizeAssignmentList } from "./normalize-environment-sites.ts";
import type { ValueWithOrigins } from "./overlay-origins.ts";
import { isPlainRecord } from "./record.ts";

const emptyAssignmentMap = ({ value, origins }: ValueWithOrigins<unknown>): boolean =>
  isPlainRecord(value) && Object.keys(value).length === 0 && origins.children.size === 0 && !origins.unkeyed;

export const assignmentOperands = <Source>(
  left: ValueWithOrigins<Source>,
  right: ValueWithOrigins<Source>,
  site: { readonly syntax: AssignmentSyntax; readonly path: readonly (string | number)[] },
) => {
  if (
    !(Array.isArray(left.value) || Array.isArray(right.value)) ||
    !(Array.isArray(left.value) || isPlainRecord(left.value)) ||
    !(Array.isArray(right.value) || isPlainRecord(right.value))
  )
    return undefined;
  const project = ({ value, origins }: ValueWithOrigins<Source>) =>
    Array.isArray(value) ? normalizeAssignmentList({ value, origins }, site) : { value, origins };
  const lower = project(left);
  const higher = project(right);
  if (lower.origins.unkeyed && emptyAssignmentMap(right)) return { kind: "inherit", node: left } as const;
  if (
    higher.origins.unkeyed &&
    (emptyAssignmentMap(left) || (Array.isArray(left.value) && left.value.length === 0))
  )
    return { kind: "inherit", node: right } as const;
  return { kind: "combine", lower, higher } as const;
};
