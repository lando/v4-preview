export type Pair = { readonly base: number; readonly candidate: number };
type Interval = readonly [lower: number, upper: number];

const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

const summarizeSide = (values: readonly number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.slice(Math.floor((sorted.length - 1) / 2), Math.floor(sorted.length / 2) + 1);
  return { meanMs: mean(values), medianMs: mean(middle), minMs: values.reduce((a, b) => Math.min(a, b)) };
};

// Upper-rounded 97.5th percentiles of Student's t. Between rows use the smaller
// degrees of freedom so the two-sided interval is conservative, never narrower.
const criticalValues = [
  [1, 12.707],
  [2, 4.303],
  [3, 3.183],
  [4, 2.777],
  [5, 2.571],
  [6, 2.447],
  [7, 2.365],
  [8, 2.307],
  [9, 2.263],
  [10, 2.229],
  [15, 2.132],
  [20, 2.086],
  [30, 2.043],
  [40, 2.022],
  [59, 2.001],
  [120, 1.98],
  [1000, 1.963],
] as const;

export const summarizePairs = (pairs: readonly Pair[]) => {
  const df = pairs.length - 1;
  const row = criticalValues.findLast(([minimum]) => df >= minimum);
  if (!row) throw new RangeError("A paired interval needs at least two pairs");
  const deltas = pairs.map(({ base, candidate }) => candidate - base);
  const deltaMs = mean(deltas);
  const squaredDeviations = deltas.reduce((sum, d) => sum + (d - deltaMs) ** 2, 0);
  const margin = row[1] * Math.sqrt(squaredDeviations / df / pairs.length);
  return {
    pairs: pairs.length,
    base: summarizeSide(pairs.map((p) => p.base)),
    candidate: summarizeSide(pairs.map((p) => p.candidate)),
    deltaMs,
    ci95Ms: [deltaMs - margin, deltaMs + margin] as const,
  };
};

export const judge = ([lower, upper]: Interval, budgetMs: number, control?: Interval) => {
  if (control && (control[0] < -budgetMs / 2 || control[1] > budgetMs / 2)) return "inconclusive";
  if (upper <= budgetMs) return "pass";
  if (lower > budgetMs) return "fail";
  return "inconclusive";
};
