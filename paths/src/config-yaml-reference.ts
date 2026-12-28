import { type YamlDocument, type YamlNode, yamlChild, yamlLine } from "@lando/sdk/yaml";

type KeyPath = readonly (string | number)[];
type Definition = { readonly path: KeyPath; readonly node: YamlNode; readonly keyStart?: number };

const references = new WeakMap<
  object,
  { readonly doc: YamlDocument; readonly anchors: Map<string, Definition> }
>();

export const retainConfigReferences = (tree: object, doc: YamlDocument): void => {
  if (!doc.anchors.size && !doc.text.includes("<<")) return;
  const anchors = new Map<string, Definition>();
  const visit = (node: YamlNode, path: KeyPath): void => {
    if (node.anchor) anchors.set(node.anchor.name, { node, path });
    if (node.kind === "mapping") {
      for (const entry of node.entries) visit(entry.value, [...path, entry.key]);
    } else if (node.kind === "sequence") {
      for (const [index, item] of node.items.entries()) visit(item.value, [...path, index]);
    }
  };
  visit(doc.root, []);
  references.set(tree, { doc, anchors });
};

/** A key lookup follows parent references, but not an alias supplying the key's value. */
export const configReferenceLocation = (tree: object, path: KeyPath, target: "key" | "value" = "value") => {
  const refs = references.get(tree);
  if (!refs) return undefined;
  const resolve = (entry: Definition): Definition => {
    let target = entry;
    while (target.node.kind === "alias") {
      const anchor = refs.anchors.get(target.node.name);
      if (!anchor) break;
      target = anchor;
    }
    return target;
  };
  const field = (entry: Definition, key: string | number, mergeSource = false): Definition | undefined => {
    const { node, path } = resolve(entry);
    if (mergeSource && node.kind === "sequence") {
      for (const [index, item] of node.items.entries()) {
        const match = field({ node: item.value, path: [...path, index] }, key, true);
        if (match) return match;
      }
      return undefined;
    }
    const child = yamlChild(node, key);
    if (child)
      return {
        node: child.value,
        path: [...path, key],
        ...("keySpan" in child ? { keyStart: child.keySpan.start } : {}),
      };
    if (node.kind !== "mapping") return undefined;
    for (const merge of node.entries) {
      if (!merge.merge) continue;
      const match = field({ node: merge.value, path: [...path, "<<"] }, key, true);
      if (match) return match;
    }
    return undefined;
  };
  let entry: Definition = { node: refs.doc.root, path: [] };
  let referenced = false;
  for (const [index, key] of path.entries()) {
    const node = entry.node;
    referenced ||= !!node.anchor || (node.kind === "mapping" && node.entries.some((e) => e.merge));
    const child = field(entry, key);
    if (!child) break;
    entry = target === "key" && index === path.length - 1 ? child : resolve(child);
    referenced ||= child.node.kind === "alias";
  }
  if (!referenced && !entry.node.anchor) return undefined;
  const offset = target === "key" ? (entry.keyStart ?? entry.node.start) : entry.node.start;
  return { path: entry.path, line: yamlLine(refs.doc, offset).number };
};
