import * as data from "@actions/expressions/data/index";
import { ExpressionLimit } from "../language/errors.ts";
import { PartialDictionary } from "../language/partial.ts";
import type { Status } from "./status.ts";

/** What is known about one directly needed job. Anything not stated is unknown, never empty. */
export interface NeedFacts {
  readonly result?: Status;
  readonly outputs?: {
    readonly values: Readonly<Record<string, string>>;
    /** Every output is listed: an unlisted name reads as null instead of deferring. */
    readonly complete: boolean;
  };
}
const statuses: readonly string[] = ["success", "failure", "cancelled", "skipped"];

const outputsData = (outputs: NeedFacts["outputs"]): data.Dictionary => {
  const values = Object.entries(outputs?.values ?? {}).map(([key, value]) => {
    if (typeof value !== "string") throw new ExpressionLimit();
    return { key, value: new data.StringData(value) };
  });
  const known = new data.Dictionary(...values);
  return outputs?.complete === true ? known : new PartialDictionary(known, "unlisted", "needs");
};

/** The `needs` context: one entry per direct dependency, deferring on whatever is unknown. */
export const needsData = (needs: Readonly<Record<string, NeedFacts>>): data.Dictionary =>
  new data.Dictionary(
    ...Object.entries(needs).map(([key, need]) => {
      if (need.result !== undefined && !statuses.includes(need.result)) throw new ExpressionLimit();
      const known = new data.Dictionary(
        ...(need.result === undefined ? [] : [{ key: "result", value: new data.StringData(need.result) }]),
        { key: "outputs", value: outputsData(need.outputs) },
      );
      const complete = need.result !== undefined && need.outputs?.complete === true;
      return {
        key,
        value: complete
          ? known
          : new PartialDictionary(known, need.result === undefined ? ["result"] : [], "needs"),
      };
    }),
  );
