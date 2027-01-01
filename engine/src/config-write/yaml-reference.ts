import { type ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import {
  type YamlAlias,
  type YamlDocument,
  type YamlMapping,
  type YamlNode,
  yamlChild,
  yamlDocumentValue,
} from "@lando/sdk/yaml";
import { Result } from "effect";
import type { UnsupportedEdit } from "./unsupported-edit";
import { editConfigInstruction } from "./write-advice.ts";

const hasReferences = (node: YamlNode): boolean => {
  if (node.anchor) return true;
  switch (node.kind) {
    case "alias":
      return true;
    case "mapping":
      return node.entries.some(({ value }) => hasReferences(value));
    case "sequence":
      return node.items.some(({ value }) => hasReferences(value));
    case "tagged":
      return node.payload !== undefined && hasReferences(node.payload);
    case "scalar":
      return false;
    default:
      return node satisfies never;
  }
};

/** Prove the selection is authored here and removing it will not leave a copy through an alias or merge. */
export const canExcludeYamlSelection = (doc: YamlDocument, path: ValidationIssuePath): boolean => {
  let node: YamlNode = doc.root;
  for (const key of path) {
    if (node.anchor) return false;
    const child = yamlChild(node, key);
    if (child === undefined) return false;
    node = child.value;
  }
  return !hasReferences(node);
};

// Follow only authored children enclosing the definition's offset, never the expanded alias tree.
const definitionPath = (
  node: YamlNode,
  target: YamlNode,
  path: ValidationIssuePath,
): ValidationIssuePath | undefined => {
  if (node === target) return path;
  if (target.start < node.start || target.end > node.end) return undefined;
  switch (node.kind) {
    case "mapping":
      for (const entry of node.entries) {
        const match = definitionPath(entry.value, target, [...path, entry.key]);
        if (match) return match;
      }
      return undefined;
    case "sequence":
      for (const [index, item] of node.items.entries()) {
        const match = definitionPath(item.value, target, [...path, index]);
        if (match) return match;
      }
      return undefined;
    case "tagged":
      return node.payload && definitionPath(node.payload, target, path);
    case "alias":
    case "scalar":
      return undefined;
    default:
      return node satisfies never;
  }
};

export const aliasRefusal = (
  doc: YamlDocument,
  alias: YamlAlias,
  edit: { readonly path: ValidationIssuePath; readonly rest: ValidationIssuePath },
): Result.Result<never, UnsupportedEdit> => {
  let target: YamlNode | undefined = alias;
  let path = edit.path;
  let name = alias.name;
  let addressable = false;
  for (const segment of [...edit.rest, undefined]) {
    while (target?.kind === "alias") {
      name = target.name;
      const previous = doc.anchors.get(name);
      // Valid projected documents have only backward, terminating references.
      target = previous && previous.start < target.start ? previous : undefined;
      if (target && target.kind !== "alias") {
        const found = definitionPath(doc.root, target, []);
        addressable =
          !!found &&
          !found.includes("<<") &&
          found.reduce<YamlNode | undefined>((node, key) => node && yamlChild(node, key)?.value, doc.root) ===
            target;
        path = found ?? path;
      }
    }
    if (segment === undefined) break;
    path = [...path, segment];
    target = target && yamlChild(target, segment)?.value;
    if (!target || segment === "<<") addressable = false;
  }
  const selector = formatValidationIssuePath(path);
  return Result.fail({
    reason: "anchor-or-alias",
    message: `The value at \`${selector}\` is shared by all aliases of &${name}.`,
    path: edit.path,
    ...(addressable ? { definitionPath: path } : {}),
    suggestion: (advice) =>
      `${editConfigInstruction(advice)} to change the shared definition &${name} at \`${selector}\`.`,
  });
};

/** Query each merge source in precedence order with the same projector that read the original. */
export const mergeSource = (
  doc: YamlDocument,
  mapping: YamlMapping,
  path: ValidationIssuePath,
): string | undefined => {
  const key = path.at(-1);
  if (typeof key !== "string") return undefined;
  const mergePath = [...path.slice(0, -1), "<<"];
  for (const entry of mapping.entries) {
    if (!entry.merge) continue;
    const list = entry.value.kind === "sequence";
    const sources = list ? entry.value.items : [entry];
    for (const [index, { value }] of sources.entries()) {
      const root = { ...mapping, entries: [{ ...entry, value }] };
      if (Object.hasOwn(yamlDocumentValue({ ...doc, root }), key))
        return value.kind === "alias"
          ? `*${value.name}`
          : value.anchor
            ? `&${value.anchor.name}`
            : formatValidationIssuePath(list ? [...mergePath, index] : mergePath);
    }
  }
  return undefined;
};
