import { Predicate } from "effect";
import type { MatrixFilter } from "./plan-admission.ts";
import type { JobIntent, LegIntent } from "./planning/intent.ts";
import type { MatrixValue } from "./planning/matrix.ts";

/** What `--matrix` saw across workflows; zero matches only fail when some expansion was known. */
export interface MatrixTally {
  known: boolean;
  matched: number;
  readonly axes: Set<string>;
}
export const matrixTally = (): MatrixTally => ({ known: false, matched: 0, axes: new Set() });

const isList = (value: MatrixValue | undefined): value is readonly MatrixValue[] => Array.isArray(value);
const equal = (left: MatrixValue | undefined, right: MatrixValue): boolean => {
  if (left === right) return true;
  if (isList(left) && isList(right))
    return left.length === right.length && left.every((item, index) => equal(item, right[index] ?? null));
  if (!Predicate.isObject(left) || !Predicate.isObject(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key] ?? null))
  );
};
const legMatches = (leg: LegIntent, filters: readonly MatrixFilter[]): boolean =>
  filters.every(({ axis, raw, value }) => {
    const actual = leg.matrix[axis];
    return (
      equal(actual, value) ||
      ((typeof actual === "string" || typeof actual === "number" || typeof actual === "boolean") &&
        String(actual) === raw)
    );
  });

/** Keep only the selected job, and only its legs that match every `--matrix` filter. */
export const selectJobs = (
  selection: { readonly job?: string; readonly matrix: readonly MatrixFilter[] },
  intents: readonly JobIntent[],
  tally: MatrixTally,
): readonly JobIntent[] => {
  if (selection.job === undefined) return intents;
  return intents
    .filter((intent) => intent.job.id.value === selection.job)
    .map((intent) => {
      const { strategy } = intent;
      if (selection.matrix.length === 0 || strategy.status !== "known") return intent;
      tally.known = true;
      for (const leg of strategy.legs) for (const axis of Object.keys(leg.matrix)) tally.axes.add(axis);
      const legs = strategy.legs.filter((leg) => legMatches(leg, selection.matrix));
      tally.matched += legs.length;
      return { ...intent, strategy: { ...strategy, legs } };
    });
};
