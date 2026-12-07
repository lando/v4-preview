import type { Expr } from "@actions/expressions/ast";
import { type ContextRoot, contextRoots, isContextRoot } from "../language/errors.ts";
import { expressionContextNames, expressionFunctionNames } from "../language/expressions.ts";
import type { ContextFacts } from "./index.ts";

export interface DependsInput {
  readonly asts: readonly Expr[];
  /** Context roots the field may read. */
  readonly allowed: readonly string[];
  readonly facts: ContextFacts;
  /** Whether the status functions can answer at this phase. */
  readonly statusKnown: boolean;
  /** The root that stopped evaluation, when the evaluator named one. */
  readonly stopped?: ContextRoot;
}

const statusCalls = ["success", "failure", "cancelled"];

/**
 * Every root a deferred expression waits on: the ones it references that have no
 * facts at this phase, the status functions when no status snapshot exists, and the
 * partly-known root (`github`, `vars`, a partial `needs`) that actually stopped it.
 */
export const deferredDepends = (input: DependsInput): readonly ContextRoot[] => {
  const found = new Set<ContextRoot>(input.stopped === undefined ? [] : [input.stopped]);
  const open: readonly string[] = input.facts.open ?? [];
  for (const ast of input.asts) {
    for (const name of expressionContextNames(ast))
      if (
        isContextRoot(name) &&
        input.allowed.includes(name) &&
        !open.includes(name) &&
        Object.getOwnPropertyDescriptor(input.facts, name)?.value === undefined
      )
        found.add(name);
    if (!input.statusKnown && expressionFunctionNames(ast).some((name) => statusCalls.includes(name)))
      found.add("job-status");
  }
  return contextRoots.filter((root) => found.has(root));
};
