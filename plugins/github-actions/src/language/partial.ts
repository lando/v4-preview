import * as data from "@actions/expressions/data/index";
import { UnavailableContext } from "./errors.ts";

// Semantic enumeration of a partial object must wait for its missing fields.
// Only the budget walker may inspect its known pairs without forcing those fields.
// `missing: "unlisted"` marks an open object: every absent member is unknown, not null.
const knownPairs = new WeakMap<data.Dictionary, () => ReturnType<data.Dictionary["pairs"]>>();
/** The known pairs of a partial object, for budget accounting only. */
export const partialKnownPairs = (value: data.Dictionary) => knownPairs.get(value)?.();
export class PartialDictionary extends data.Dictionary {
  constructor(
    value: data.Dictionary,
    private readonly missing: readonly string[] | "unlisted",
    private readonly root?: string,
  ) {
    super(...value.pairs());
    knownPairs.set(this, () => super.pairs());
  }
  override get(name: string): data.ExpressionData | undefined {
    const value = super.get(name);
    if (value === undefined && (this.missing === "unlisted" || this.missing.includes(name.toLowerCase())))
      throw new UnavailableContext(this.root);
    return value;
  }
  override pairs(): ReturnType<data.Dictionary["pairs"]> {
    throw new UnavailableContext(this.root);
  }
  override values(): data.ExpressionData[] {
    throw new UnavailableContext(this.root);
  }
}
/** Wrap every object below `value` so absent members defer on `root` instead of reading as null. */
export const openExpressionData = (value: data.ExpressionData, root: string): data.ExpressionData => {
  if (value instanceof data.Dictionary)
    return new PartialDictionary(
      new data.Dictionary(
        ...value.pairs().map((pair) => ({ key: pair.key, value: openExpressionData(pair.value, root) })),
      ),
      "unlisted",
      root,
    );
  if (value instanceof data.Array)
    return new data.Array(...value.values().map((item) => openExpressionData(item, root)));
  return value;
};
