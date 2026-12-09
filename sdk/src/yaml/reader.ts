// allow: SIZE_OK — keep the cold-path recursive-descent reader in one module.
import { YAML_IMPLICIT_KEY_LIMIT } from "./scalar.ts";
import {
  type YamlPlainValue,
  YamlScalarSyntaxError,
  decodeYamlQuotedScalar,
  plainYamlScalarProblem,
  resolveYamlPlainKey,
  resolveYamlPlainScalar,
} from "./scalar-codec.ts";

export interface YamlReadPolicy {
  readonly plainKey: RegExp;
  readonly quotedKeys: boolean;
  readonly references: boolean;
  readonly tags: Readonly<Record<string, "wrap" | "discard">>;
  readonly blockScalars: boolean;
  readonly flow: "sequences" | "sequences-and-empty-mapping" | "json";
  readonly tabs: "all" | "indentation";
}

export const LANDOFILE_YAML_POLICY: YamlReadPolicy = {
  plainKey: /^[A-Za-z0-9_.@/-]+(?::[A-Za-z0-9_.@/-]+)*$/,
  quotedKeys: true,
  references: true,
  tags: { "!override": "wrap", "!reset": "discard" },
  blockScalars: true,
  flow: "sequences-and-empty-mapping",
  tabs: "all",
};
export const CONFIG_YAML_POLICY: YamlReadPolicy = {
  plainKey: /^[A-Za-z0-9_./-]+$/,
  quotedKeys: true,
  references: false,
  tags: {},
  blockScalars: false,
  flow: "json",
  tabs: "indentation",
};
export const RECIPE_YAML_POLICY: YamlReadPolicy = {
  ...CONFIG_YAML_POLICY,
  plainKey: /^[A-Za-z0-9_-]+$/,
  quotedKeys: false,
  flow: "sequences",
  tabs: "all",
};

export interface YamlReadLimits {
  readonly maxBytes?: number;
  readonly maxDepth?: number;
}
/** Half-open UTF-16 offsets into the original text. */
export interface YamlSpan {
  readonly start: number;
  readonly end: number;
}
export interface YamlPosition {
  readonly line: number;
  readonly column: number;
}
export interface YamlLine extends YamlSpan {
  readonly number: number;
  readonly contentEnd: number;
}
type Anchor = YamlSpan & { readonly name: string };
interface NodeBase extends YamlSpan {
  readonly anchor?: Anchor;
}
export type YamlScalar = NodeBase & { readonly kind: "scalar" } & (
    | { readonly style: "plain" | "single" | "double"; readonly value: YamlPlainValue }
    | {
        readonly style: "literal" | "folded";
        readonly value: string;
        readonly header: YamlSpan;
        readonly content: YamlSpan;
      }
  );
export interface YamlMapping extends NodeBase {
  readonly kind: "mapping";
  readonly style: "block" | "empty" | "flow";
  readonly entries: readonly YamlEntry[];
}
export interface YamlEntry {
  readonly key: string;
  readonly keySpan: YamlSpan;
  readonly colon: number;
  readonly explicit?: YamlSpan;
  readonly merge: boolean;
  readonly value: YamlNode;
}
interface YamlFlowItem {
  readonly marker?: never;
  readonly value: YamlNode;
}
export interface YamlBlockItem {
  readonly marker: YamlSpan;
  readonly value: YamlNode;
}
export type YamlItem = YamlBlockItem | YamlFlowItem;
export type YamlSequence = NodeBase & { readonly kind: "sequence" } & (
    | { readonly style: "block"; readonly items: readonly YamlBlockItem[] }
    | { readonly style: "flow"; readonly items: readonly YamlFlowItem[] }
  );
export interface YamlTagged extends NodeBase {
  readonly kind: "tagged";
  readonly name: string;
  readonly tagSpan: YamlSpan;
  readonly mode: "wrap" | "discard";
  readonly payload: YamlNode | undefined;
}
export interface YamlAlias extends NodeBase {
  readonly kind: "alias";
  readonly name: string;
  readonly aliasSpan: YamlSpan;
}
export interface YamlJson extends NodeBase {
  readonly kind: "json";
  readonly value: unknown;
}
export type YamlNode = YamlScalar | YamlMapping | YamlSequence | YamlTagged | YamlAlias | YamlJson;
export interface YamlDocument {
  readonly text: string;
  readonly root: YamlMapping;
  readonly lineStarts: readonly number[];
  readonly anchors: ReadonlyMap<string, YamlNode>;
  readonly limits: Required<YamlReadLimits>;
}
export interface YamlValueHooks {
  readonly tag: (name: string, payload: unknown, node: YamlTagged) => unknown;
}
export type YamlProblem =
  | { readonly code: "size"; readonly bytes: number; readonly limit: number }
  | ({ readonly at: YamlPosition } & (
      | { readonly code: "depth"; readonly limit: number }
      | {
          readonly code: "tab" | "line" | "indentation" | "colon-space" | "empty-item" | "nested-sequence";
        }
      | { readonly code: "flow"; readonly opener: "[" | "{" }
      | { readonly code: "line-break"; readonly character: "U+000D" | "U+2028" | "U+2029" }
      | { readonly code: "duplicate-key"; readonly first: YamlPosition; readonly key: string }
      | { readonly code: "scalar"; readonly message: string; readonly remediation: string }
      | { readonly code: "quoted"; readonly token: YamlPosition }
      | {
          readonly code: "flow-mapping";
          readonly form: "value" | "pair";
          readonly span: YamlSpan;
          readonly parentKey: string | undefined;
        }
      | { readonly code: "block-scalar"; readonly form: "unsupported" | "indentation-indicator" }
      | {
          readonly code: "tag";
          readonly name: string;
          readonly form: "position" | "root" | "second" | "payload-missing" | "payload-populated";
          readonly member?: YamlPosition;
        }
      | { readonly code: "anchor"; readonly name: string; readonly form: "second" | "duplicate" }
      | { readonly code: "alias"; readonly name: string; readonly form: "unknown" | "recursive" }
      | { readonly code: "alias-limit"; readonly form: "depth" | "nodes"; readonly limit: number }
      | { readonly code: "merge"; readonly form: "not-a-mapping" | "tagged" }
    ));
export class YamlReadError extends Error {
  override readonly name = "YamlReadError";
  constructor(readonly problem: YamlProblem) {
    super(problem.code);
  }
}
const fail = (problem: YamlProblem): never => {
  throw new YamlReadError(problem);
};
export const YAML_REFERENCE_NAME_PATTERN = /[^\s,[\]{}]+/;
const anchorPattern = new RegExp(`^&(${YAML_REFERENCE_NAME_PATTERN.source})(?:\\s+(.*))?$`);
const aliasPattern = new RegExp(`^\\*(${YAML_REFERENCE_NAME_PATTERN.source})$`);
const ANCHOR_PREFIX_PATTERN = new RegExp(`^&${YAML_REFERENCE_NAME_PATTERN.source}\\s+`);
const ALIAS_PREFIX_PATTERN = new RegExp(`^\\*${YAML_REFERENCE_NAME_PATTERN.source}`);
const span = (start: number, end: number): YamlSpan => ({ start, end });
export const yamlChild = (node: YamlNode, segment: string | number): YamlEntry | YamlItem | undefined => {
  if (node.kind === "mapping" && typeof segment === "string")
    return node.entries.find((entry) => !entry.merge && entry.key === segment);
  if (node.kind === "sequence" && typeof segment === "number") return node.items[segment];
  return undefined;
};
type Source = Pick<YamlDocument, "text" | "lineStarts">;
export const yamlLine = ({ text, lineStarts }: Source, offset: number): YamlLine => {
  let lo = 0;
  let hi = lineStarts.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((lineStarts[mid] ?? text.length) <= offset) lo = mid;
    else hi = mid;
  }
  const next = lineStarts[lo + 1];
  const end = next ?? text.length;
  return {
    number: lo + 1,
    start: lineStarts[lo] ?? 0,
    end,
    contentEnd: next === undefined ? end : end - (text[end - 2] === "\r" ? 2 : 1),
  };
};
const position = (source: Source, offset: number): YamlPosition => {
  const line = yamlLine(source, offset);
  return { line: line.number, column: offset - line.start + 1 };
};
interface FlowTokenContext {
  readonly closer: "]" | "}";
  state: "start" | "plain" | "complete";
}

const splitInlineArray = (
  value: string,
): {
  readonly parts: ReadonlyArray<string>;
  readonly malformed: boolean;
  readonly mappingOffset: number | undefined;
} => {
  const parts: string[] = [];
  const parents: FlowTokenContext[] = [];
  let context: FlowTokenContext = { closer: "]", state: "start" };
  let start = 0;
  let malformed = false;
  let mappingOffset: number | undefined;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    if (quote !== undefined) {
      if (quote === '"' && char === "\\") index += 1;
      else if (quote === "'" && char === "'" && value[index + 1] === "'") index += 1;
      else if (char === quote) {
        quote = undefined;
        context.state = "complete";
      }
      continue;
    }
    if (/\s/.test(char)) continue;
    const next = value[index + 1];
    if (
      context.closer === "]" &&
      (char === ":" || (char === "?" && context.state === "start")) &&
      (next === undefined || /[\s,\]}]/.test(next))
    )
      mappingOffset ??= index;
    if (char === ":" && context.closer === "}") {
      context.state = "start";
      continue;
    }
    if (char === ",") {
      if (context.state === "start") malformed = true;
      context.state = "start";
      if (parents.length === 0) {
        parts.push(value.slice(start, index));
        start = index + 1;
      }
      continue;
    }
    if (char === context.closer) {
      const parent = parents.pop();
      if (parent) {
        context = parent;
        context.state = "complete";
      } else {
        malformed = true;
      }
      continue;
    }
    if (context.state === "start") {
      const anchor = char === "&" ? ANCHOR_PREFIX_PATTERN.exec(value.slice(index))?.[0] : undefined;
      if (anchor !== undefined) {
        index += anchor.length - 1;
        continue;
      }
      const alias = char === "*" ? ALIAS_PREFIX_PATTERN.exec(value.slice(index))?.[0] : undefined;
      if (alias !== undefined) {
        index += alias.length - 1;
        context.state = "complete";
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        continue;
      }
      if (char === "[" || char === "{") {
        parents.push(context);
        context = { closer: char === "[" ? "]" : "}", state: "start" };
        continue;
      }
      if (char === "]" || char === "}") malformed = true;
      context.state = "plain";
    } else if (context.state === "complete") {
      malformed = true;
      context.state = "plain";
    }
  }
  if (quote !== undefined || parents.length !== 0) malformed = true;
  const last = value.slice(start);
  // A trailing comma is valid YAML and does not manufacture an empty scalar.
  if (last.trim() !== "" || parts.length === 0) parts.push(last);
  return { parts, malformed, mappingOffset };
};

const quotedKey = String.raw`"(?:[^"\\\u0000-\u001F]|\\.)*"|'(?:[^'\u0000-\u001F]|'')*'`;
const blockHeader = /^[|>][+-]?$/;
interface Line {
  readonly body: string;
  readonly start: number;
  readonly indent: number;
  readonly number: number;
}
const empty = (offset: number): YamlMapping => ({
  kind: "mapping",
  style: "empty",
  entries: [],
  start: offset,
  end: offset,
});
const isItem = (body: string) => /^-(?: |$)/.test(body);

const keyPatterns = (policy: YamlReadPolicy) => {
  const { source: key, flags } = policy.plainKey;
  if (!key.startsWith("^") || !key.endsWith("$") || /[gy]/.test(flags))
    throw new TypeError("plainKey must be anchored and non-stateful");
  const grammar = [
    key.slice(1, -1),
    ...(policy.quotedKeys ? [quotedKey] : []),
    ...(policy.references ? ["<<"] : []),
  ].join("|");
  const entryPattern = new RegExp(`^(${grammar}):(?=\\s|#|$)`, flags);
  const compactPattern = new RegExp(`^(${grammar}):`, flags);
  return { entryPattern, compactPattern };
};
function stripYamlLineComment(body: string, valueStart: number): string {
  let quote: "'" | '"' | undefined;
  let flowDepth = 0;
  let tokenStart = true;
  for (let index = valueStart; index < body.length; index++) {
    const char = body[index];
    if (quote !== undefined) {
      if (quote === '"' && char === "\\") index++;
      else if (quote === "'" && char === "'" && body[index + 1] === "'") index++;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "#" && (index === valueStart || /[ \t]/.test(body.charAt(index - 1))))
      return body.slice(0, index);
    if (char === " " || char === "\t") continue;
    if (tokenStart && (char === '"' || char === "'")) quote = char;
    else if (tokenStart && (char === "[" || char === "{")) {
      flowDepth++;
      continue;
    } else if (flowDepth > 0 && (char === "]" || char === "}")) flowDepth--;
    else if (flowDepth > 0 && (char === "," || char === ":")) {
      tokenStart = true;
      continue;
    }
    tokenStart = false;
  }
  return body;
}

function scanLines(
  text: string,
  policy: YamlReadPolicy,
  { entryPattern, compactPattern }: ReturnType<typeof keyPatterns>,
) {
  const rawLines = text.split(/\r?\n/);
  const lineStarts: number[] = [];
  const lines: Line[] = [];
  let lineOffset = 0;
  for (const [index, rawLine] of rawLines.entries()) {
    const number = index + 1;
    const bom = index === 0 && rawLine.startsWith("\ufeff") ? 1 : 0;
    const start = lineOffset + bom;
    const raw = rawLine.slice(bom);
    lineStarts.push(start);
    lineOffset += rawLine.length + (text[lineOffset + rawLine.length] === "\r" ? 2 : 1);
    const lineBreak = raw.search(/[\r\u2028\u2029]/);
    if (lineBreak >= 0)
      fail({
        code: "line-break",
        character: raw[lineBreak] === "\r" ? "U+000D" : raw[lineBreak] === "\u2028" ? "U+2028" : "U+2029",
        at: { line: number, column: lineBreak + 1 },
      });
    const tab = raw.indexOf("\t");
    if (tab >= 0 && policy.tabs === "all") fail({ code: "tab", at: { line: number, column: tab + 1 } });
    const body = raw.trimStart();
    if (!body || body.startsWith("#")) continue;
    const contentStart = raw.length - body.length;
    if (tab >= 0 && tab < contentStart && /^ *\t/.test(raw))
      fail({ code: "tab", at: { line: number, column: tab + 1 } });
    let indent = 0;
    while (raw.charCodeAt(indent) === 32) indent++;
    const line = { body: body.trimEnd(), number, indent, start: start + contentStart };
    if (!body.includes("#")) {
      lines.push(line);
      continue;
    }
    const marker = /^- \s*/.exec(body)?.[0] ?? "";
    const rest = body.slice(marker.length);
    const explicit = rest.startsWith("? ") ? 2 : 0;
    const entry = entryPattern.exec(rest) ?? (marker ? null : compactPattern.exec(rest));
    let prefix = marker.length + (entry?.[0].length ?? explicit);
    if (!marker && /^:(?: |$)/.test(rest)) prefix = 1;
    prefix += /^[ \t]*/.exec(body.slice(prefix))?.[0].length ?? 0;
    if (policy.references) prefix += ANCHOR_PREFIX_PATTERN.exec(body.slice(prefix))?.[0].length ?? 0;
    const tag = /^(!\S+)\s+/.exec(body.slice(prefix));
    if (tag?.[1] && Object.hasOwn(policy.tags, tag[1])) prefix += tag[0].length;
    line.body = stripYamlLineComment(body, prefix).trimEnd();
    lines.push(line);
  }
  return { lineStarts, lines, rawLines };
}
interface ScalarSite {
  readonly depth: number;
  readonly parentKey?: string | undefined;
  readonly flow?: boolean;
  readonly anchored?: boolean;
}
class YamlDocumentReader {
  readonly anchors = new Map<string, YamlNode>();
  readonly reservedAnchorNames = new Set<string>();
  readonly entryPattern: RegExp;
  readonly compactPattern: RegExp;
  readonly lineStarts: number[];
  readonly lines: Line[];
  readonly rawLines: string[];
  index = 0;
  constructor(
    readonly text: string,
    readonly policy: YamlReadPolicy,
    readonly maxDepth: number,
    readonly maxBytes: number,
  ) {
    const patterns = keyPatterns(policy);
    this.entryPattern = patterns.entryPattern;
    this.compactPattern = patterns.compactPattern;
    const source = scanLines(text, policy, patterns);
    this.lineStarts = source.lineStarts;
    this.lines = source.lines;
    this.rawLines = source.rawLines;
  }
  at(offset: number) {
    return position(this, offset);
  }
  checkDepth(depth: number, start: number) {
    if (depth > this.maxDepth) fail({ code: "depth", at: this.at(start), limit: this.maxDepth });
  }
  reserve(name: string, start: number): Anchor {
    if (this.reservedAnchorNames.has(name))
      fail({ code: "anchor", form: "duplicate", name, at: this.at(start) });
    this.reservedAnchorNames.add(name);
    return { name, start, end: start + 1 + name.length };
  }
  bind(node: YamlNode, anchor: Anchor | undefined): YamlNode {
    if (!anchor) return node;
    const anchored = { ...node, anchor, start: anchor.start };
    this.anchors.set(anchor.name, anchored);
    return anchored;
  }
  decode<T>(start: number, fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (!(error instanceof YamlScalarSyntaxError)) throw error;
      if (error.message === "Malformed quoted YAML value.")
        return fail({ code: "quoted", at: this.at(start + error.offset), token: this.at(start) });
      return fail({
        code: "scalar",
        at: this.at(start + error.offset),
        message: error.message,
        remediation: error.remediation,
      });
    }
  }
  json(raw: string, start: number, depth: number): YamlJson {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return fail({ code: "flow", opener: raw.startsWith("{") ? "{" : "[", at: this.at(start) });
    }
    // On valid JSON only a quoted object key can be followed by a colon.
    const scopes: (Map<string, number> | undefined)[] = [];
    for (const token of raw.matchAll(/("(?:\\.|[^"\\])*")(\s*:)?|[[\]{}]/g)) {
      const [text, quoted, colon] = token;
      const offset = start + token.index;
      if (text === "{" || text === "[") {
        scopes.push(text === "{" ? new Map() : undefined);
        this.checkDepth(depth + scopes.length, offset);
      } else if (text === "}" || text === "]") scopes.pop();
      else if (quoted && colon) {
        const name: string = JSON.parse(quoted);
        const scope = scopes.at(-1);
        const first = scope?.get(name);
        if (first !== undefined)
          fail({ code: "duplicate-key", key: name, at: this.at(offset), first: this.at(first) });
        scope?.set(name, offset);
      }
    }
    return { kind: "json", value, start, end: start + raw.length };
  }
  flowCollection(raw: string, start: number, site: ScalarSite): YamlNode {
    if (this.policy.flow === "json") return this.json(raw, start, site.depth);
    const mapping = raw.startsWith("{");
    if (!raw.endsWith(mapping ? "}" : "]"))
      return fail({ code: "flow", opener: mapping ? "{" : "[", at: this.at(start) });
    const depth = site.depth + 1;
    this.checkDepth(depth, start);
    const extent = span(start, start + raw.length);
    const inner = raw.slice(1, -1);
    if (mapping) {
      if (inner.trim() || this.policy.flow === "sequences")
        return fail({
          code: "flow-mapping",
          form: "value",
          span: extent,
          parentKey: site.parentKey,
          at: this.at(start),
        });
      return { kind: "mapping", style: "flow", entries: [], ...extent };
    }
    const items: YamlFlowItem[] = [];
    if (inner.trim()) {
      const { parts, malformed, mappingOffset } = splitInlineArray(inner);
      if (mappingOffset !== undefined)
        return fail({
          code: "flow-mapping",
          form: "pair",
          span: extent,
          parentKey: undefined,
          at: this.at(start + 1 + mappingOffset),
        });
      if (malformed) return fail({ code: "flow", opener: "[", at: this.at(start) });
      let cursor = start + 1;
      for (const part of parts) {
        const itemStart = cursor + part.length - part.trimStart().length;
        items.push({ value: this.scalar(part.trim(), itemStart, { depth, flow: true }) });
        cursor += part.length + 1;
      }
    }
    return { kind: "sequence", style: "flow", items, ...extent };
  }
  scalar(raw: string, start: number, site: ScalarSite): YamlNode {
    if (raw.startsWith("[") || raw.startsWith("{")) return this.flowCollection(raw, start, site);
    const extent = span(start, start + raw.length);
    if (this.policy.references) {
      const alias = aliasPattern.exec(raw)?.[1];
      if (alias) return { kind: "alias", name: alias, aliasSpan: extent, ...extent };
      const match = anchorPattern.exec(raw);
      if (match?.[1]) {
        if (site.anchored)
          return fail({ code: "anchor", form: "second", name: match[1], at: this.at(start) });
        const anchor = this.reserve(match[1], start);
        const rest = match[2] ?? "";
        return this.bind(this.scalar(rest, extent.end - rest.length, { ...site, anchored: true }), anchor);
      }
    }
    if (raw.startsWith("!") && Object.keys(this.policy.tags).length)
      return fail({ code: "tag", name: raw.split(/\s/, 1)[0] ?? raw, form: "position", at: this.at(start) });
    if (raw.startsWith('"') || raw.startsWith("'")) {
      return {
        kind: "scalar",
        style: raw.startsWith('"') ? "double" : "single",
        value: this.decode(start, () => decodeYamlQuotedScalar(raw)),
        ...extent,
      };
    }
    if (/^[|>]/.test(raw)) {
      if (!this.policy.blockScalars)
        return fail({ code: "block-scalar", form: "unsupported", at: this.at(start) });
      if (/^[|>](?:[+-]?[1-9]|[1-9][+-])$/.test(raw))
        return fail({ code: "block-scalar", form: "indentation-indicator", at: this.at(start) });
    }
    const problem = plainYamlScalarProblem(raw, site.flow ? "flow" : "block");
    if (problem)
      return fail({
        code: "scalar",
        at: this.at(start + problem.offset),
        message: problem.message,
        remediation: problem.remediation,
      });
    return {
      kind: "scalar",
      style: "plain",
      value: this.decode(start, () => resolveYamlPlainScalar(raw)),
      ...extent,
    };
  }
  blockScalar(line: Line, header: string, start: number): YamlScalar {
    let nextLineIndex = line.number;
    let contentIndent: number | undefined;
    const data: string[] = [];
    for (; nextLineIndex < this.rawLines.length; nextLineIndex++) {
      const row = this.rawLines[nextLineIndex] ?? "";
      if (!row.trim()) {
        data.push("");
        continue;
      }
      const spaces = /^ */.exec(row)?.[0].length ?? 0;
      if (spaces <= line.indent) break;
      contentIndent ??= spaces;
      if (spaces < contentIndent)
        return fail({ code: "indentation", at: { line: nextLineIndex + 1, column: spaces + 1 } });
      data.push(row.slice(contentIndent));
    }
    const hasFinalNewline = nextLineIndex < this.rawLines.length || this.rawLines.at(-1) === "";
    if (nextLineIndex === this.rawLines.length && hasFinalNewline) data.pop();
    let trailingBlanks = 0;
    while (data.at(-1) === "") {
      data.pop();
      trailingBlanks++;
    }
    const content = span(
      this.lineStarts[line.number] ?? this.text.length,
      this.lineStarts[nextLineIndex] ?? this.text.length,
    );
    const literal = header.startsWith("|");
    const body = literal ? data.join("\n") : foldBlockLines(data);
    let newlines = data.length > 0 && hasFinalNewline ? 1 : 0;
    if (header.endsWith("+")) newlines += trailingBlanks;
    if (header.endsWith("-")) newlines = 0;
    while ((this.lines[this.index]?.number ?? Number.POSITIVE_INFINITY) <= nextLineIndex) this.index++;
    return {
      kind: "scalar",
      style: literal ? "literal" : "folded",
      value: body + "\n".repeat(newlines),
      header: span(start, start + header.length),
      content,
      start,
      end: content.end,
    };
  }
  child(line: Line, depth: number, parentKey?: string): YamlNode {
    if (line.body.startsWith("[") || line.body.startsWith("{")) {
      this.index++;
      return this.scalar(line.body, line.start, { depth, parentKey });
    }
    return isItem(line.body) ? this.sequence(line, depth + 1) : this.mapping(line.indent, depth + 1);
  }
  member(keyLine: Line, depth: number, seen: Map<string, number>): YamlEntry {
    let line = keyLine;
    let rawKey: string | undefined;
    let colon: number;
    let explicit: YamlSpan | undefined;
    if (keyLine.body.startsWith("? ")) {
      const key = keyLine.body.slice(2);
      const next = this.lines[this.index];
      if (
        key.length <= YAML_IMPLICIT_KEY_LIMIT ||
        this.entryPattern.exec(`${key}:`)?.[1] !== key ||
        !next ||
        next.number !== keyLine.number + 1 ||
        next.indent !== keyLine.indent ||
        !/^:(?: |$)/.test(next.body)
      )
        return fail({ code: "line", at: this.at(keyLine.start) });
      explicit = span(keyLine.start, keyLine.start + 2);
      line = next;
      this.index++;
      rawKey = key;
      colon = line.start + 1;
    } else {
      rawKey = (this.entryPattern.exec(line.body) ?? this.compactPattern.exec(line.body))?.[1];
      if (rawKey === undefined) return fail({ code: "line", at: this.at(line.start) });
      colon = line.start + rawKey.length + 1;
    }
    const keyStart = explicit?.end ?? keyLine.start;
    const keySpan = span(keyStart, keyStart + rawKey.length);
    const rawValue = line.body.slice(colon - line.start);
    if (rawValue && !/^\s/.test(rawValue)) return fail({ code: "colon-space", at: this.at(colon) });
    const quoted = rawKey.startsWith('"') || rawKey.startsWith("'");
    const key = this.decode(keyStart, () =>
      quoted ? decodeYamlQuotedScalar(rawKey) : resolveYamlPlainKey(rawKey),
    );
    const merge = rawKey === "<<" && this.policy.references;
    if (!merge) {
      const first = seen.get(key);
      if (first !== undefined)
        return fail({ code: "duplicate-key", key, first: this.at(first), at: this.at(keyStart) });
      seen.set(key, keyStart);
    }
    let raw = rawValue.trimStart();
    let start = line.start + line.body.length - raw.length;
    const anchorMatch = this.policy.references ? anchorPattern.exec(raw) : null;
    const anchor = anchorMatch?.[1] ? this.reserve(anchorMatch[1], start) : undefined;
    if (anchor) {
      raw = anchorMatch?.[2] ?? "";
      start = line.start + line.body.length - raw.length;
    }
    const name = /^!\S+/.exec(raw)?.[0] ?? "";
    const mode = this.policy.tags[name];
    const tagStart = start;
    if (mode) {
      raw = raw.slice(name.length).trimStart();
      start = line.start + line.body.length - raw.length;
    }
    const tagFailure = (form: "second" | "payload-missing" | "payload-populated", offset: number): never =>
      fail({ code: "tag", name, form, at: this.at(offset), member: this.at(colon) });
    if (mode && raw.startsWith("!")) tagFailure("second", start);
    let payload: YamlNode | undefined;
    if (this.policy.blockScalars && blockHeader.test(raw)) payload = this.blockScalar(line, raw, start);
    else if (raw === "") {
      const next = this.lines[this.index];
      if (next && next.indent > line.indent) payload = this.child(next, depth, key);
      else if (mode === "wrap") tagFailure("payload-missing", tagStart);
    } else if (mode === "discard") {
      if ((raw.startsWith("[") && !/^\[\s*\]$/.test(raw)) || (raw.startsWith("{") && !/^\{\s*\}$/.test(raw)))
        tagFailure("payload-populated", start);
      payload =
        raw.startsWith("[") || raw.startsWith("{")
          ? this.scalar(raw, start, { depth })
          : { kind: "scalar", style: "plain", value: raw, start, end: start + raw.length };
    } else payload = this.scalar(raw, start, { depth, parentKey: key, anchored: !!anchor && !mode });
    if (
      mode === "discard" &&
      ((payload?.kind === "mapping" && payload.entries.length) ||
        (payload?.kind === "sequence" && payload.items.length))
    )
      tagFailure("payload-populated", payload.start);
    const value = this.bind(
      mode
        ? {
            kind: "tagged",
            mode,
            name,
            tagSpan: span(tagStart, tagStart + name.length),
            payload,
            start: tagStart,
            end: payload?.end ?? tagStart + name.length,
          }
        : (payload ?? empty(anchor?.end ?? colon)),
      anchor,
    );
    return { key, keySpan, colon, ...(explicit ? { explicit } : {}), merge, value };
  }
  mapping(indent: number, depth: number, first?: Line): YamlMapping {
    const entries: YamlEntry[] = [];
    const seen = new Map<string, number>();
    const start = first?.start ?? this.lines[this.index]?.start ?? this.lineStarts[0] ?? 0;
    if (first || this.lines[this.index]) this.checkDepth(depth, start);
    if (first) entries.push(this.member(first, depth, seen));
    while (this.index < this.lines.length) {
      const line = this.lines[this.index];
      if (!line || line.indent < indent) break;
      if (line.indent > indent) return fail({ code: "indentation", at: this.at(line.start) });
      if (isItem(line.body)) break;
      this.index++;
      entries.push(this.member(line, depth, seen));
    }
    return { kind: "mapping", style: "block", entries, start, end: entries.at(-1)?.value.end ?? start };
  }
  sequence(first: Line, depth: number): YamlSequence {
    this.checkDepth(depth, first.start);
    const items: YamlBlockItem[] = [];
    while (this.index < this.lines.length) {
      const line = this.lines[this.index];
      if (!line || line.indent < first.indent) break;
      if (line.indent > first.indent) return fail({ code: "indentation", at: this.at(line.start) });
      if (!isItem(line.body)) break;
      this.index++;
      const raw = line.body.slice(1).trimStart();
      if (!raw) return fail({ code: "empty-item", at: this.at(line.start) });
      const start = line.start + line.body.length - raw.length;
      const marker = span(line.start, start);
      if (/^-(?:\s|$)/.test(raw)) return fail({ code: "nested-sequence", at: this.at(start) });
      const anchor = this.policy.references ? anchorPattern.exec(raw) : null;
      let value: YamlNode;
      if (anchor?.[1] && !anchor[2]) {
        const property = this.reserve(anchor[1], start);
        const next = this.lines[this.index];
        value = this.bind(
          next && next.indent > line.indent ? this.child(next, depth) : empty(property.end),
          property,
        );
      } else if (this.policy.blockScalars && blockHeader.test(raw))
        value = this.blockScalar(line, raw, start);
      else if (
        this.entryPattern.test(raw) ||
        (raw.startsWith("? ") && raw.length > YAML_IMPLICIT_KEY_LIMIT)
      ) {
        const indent = line.indent + marker.end - marker.start;
        value = this.mapping(indent, depth + 1, { ...line, start, indent, body: raw });
      } else value = this.scalar(raw, start, { depth });
      items.push({ marker, value });
    }
    return {
      kind: "sequence",
      style: "block",
      items,
      start: first.start,
      end: items.at(-1)?.value.end ?? first.start,
    };
  }
  document(): YamlDocument {
    const first = this.lines[0];
    if (first?.body.startsWith("!") && Object.keys(this.policy.tags).length)
      return fail({
        code: "tag",
        name: first.body.split(/\s/, 1)[0] ?? "",
        form: "root",
        at: this.at(first.start),
      });
    const root = this.mapping(0, 1);
    const extra = this.lines[this.index];
    if (extra) return fail({ code: extra.body === "-" ? "empty-item" : "line", at: this.at(extra.start) });
    return {
      text: this.text,
      root,
      lineStarts: this.lineStarts,
      anchors: this.anchors,
      limits: { maxBytes: this.maxBytes, maxDepth: this.maxDepth },
    };
  }
}
export function readYamlDocument(
  text: string,
  policy: YamlReadPolicy,
  limits?: YamlReadLimits,
): YamlDocument {
  const maxBytes = limits?.maxBytes ?? 1024 * 1024;
  // UTF-8 needs at most three bytes per UTF-16 code unit.
  if (text.length * 3 > maxBytes) {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxBytes) fail({ code: "size", bytes, limit: maxBytes });
  }
  return new YamlDocumentReader(text, policy, limits?.maxDepth ?? 64, maxBytes).document();
}
function foldBlockLines(content: readonly string[]): string {
  let body = "";
  for (let index = 0; index < content.length; index++) {
    const current = content[index] ?? "";
    if (!current) {
      body += "\n";
      continue;
    }
    body += current;
    let blanks = 0;
    while (content[index + 1 + blanks] === "") blanks++;
    const next = content[index + 1 + blanks];
    if (next !== undefined) {
      const indented = current.startsWith(" ") || next.startsWith(" ");
      const breaks = blanks + Number(indented);
      body += breaks ? "\n".repeat(breaks) : " ";
    }
    index += blanks;
  }
  return body;
}

export function yamlDocumentValue(document: YamlDocument, hooks?: YamlValueHooks): Record<string, unknown> {
  const limit = Math.max(50_000, document.text.length);
  let remaining = limit;
  const at = (offset: number) => position(document, offset);
  const spend = (origin: number) => {
    if (--remaining < 0) fail({ code: "alias-limit", form: "nodes", limit, at: at(origin) });
  };
  // This is used only after successful projection, so each alias chain terminates.
  const target = (source: YamlNode): YamlNode => {
    let node = source;
    while (node.kind === "alias") {
      const next = document.anchors.get(node.name);
      if (!next) break;
      node = next;
    }
    return node;
  };
  const projectMap = (node: YamlMapping, stack: readonly string[], origin: number) => {
    const fields = new Map<string, unknown>();
    for (const entry of node.entries) {
      if (!entry.merge) continue;
      // A literal merge list enumerates sources; unlike an aliased list it isn't expanded itself.
      const sources = entry.value.kind === "sequence" ? entry.value.items : [{ value: entry.value }];
      for (const { value: source } of sources) {
        const resolved = project(source, stack, origin);
        const definition = target(source);
        const mergeFields = (candidate: YamlNode, value: unknown) => {
          const sourceKind = target(candidate).kind;
          if (sourceKind === "tagged") return fail({ code: "merge", form: "tagged", at: at(entry.colon) });
          if (sourceKind !== "mapping" || typeof value !== "object" || !value || Array.isArray(value))
            return fail({
              code: "merge",
              form: "not-a-mapping",
              at: at(source.kind === "alias" ? source.aliasSpan.start : entry.colon),
            });
          for (const [key, field] of Object.entries(value)) {
            if (!fields.has(key)) fields.set(key, field);
          }
        };
        if (definition.kind === "sequence" && Array.isArray(resolved)) {
          for (const [index, item] of definition.items.entries()) mergeFields(item.value, resolved[index]);
        } else mergeFields(definition, resolved);
      }
    }
    // Object enumeration puts integer keys first, as in the authored value representation.
    const explicit = Object.fromEntries(
      node.entries.filter((entry) => !entry.merge).map(({ key, value }) => [key, value]),
    );
    for (const [key, value] of Object.entries(explicit)) fields.set(key, project(value, stack, origin));
    return Object.fromEntries(fields);
  };
  const project = (node: YamlNode, stack: readonly string[], origin: number): unknown => {
    spend(origin);
    switch (node.kind) {
      case "scalar":
      case "json":
        return node.value;
      case "mapping":
        return projectMap(node, stack, origin);
      case "sequence":
        return node.items.map((item) => project(item.value, stack, origin));
      case "tagged": {
        const value = node.mode === "wrap" && node.payload ? project(node.payload, stack, origin) : undefined;
        return hooks ? hooks.tag(node.name, value, node) : value;
      }
      case "alias": {
        const offset = node.aliasSpan.start;
        const name = node.name;
        if (stack.length >= document.limits.maxDepth)
          return fail({
            code: "alias-limit",
            form: "depth",
            limit: document.limits.maxDepth,
            at: at(offset),
          });
        const anchor = document.anchors.get(name);
        if (!anchor || anchor.start > offset)
          return fail({ code: "alias", name, form: "unknown", at: at(offset) });
        if (stack.includes(name)) return fail({ code: "alias", name, form: "recursive", at: at(offset) });
        return project(anchor, [...stack, name], offset);
      }
    }
  };
  const origin = document.lineStarts[0] ?? 0;
  spend(origin);
  return projectMap(document.root, [], origin);
}
