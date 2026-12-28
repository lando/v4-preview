import { type YamlDocument, type YamlNode, yamlLine } from "@lando/sdk/yaml";

// A multiline value's span includes later lines; a header splice must stop before its comment.
export const headerEnd = (doc: YamlDocument, node: YamlNode): number => {
  if (node.anchor) {
    const first =
      node.kind === "mapping" && node.style === "block"
        ? node.entries[0]?.keySpan
        : node.kind === "sequence" && node.style === "block"
          ? node.items[0]?.marker
          : undefined;
    if (first && first.start >= yamlLine(doc, node.anchor.end).end) return node.anchor.end;
  }
  switch (node.kind) {
    case "mapping": {
      if (node.style === "flow") return node.end;
      const first = node.entries[0];
      if (!first) return node.end;
      if (first.explicit) return first.keySpan.end;
      return first.value.start > yamlLine(doc, first.colon).contentEnd
        ? first.colon
        : headerEnd(doc, first.value);
    }
    case "sequence": {
      if (node.style === "flow") return node.end;
      const first = node.items[0];
      return first ? headerEnd(doc, first.value) : node.end;
    }
    case "scalar":
      return "header" in node ? node.header.end : node.end;
    case "tagged":
      return node.payload && node.payload.start <= yamlLine(doc, node.tagSpan.end).contentEnd
        ? headerEnd(doc, node.payload)
        : node.tagSpan.end;
    case "alias":
      return node.end;
    default:
      return node satisfies never;
  }
};
