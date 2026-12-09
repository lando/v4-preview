import { type YamlDocument, type YamlNode, yamlChild, yamlLine } from "@lando/sdk/yaml";

type KeyPath = readonly (string | number)[];
type Definition = { readonly path: KeyPath; readonly node: YamlNode };

// Keep syntax only for a projected tree that actually contains references, never for an unrelated candidate.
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

/** Repair uses the authored definition; attribution continues to name the winning effective path. */
export const configReferenceLocation = (tree: object, path: KeyPath) => {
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
    if (child) return { node: child.value, path: [...path, key] };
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
  for (const key of path) {
    const node = entry.node;
    referenced ||=
      !!node.anchor ||
      node.kind === "alias" ||
      (node.kind === "mapping" && node.entries.some((e) => e.merge));
    const child = field(entry, key);
    if (!child) break;
    entry = resolve(child);
    referenced ||= child.node.kind === "alias";
  }
  return referenced || entry.node.anchor
    ? { path: entry.path, line: yamlLine(refs.doc, entry.node.start).number }
    : undefined;
};
