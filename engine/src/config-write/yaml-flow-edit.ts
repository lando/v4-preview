import { type YamlDocument, doubleQuoteYamlScalar } from "@lando/sdk/yaml";
import { Result } from "effect";
import { flowFragment } from "./yaml-fragment";
import type { FlowList } from "./yaml-locate";

/** Splices one item of a populated single-line list, leaving the list on its line. */
export const editFlowItem = (
  doc: YamlDocument,
  list: FlowList,
  index: number,
  operation: "set" | "unset" | "append",
  value: unknown,
): Result.Result<{ readonly start: number; readonly end: number; readonly text: string }, string> => {
  const node = list.items[index]?.value;
  const change = (start: number, end: number, text: string) => Result.succeed({ start, end, text });
  if (operation === "unset" && node) {
    const next = list.items[index + 1]?.value;
    if (next) return change(node.start, next.start, "");
    const previous = list.items[index - 1]?.value;
    if (previous) return change(previous.end, node.end, "");
    const comma = doc.text.indexOf(",", node.end);
    return change(node.start, comma >= 0 && comma < list.end ? comma + 1 : node.end, "");
  }
  return Result.flatMap(flowFragment(value), (emitted) => {
    const last = list.items.at(-1)?.value;
    if (!node)
      return last ? change(last.end, last.end, `, ${emitted}`) : Result.fail("Expected a list item.");
    let text = emitted;
    if (typeof value === "string" && node.kind === "scalar") {
      if (node.style === "double") text = doubleQuoteYamlScalar(value);
      if (node.style === "single") {
        // A single-quoted scalar cannot encode control characters on one line.
        text = /[\p{Cc}\u2028\u2029\ufeff\ufffe\uffff]/u.test(value)
          ? doubleQuoteYamlScalar(value)
          : `'${value.replaceAll("'", "''")}'`;
      }
    }
    return change(node.anchor?.valueStart ?? node.start, node.end, text);
  });
};
