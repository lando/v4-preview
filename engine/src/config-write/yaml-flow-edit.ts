import type { ValidationIssuePath } from "@lando/sdk/schema";
import { type YamlDocument, doubleQuoteYamlScalar, isYamlPlainSafe } from "@lando/sdk/yaml";
import { Result } from "effect";
import { type UnsupportedEdit, unsupported } from "./unsupported-edit";
import { fragment, itemFragment } from "./yaml-fragment";
import type { FlowListTarget } from "./yaml-locate";

type Change =
  | { readonly start: number; readonly end: number; readonly text: string }
  | { readonly children: string };

const flowScalar = (value: unknown, ending: string) => {
  if (typeof value === "string" && value.isWellFormed())
    return Result.succeed(isYamlPlainSafe(value) ? value : doubleQuoteYamlScalar(value));
  return Result.map(fragment("value", value, 0, ending), (line) => line.slice("value: ".length));
};

export const editFlowList = (
  doc: YamlDocument,
  target: FlowListTarget,
  edit: {
    readonly operation: "set" | "unset" | "append";
    readonly path: ValidationIssuePath;
    readonly value: unknown;
    readonly ending: string;
  },
): Result.Result<Change, UnsupportedEdit> => {
  const { flow, holder, index } = target;
  const { value, ending, path } = edit;
  const node = flow.items[index]?.value;
  const change = (start: number, end: number, text: string) => Result.succeed({ start, end, text });
  const refuse = (message: string) => unsupported("unrepresentable-value", message, path);
  if (edit.operation === "unset" && node) {
    const next = flow.items[index + 1]?.value;
    if (next) return change(node.start, next.start, "");
    const previous = flow.items[index - 1]?.value;
    if (previous) return change(previous.end, node.end, "");
    const comma = doc.text.indexOf(",", node.end);
    return change(node.start, comma >= 0 && comma < flow.end ? comma + 1 : node.end, "");
  }
  const lastItem = flow.items.at(-1)?.value;
  if ((value === null || typeof value !== "object") && lastItem) {
    const emitted = flowScalar(value, ending);
    if (Result.isFailure(emitted)) return refuse(emitted.failure);
    let text = emitted.success;
    if (!node) return change(lastItem.end, lastItem.end, `, ${text}`);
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
  }
  if (!("keySpan" in holder.member))
    return unsupported("flow-collection", "Cannot expand a nested flow collection.", path);
  const lines: string[] = [];
  const pad = " ".repeat(holder.indent + 2);
  for (const [i, { value: old }] of flow.items.entries()) {
    if (old.anchor || old.kind === "alias")
      return unsupported("anchor-or-alias", "Expanding this list would remove an anchor or alias.", path);
    if (old.kind !== "scalar")
      return unsupported(
        "flow-collection",
        "Cannot expand a list containing a nested flow collection.",
        path,
      );
    if (i !== index) lines.push(`${pad}- ${doc.text.slice(old.start, old.end)}`);
    else lines.push("");
  }
  let item: string;
  if (Array.isArray(value)) {
    const elements: string[] = [];
    for (const element of value) {
      if (element !== null && typeof element === "object")
        return unsupported(
          "flow-collection",
          "Cannot emit a nested flow collection inside the new list item.",
          path,
        );
      const emitted = flowScalar(element, ending);
      if (Result.isFailure(emitted)) return refuse(emitted.failure);
      elements.push(emitted.success);
    }
    item = `[${elements.join(", ")}]`;
  } else {
    const emitted = itemFragment(value, pad.length + 2);
    if (Result.isFailure(emitted)) return refuse(emitted.failure);
    item = emitted.success.join(ending);
  }
  lines[index] = `${pad}- ${item}`;
  return Result.succeed({ children: lines.join(ending) });
};
