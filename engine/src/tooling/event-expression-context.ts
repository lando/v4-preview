import type { ExpressionContext } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { DateTime } from "effect";

/** Times are the only values an event schema decodes to something other than plain data. */
const expressionValue = (value: unknown): unknown => {
  if (DateTime.isDateTime(value)) return DateTime.formatIso(value);
  if (Array.isArray(value)) return value.map(expressionValue);
  return isPlainRecord(value) ? expressionRecord(value) : value;
};

const expressionRecord = (record: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [key, expressionValue(value)]));

/** What a step's expressions read as `event`: the published payload, with each time as ISO text. */
export const eventExpressionContext = (payload: ExpressionContext["event"]): ExpressionContext =>
  payload === undefined ? {} : { event: expressionRecord(payload) };
