import { LineCounter, isAlias, isCollection, isNode, isPair, isScalar, parseDocument } from "yaml";
import { limits } from "../diagnostics.ts";
import { indexWorkflowSource } from "../source-context.ts";
import { type LanguageSource, languageError, languageSource, sourceNameLimit } from "./errors.ts";

export interface AliasProvenance {
  readonly use: LanguageSource;
  readonly anchor: LanguageSource;
}
type WarningPolicy = "ignore-warnings" | "reject-warnings";
interface PendingNode {
  readonly node: unknown;
  readonly depth: number;
  readonly ancestors: ReadonlySet<unknown>;
  readonly expansion?: LanguageSource;
}
export const preflightLanguage = (name: string, content: string, warnings: WarningPolicy) => {
  const source = { file: name };
  if (name.length > sourceNameLimit) throw languageError("source-limit", source);
  if (content.length > limits.fileBytes || new TextEncoder().encode(content).length > limits.fileBytes)
    throw languageError("file-limit", source);
  const counter = new LineCounter();
  const document = parseDocument(content, {
    uniqueKeys: false,
    lineCounter: counter,
    // Strict language parsing accepts core tags only. The YAML library otherwise
    // constructs native values such as Date and Uint8Array for non-core tags.
    ...(warnings === "reject-warnings" ? { schema: "core", resolveKnownTags: false } : {}),
  });
  const at = (offset: number | undefined): LanguageSource => {
    const p = offset === undefined ? undefined : counter.linePos(offset);
    return languageSource({ file: name, ...(p === undefined ? {} : { line: p.line, column: p.col }) });
  };
  const syntax = document.errors[0];
  if (syntax !== undefined) throw languageError("yaml-syntax", at(syntax.pos[0]));
  const warning = document.warnings[0];
  if (warnings === "reject-warnings" && warning !== undefined)
    throw languageError("yaml-syntax", at(warning.pos[0]));
  const aliasProvenance: AliasProvenance[] = [];
  // Walk every expanded occurrence before the upstream reader can expand a single alias.
  const stack: PendingNode[] = [{ node: document.contents, depth: 1, ancestors: new Set() }];
  let count = 0;
  let expandedBytes = 0;
  const scalarBytes = new Map<unknown, number>();
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) break;
    const { node, depth, ancestors, expansion } = item;
    const source = at(isNode(node) ? node.range?.[0] : undefined);
    const limitSource = expansion ?? source;
    if (++count > limits.nodes) throw languageError("yaml-nodes", limitSource);
    if (depth > limits.depth) throw languageError("yaml-depth", limitSource);
    if (isAlias(node)) {
      const anchor = node.resolve(document);
      if (anchor === undefined) throw languageError("yaml-alias-unresolved", source);
      if (ancestors.has(anchor)) throw languageError("yaml-alias-cycle", source);
      if (aliasProvenance.length >= limits.aliases) throw languageError("yaml-expansion-limit", limitSource);
      aliasProvenance.push({ use: source, anchor: at(anchor.range?.[0]) });
      const next = new Set(ancestors);
      next.add(anchor);
      stack.push({ node: anchor, depth: depth + 1, ancestors: next, expansion: limitSource });
    } else if (isCollection(node)) {
      if (count + stack.length + node.items.length > limits.nodes)
        throw languageError("yaml-nodes", limitSource);
      for (let i = node.items.length - 1; i >= 0; i--)
        stack.push({ ...item, node: node.items[i], depth: depth + 1 });
    } else if (isPair(node)) {
      if (isAlias(node.key)) throw languageError("yaml-alias-key", at(node.key.range?.[0]));
      if (count + stack.length + 2 > limits.nodes) throw languageError("yaml-nodes", limitSource);
      stack.push(
        { ...item, node: node.value, depth: depth + 1 },
        { ...item, node: node.key, depth: depth + 1 },
      );
    } else if (isNode(node)) {
      // Explicit numeric, boolean and null tags require plain scalar style.
      if (
        warnings === "reject-warnings" &&
        isScalar(node) &&
        node.tag !== undefined &&
        node.tag !== "!" &&
        node.tag !== "tag:yaml.org,2002:str" &&
        node.type !== "PLAIN"
      )
        throw languageError("yaml-syntax", source);
      const range = node.range;
      let bytes = scalarBytes.get(node);
      if (bytes === undefined) {
        bytes = range == null ? 0 : new TextEncoder().encode(content.slice(range[0], range[1])).length;
        scalarBytes.set(node, bytes);
      }
      expandedBytes += bytes;
      if (expandedBytes > limits.expandedBytes) throw languageError("yaml-expansion-limit", limitSource);
    }
  }
  return { sourceIndex: indexWorkflowSource(document.contents, counter), aliasProvenance };
};
