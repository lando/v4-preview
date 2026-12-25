import { Result } from "effect";
import type { CompiledFileMessageDeclaration } from "./file-message-declarations.ts";

export type MergeStepAssignmentIssue = {
  readonly mergeIndex: number;
  readonly kind: "missing" | "ambiguous";
};

/**
 * Associate already-decoded merge selectors with positions in the final
 * step list, after composition and implicit insertion.
 * Only the selector projection is needed: merge payloads and step conditions
 * are not inspected. A failure returns no partial assignment list.
 */
export function assignMergeSteps(input: {
  readonly steps: readonly (
    | CompiledFileMessageDeclaration
    | { readonly id?: string; readonly template: string }
    | { readonly lando: true }
  )[];
  readonly selectors: readonly (string | undefined)[];
}): Result.Result<readonly number[], MergeStepAssignmentIssue> {
  const files = input.steps.flatMap((step, index) => ("files" in step ? [{ id: step.id, index }] : []));
  const assignments: number[] = [];
  for (const [mergeIndex, selector] of input.selectors.entries()) {
    const matches = selector === undefined ? files : files.filter(({ id }) => id === selector);
    const [match] = matches;
    if (match === undefined) return Result.fail({ mergeIndex, kind: "missing" });
    if (matches.length !== 1) return Result.fail({ mergeIndex, kind: "ambiguous" });
    assignments.push(match.index);
  }
  return Result.succeed(assignments);
}
