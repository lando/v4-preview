import type { LegacyMappingEntry, LegacyNode, LegacyScalarNode } from "./contract.ts";
import { parseQuotedScalar } from "./quoted-scalar.ts";
import { type LegacyScanner, isYamlBoundary, isYamlWhitespace } from "./scanner.ts";

const FLOW_INDICATOR = /[,[\]{}]/;
type ValueContext =
  | { readonly kind: "flow-value" }
  | { readonly kind: "block-value"; readonly minIndent: number };
type ScalarContext = ValueContext | { readonly kind: "flow-key" } | { readonly kind: "block-key" };

interface NodeProperties {
  readonly anchor: string | undefined;
  readonly tag: string | undefined;
  readonly start: number;
}

export class LegacyInlineParser {
  constructor(readonly scan: LegacyScanner) {}

  properties(): NodeProperties {
    const s = this.scan;
    const start = s.offset;
    let anchor: string | undefined;
    let tag: string | undefined;
    while (s.char === "&" || s.char === "!") {
      const at = s.offset;
      if (s.char === "&") {
        if (anchor !== undefined) s.fail("A YAML node cannot have two anchors.");
        s.offset += 1;
        anchor = this.reference();
        if (s.definedAnchors.has(anchor))
          s.fail(`Duplicate YAML anchor &${anchor}.`, at, "Define each anchor once before use.");
        s.definedAnchors.add(anchor);
      } else {
        if (tag !== undefined) s.fail("A YAML node cannot have two tags.");
        if (s.content.startsWith("!<", at)) {
          const end = s.content.indexOf(">", at + 2);
          if (end < 0 || end > s.lineEnd()) s.fail("Unterminated verbatim YAML tag.");
          s.offset = end + 1;
        } else {
          s.offset += 1;
          while (!s.done && !isYamlWhitespace(s.char) && !FLOW_INDICATOR.test(s.char)) s.offset += 1;
        }
        tag = s.content.slice(at, s.offset);
      }
      if (!s.done && !isYamlWhitespace(s.char)) s.fail("Expected whitespace after YAML node properties.");
      s.spaces();
    }
    return { anchor, tag, start };
  }

  decorate(node: LegacyNode, props: NodeProperties): LegacyNode {
    switch (node.kind) {
      case "alias":
        if (props.anchor !== undefined || props.tag !== undefined)
          this.scan.fail(
            "An alias cannot carry YAML node properties.",
            props.start,
            "Put the tag or anchor on the referenced node instead.",
          );
        return node;
      case "scalar":
      case "mapping":
      case "sequence": {
        // A block node can carry properties on both sides of a line break.
        if (props.anchor !== undefined && node.anchor !== undefined)
          this.scan.fail("A YAML node cannot have two anchors.", node.span.start.offset);
        if (props.tag !== undefined && node.tag !== undefined)
          this.scan.fail("A YAML node cannot have two tags.", node.span.start.offset);
        const anchor = props.anchor ?? node.anchor;
        const result = { ...node, anchor, tag: props.tag ?? node.tag };
        if (anchor !== undefined) this.scan.anchors.set(anchor, result);
        return result;
      }
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  }

  reference(): string {
    const s = this.scan;
    const start = s.offset;
    while (!s.done && !isYamlWhitespace(s.char) && !FLOW_INDICATOR.test(s.char)) s.offset += 1;
    if (s.offset === start)
      s.fail(
        "Invalid YAML reference name.",
        s.offset,
        "Use a non-empty name without whitespace or flow punctuation.",
      );
    return s.content.slice(start, s.offset);
  }

  read(depth: number, context: ValueContext): LegacyNode {
    const s = this.scan;
    s.depth(depth);
    s.structural();
    const props = this.properties();
    if (context.kind === "flow-value") s.flowSpace();
    const start = s.offset;
    let node: LegacyNode;
    if (s.char === "*") {
      s.offset += 1;
      const name = this.reference();
      if (!s.definedAnchors.has(name))
        s.fail(
          `Unknown YAML alias *${name}.`,
          start,
          "Define the anchor earlier in this document before using its alias.",
        );
      s.aliasCount += 1;
      node = { kind: "alias", name, span: s.span(start) };
    } else if (s.char === "[" || s.char === "{") node = this.collection(depth);
    else node = this.scalar(context);
    return this.decorate(node, props);
  }

  scalar(context: ScalarContext): LegacyScalarNode {
    const s = this.scan;
    if (s.char === "'" || s.char === '"') return parseQuotedScalar(s);
    const key = context.kind === "block-key" || context.kind === "flow-key";
    if (key && (s.char === "&" || s.char === "!" || s.char === "*"))
      s.fail(
        "YAML mapping keys cannot start with an anchor, tag, or alias.",
        s.offset,
        "Move the anchor or tag to the value.",
      );
    const flow = context.kind === "flow-value" || context.kind === "flow-key";
    const start = s.offset;
    const parts: string[] = [];
    let lineStart = start;
    let fold = "";
    let end = start;
    while (!s.done) {
      if (s.atBreak) {
        if (key) break;
        if (end > lineStart) parts.push(fold, s.content.slice(lineStart, end));
        let breaks: number;
        if (context.kind === "block-value") {
          breaks = s.blockPlainBreak(context.minIndent);
        } else {
          s.consumeBreak();
          breaks = 1 + s.significant();
          s.structural();
        }
        lineStart = s.offset;
        if (breaks === 0 || s.done || (flow && FLOW_INDICATOR.test(s.char))) break;
        fold = breaks === 1 ? " " : "\n".repeat(breaks - 1);
      }
      const char = s.char;
      if (flow && FLOW_INDICATOR.test(char)) break;
      if (char === "#" && (s.offset === start || isYamlWhitespace(s.content[s.offset - 1]))) break;
      if (
        char === ":" &&
        (isYamlBoundary(s.content[s.offset + 1]) || (flow && /[,\]}]/.test(s.content[s.offset + 1] ?? "")))
      ) {
        if (context.kind === "block-value" && lineStart !== start)
          s.fail(
            "Malformed YAML indentation: a plain scalar continuation contains a mapping separator.",
            lineStart,
            "Quote the scalar or use a block scalar; for a nested mapping, put child keys below a bare parent key.",
          );
        if (!key)
          s.fail(
            flow
              ? "Single-pair flow entries are not supported."
              : "Unexpected mapping separator in a scalar.",
            s.offset,
            flow
              ? "Use an explicit {key: value} mapping or quote the scalar."
              : "Quote the scalar or use a block scalar; otherwise start a nested mapping below a bare parent key.",
          );
        break;
      }
      s.offset += 1;
      if (!isYamlWhitespace(char)) end = s.offset;
    }
    if (end > lineStart) parts.push(fold, s.content.slice(lineStart, end));
    return { ...s.scalar(parts.join(""), "plain", start), span: s.span(start, end) };
  }

  private collection(depth: number): LegacyNode {
    const s = this.scan;
    const start = s.offset;
    const mapping = s.content[start] === "{";
    const close = mapping ? "}" : "]";
    const entries: LegacyMappingEntry[] = [];
    const items: LegacyNode[] = [];
    const keys = new Map<string, number>();
    s.offset += 1;
    s.flowSpace();
    while (s.char !== close) {
      if (s.done || /[\]}]/.test(s.char)) s.fail("Malformed flow collection: expected a closing delimiter.");
      s.structural();
      if (mapping) {
        const key = this.scalar({ kind: "flow-key" });
        if (key.text === "" && key.style === "plain") s.fail("Expected a scalar flow mapping key.");
        s.flowSpace();
        if (s.char !== ":") s.fail("Expected ':' after flow mapping key.");
        const projectedKey = s.uniqueKey(keys, key);
        s.offset += 1;
        s.flowSpace();
        const value = this.read(depth + 1, { kind: "flow-value" });
        entries.push({ key, projectedKey, value, span: { start: key.span.start, end: value.span.end } });
      } else {
        const value = this.read(depth + 1, { kind: "flow-value" });
        if (
          value.kind === "scalar" &&
          value.text === "" &&
          value.style === "plain" &&
          value.tag === undefined &&
          value.anchor === undefined
        )
          s.fail("Missing flow sequence entry.");
        items.push(value);
      }
      s.flowSpace();
      if (!mapping && s.char === ":")
        s.fail(
          "Single-pair flow entries are not supported.",
          s.offset,
          "Wrap the pair in an explicit {key: value} mapping.",
        );
      if (s.char === close) break;
      if (s.char !== ",") s.fail("Malformed flow collection: expected ',' or a closing delimiter.");
      s.offset += 1;
      s.flowSpace();
    }
    s.offset += 1;
    const span = s.span(start);
    return mapping
      ? { kind: "mapping", entries, span, tag: undefined, anchor: undefined }
      : { kind: "sequence", items, markers: [], span, tag: undefined, anchor: undefined };
  }
}
