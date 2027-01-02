import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { validationIssue } from "@lando/sdk/schema";
import { Effect } from "effect";
import { isMap, isNode, isScalar, isSeq, parseDocument } from "yaml";

// Keep input order, including numeric-looking selectors. Converting directly to
// a JS object would also lose duplicate keys before we can reject them.
const readMapping = (node: unknown, depth: number): [string, unknown][] => {
  if (!isMap(node) || node.tag || node.anchor || depth > 64) throw new Error("Invalid mapping");
  const keys = new Set<string>();
  return node.items.map(({ key, value }) => {
    if (
      !isScalar(key) ||
      key.tag ||
      key.anchor ||
      typeof key.value !== "string" ||
      key.value.includes("\0") ||
      keys.has(key.value)
    )
      throw new Error("Expected unique text keys");
    keys.add(key.value);
    return [key.value, literal(value, depth + 1)];
  });
};

const literal = (node: unknown, depth: number): unknown => {
  if (depth > 64) throw new Error("Too deeply nested");
  if (node === null) return null;
  if (isScalar(node) && !node.tag && !node.anchor) {
    const { value } = node;
    if (
      (typeof value === "string" && !value.includes("\0")) ||
      typeof value === "boolean" ||
      value === null ||
      (typeof value === "number" &&
        Number.isFinite(value) &&
        (!Number.isInteger(value) || Number.isSafeInteger(value)))
    )
      return value;
  }
  if (isSeq(node) && !node.tag && !node.anchor) return node.items.map((item) => literal(item, depth + 1));
  return Object.fromEntries(readMapping(node, depth));
};

export const parseBatchInput = (source: string, file: string) =>
  Effect.try({
    try: () => {
      if (Buffer.byteLength(source) > 1_048_576 || source.includes("\0")) throw new Error("Invalid source");
      const doc = parseDocument(source, { uniqueKeys: false, resolveKnownTags: false, prettyErrors: false });
      if (
        doc.directives?.yaml.version !== "1.2" ||
        doc.errors.length ||
        doc.warnings.length ||
        !isMap(doc.contents) ||
        doc.contents.items.length === 0 ||
        doc.contents.items.length > 128
      )
        throw new Error("Invalid batch");
      const items = doc.contents.items;
      return readMapping(doc.contents, 0).map(([key, value], index) => {
        // Preserve numeric spelling until the resolved path determines whether a mode is octal.
        const node = items[index]?.value;
        const range = isNode(node) ? node.range : undefined;
        if (!range) return { key, value, raw: "" };
        // Block values need the first line's indentation to match their continuation lines.
        const line = source.lastIndexOf("\n", range[0] - 1) + 1;
        const start = source.slice(line, range[0]).trim() === "" ? line : range[0];
        const raw = source.slice(start, range[1]);
        return { key, value, raw };
      });
    },
    // Parser diagnostics may quote any part of the input, including a selector.
    catch: () =>
      new LandofileWriteValidationError({
        file,
        message: "Invalid --from-file mapping.",
        issues: [
          validationIssue(
            [],
            "Expected one YAML or JSON mapping with 1 to 128 distinct selectors and literal values.",
          ),
        ],
        remediation:
          "Use unique text keys, finite numbers, safe integers and plain data without tags, anchors or aliases.",
      }),
  });
