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
  readonly tags: Readonly<Record<string, "wrap" | "discard">>;
}

export const LANDOFILE_YAML_POLICY: YamlReadPolicy = {
  tags: { "!override": "wrap", "!reset": "discard" },
};
export const PLAIN_YAML_POLICY: YamlReadPolicy = { tags: {} };

const DEFAULT_MAX_DEPTH = 64;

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
  readonly anchor?: Anchor & { readonly valueStart: number };
}
export type YamlScalar = NodeBase & { readonly kind: "scalar" } & (
    | { readonly style: "plain"; readonly value: YamlPlainValue; readonly spelling?: string }
    | { readonly style: "single" | "double"; readonly value: YamlPlainValue }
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
export type YamlNode = YamlScalar | YamlMapping | YamlSequence | YamlTagged | YamlAlias;
export interface YamlDocument {
  readonly text: string;
  readonly root: YamlMapping;
  readonly lineStarts: readonly number[];
  readonly anchors: ReadonlyMap<string, YamlNode>;
  readonly limits: Required<YamlReadLimits>;
}
export interface YamlValueHooks {
  readonly tag: (name: string, payload: unknown, node: YamlTagged) => unknown;
  readonly plainScalar?: (spelling: string, path: readonly (string | number)[]) => YamlPlainValue | undefined;
}
export type YamlFlowProblem =
  | {
      readonly code: "flow";
      readonly form: "malformed" | "unclosed" | "pair" | "key" | "value" | "root-mapping";
      readonly opener: "[" | "{";
    }
  /** The span is the whole unquoted value holding `{{ }}`, the text to quote. */
  | { readonly code: "flow"; readonly form: "expression"; readonly span: YamlSpan };
export type YamlProblem =
  | { readonly code: "size"; readonly bytes: number; readonly limit: number }
  | ({ readonly at: YamlPosition } & (
      | { readonly code: "depth"; readonly limit: number }
      | {
          readonly code: "tab" | "line" | "indentation" | "colon-space" | "empty-item" | "nested-sequence";
        }
      | YamlFlowProblem
      | { readonly code: "line-break"; readonly character: "U+000D" | "U+2028" | "U+2029" }
      | { readonly code: "duplicate-key"; readonly first: YamlPosition; readonly key: string }
      | { readonly code: "scalar"; readonly message: string; readonly remediation: string }
      | { readonly code: "quoted"; readonly token: YamlPosition }
      | { readonly code: "block-scalar" }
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
const YAML_REFERENCE_NAME_PATTERN = /[^\s,[\]{}]+/;
const anchorPattern = new RegExp(`^&(${YAML_REFERENCE_NAME_PATTERN.source})(?:\\s+(.*))?$`);
const aliasPattern = new RegExp(`^\\*(${YAML_REFERENCE_NAME_PATTERN.source})$`);
const ANCHOR_PREFIX_PATTERN = new RegExp(`^&${YAML_REFERENCE_NAME_PATTERN.source}\\s+`);
const flowReferencePattern = new RegExp(`[&*](${YAML_REFERENCE_NAME_PATTERN.source})`, "y");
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
interface FlowCursor {
  /** The value's text, without a trailing comment. */
  readonly raw: string;
  readonly start: number;
  readonly maxDepth: number;
  index: number;
}
interface FlowSite {
  readonly opener: "[" | "{";
  readonly closer: "]" | "}";
  readonly start: number;
  readonly depth: number;
}

/** Inside a flow collection a colon ends a plain scalar only before a space, flow punctuation, or the line's end. */
const isFlowColon = (text: string, index: number): boolean =>
  text[index] === ":" && /^[\s,[\]{}]?$/.test(text.charAt(index + 1));

const quotedEnd = (text: string, start: number): number | undefined => {
  const quote = text[start];
  for (let index = start + 1; index < text.length; index++) {
    if (quote === '"' && text[index] === "\\") index++;
    else if (text[index] !== quote) continue;
    else if (quote === "'" && text[index + 1] === "'") index++;
    else return index + 1;
  }
  return undefined;
};

/** Text through the last `{{ }}`, up to where the surrounding value ends. */
const expressionLength = (text: string, inFlow: boolean): number => {
  let index = 0;
  while (index < text.length) {
    if (text.startsWith("{{", index)) {
      const close = text.indexOf("}}", index);
      if (close < 0) break;
      index = close + 2;
    } else if (
      inFlow
        ? /[,[\]{}]/.test(text.charAt(index)) || isFlowColon(text, index)
        : text[index] === "#" && /\s/.test(text.charAt(index - 1))
    )
      break;
    else index++;
  }
  return text.slice(0, index).trimEnd().length;
};

const quotedKey = String.raw`"(?:[^"\\\u0000-\u0008\u000a-\u001F]|\\.)*"|'(?:[^'\u0000-\u0008\u000a-\u001F]|'')*'`;
const keyGrammar = `([A-Za-z0-9_.@/-]+(?::[A-Za-z0-9_.@/-]+)*|${quotedKey}|<<)`;
const entryPattern = new RegExp(`^${keyGrammar}:(?=\\s|#|$)`);
const compactPattern = new RegExp(`^${keyGrammar}:`);
const blockHeader = /^[|>][+-]?$/;
interface Line {
  readonly body: string;
  readonly start: number;
  readonly indent: number;
  readonly number: number;
  readonly tabColumn: number | undefined;
}
const empty = (offset: number): YamlMapping => ({
  kind: "mapping",
  style: "empty",
  entries: [],
  start: offset,
  end: offset,
});
const isItem = (body: string) => /^-(?:[ \t]|$)/.test(body);
const explicitKey = /^\?[ \t]/;
const explicitValue = /^:(?:[ \t]|$)/;
const unsupportedLineBreak = /\r(?!\n)|[\u2028\u2029]/;
function stripYamlLineComment(body: string, valueStart: number): string {
  let quote: "'" | '"' | undefined;
  let flowDepth = 0;
  let tokenStart = true;
  // A colon may touch its value after a quoted key or a collection, as in JSON.
  let afterDelimited = false;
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
    if (tokenStart && (char === "[" || char === "{")) {
      flowDepth++;
      continue;
    }
    if (tokenStart && flowDepth > 0 && char === "&") {
      const anchor = ANCHOR_PREFIX_PATTERN.exec(body.slice(index))?.[0];
      if (anchor) {
        index += anchor.length - 1;
        continue;
      }
    }
    if (
      flowDepth > 0 &&
      (char === "," || (char === ":" && !tokenStart && afterDelimited) || isFlowColon(body, index))
    ) {
      tokenStart = true;
      continue;
    }
    const closes = flowDepth > 0 && (char === "]" || char === "}");
    if (closes) flowDepth--;
    else if (tokenStart && (char === '"' || char === "'")) quote = char;
    afterDelimited = closes || quote !== undefined;
    tokenStart = false;
  }
  return body;
}

function scanLines(text: string, policy: YamlReadPolicy) {
  const rawLines = text.split(/\r?\n/);
  const checkLineBreaks = unsupportedLineBreak.test(text);
  const lineStarts: number[] = [];
  const lines: Line[] = [];
  let lineOffset = 0;
  for (const rawLine of rawLines) {
    const number = lineStarts.length + 1;
    const bom = number === 1 && rawLine.startsWith("\ufeff") ? 1 : 0;
    const start = lineOffset + bom;
    const raw = bom ? rawLine.slice(1) : rawLine;
    lineStarts.push(start);
    lineOffset += rawLine.length + (text[lineOffset + rawLine.length] === "\r" ? 2 : 1);
    const lineBreak = checkLineBreaks ? raw.search(unsupportedLineBreak) : -1;
    if (lineBreak >= 0)
      fail({
        code: "line-break",
        character: raw[lineBreak] === "\r" ? "U+000D" : raw[lineBreak] === "\u2028" ? "U+2028" : "U+2029",
        at: { line: number, column: lineBreak + 1 },
      });
    const body = raw.trimStart();
    if (!body || body.startsWith("#")) continue;
    const contentStart = raw.length - body.length;
    let indent = 0;
    while (raw.charCodeAt(indent) === 32) indent++;
    const tab = indent < contentStart ? raw.indexOf("\t", indent) : -1;
    const line = {
      body: body.trimEnd(),
      number,
      indent,
      start: start + contentStart,
      tabColumn: tab >= 0 && tab < contentStart ? tab + 1 : undefined,
    };
    if (!body.includes("#")) {
      lines.push(line);
      continue;
    }
    const marker = /^-[ \t]+/.exec(body)?.[0] ?? "";
    const rest = body.slice(marker.length);
    const explicit = explicitKey.test(rest) ? 2 : 0;
    const entry = entryPattern.exec(rest) ?? (marker ? null : compactPattern.exec(rest));
    let prefix = marker.length + (entry?.[0].length ?? explicit);
    if (!marker && explicitValue.test(rest)) prefix = 1;
    prefix += /^[ \t]*/.exec(body.slice(prefix))?.[0].length ?? 0;
    prefix += ANCHOR_PREFIX_PATTERN.exec(body.slice(prefix))?.[0].length ?? 0;
    const tag = /^(!\S+)\s+/.exec(body.slice(prefix));
    if (tag?.[1] && Object.hasOwn(policy.tags, tag[1])) prefix += tag[0].length;
    line.body = stripYamlLineComment(body, prefix).trimEnd();
    lines.push(line);
  }
  return { lineStarts, lines, rawLines };
}
interface ScalarSite {
  readonly depth: number;
  readonly flow?: boolean;
  readonly anchored?: boolean;
}
class YamlDocumentReader {
  readonly anchors = new Map<string, YamlNode>();
  readonly reservedAnchorNames = new Set<string>();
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
    const source = scanLines(text, policy);
    this.lineStarts = source.lineStarts;
    this.lines = source.lines;
    this.rawLines = source.rawLines;
  }
  at(offset: number) {
    return position(this, offset);
  }
  peek() {
    const line = this.lines[this.index];
    // Block scalars consume their raw lines before structural indentation is checked.
    if (line?.tabColumn !== undefined)
      fail({ code: "tab", at: { line: line.number, column: line.tabColumn } });
    return line;
  }
  checkDepth(depth: number, start: number, limit = this.maxDepth) {
    if (depth > limit) fail({ code: "depth", at: this.at(start), limit });
  }
  reserve(name: string, start: number): Anchor {
    if (this.reservedAnchorNames.has(name))
      fail({ code: "anchor", form: "duplicate", name, at: this.at(start) });
    this.reservedAnchorNames.add(name);
    return { name, start, end: start + 1 + name.length };
  }
  bind(node: YamlNode, anchor: Anchor | undefined): YamlNode {
    if (!anchor) return node;
    const anchored = { ...node, anchor: { ...anchor, valueStart: node.start }, start: anchor.start };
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
  flowFailure(form: Exclude<YamlFlowProblem["form"], "expression">, opener: "[" | "{", start: number): never {
    return fail({ code: "flow", form, opener, at: this.at(start) });
  }
  /** YAML reads `{{ x }}` as a mapping whose key is a mapping, so an unquoted expression gets its own problem. */
  rejectExpression(token: string, start: number, inFlow: boolean) {
    if (!token.includes("{{")) return;
    const rest = this.text.slice(start, yamlLine(this, start).contentEnd);
    if (!rest.includes("}}")) return;
    const extent = span(start, start + expressionLength(rest, inFlow));
    fail({ code: "flow", form: "expression", span: extent, at: this.at(start) });
  }
  flowCollection(raw: string, start: number, depth: number, maxDepth = this.maxDepth): YamlNode {
    const cursor: FlowCursor = { raw, start, maxDepth, index: 0 };
    this.rejectExpression(raw.slice(0, 2), start, false);
    const node = this.flowNode(cursor, depth);
    if (cursor.index < raw.length) return this.flowFailure("malformed", raw[0] === "{" ? "{" : "[", start);
    return node;
  }
  /** Moves to the next token and returns its first character, or undefined at the end of the line. */
  flowNext(cursor: FlowCursor): string | undefined {
    while (/\s/.test(cursor.raw.charAt(cursor.index))) cursor.index++;
    return cursor.raw[cursor.index];
  }
  flowNode(cursor: FlowCursor, depth: number): YamlMapping | YamlSequence {
    const start = cursor.start + cursor.index;
    const mapping = cursor.raw[cursor.index] === "{";
    const site: FlowSite = { opener: mapping ? "{" : "[", closer: mapping ? "}" : "]", start, depth };
    this.checkDepth(depth, start, cursor.maxDepth);
    const entries: YamlEntry[] = [];
    const items: YamlFlowItem[] = [];
    const seen = new Map<string, number>();
    cursor.index++;
    // A trailing comma is valid YAML and does not manufacture an empty scalar.
    for (let next = this.flowNext(cursor); next !== site.closer; next = this.flowNext(cursor)) {
      if (next === undefined) return this.flowFailure("unclosed", site.opener, start);
      if (next === ",") return this.flowFailure("malformed", site.opener, start);
      if (mapping) entries.push(this.flowEntry(cursor, site, seen));
      else items.push({ value: this.flowValue(cursor, site) });
      const separator = this.flowNext(cursor);
      if (separator === ",") cursor.index++;
      else if (separator === ":" && !mapping)
        return this.flowFailure("pair", site.opener, cursor.start + cursor.index);
      else if (separator !== undefined && separator !== site.closer)
        return this.flowFailure("malformed", site.opener, start);
    }
    cursor.index++;
    const extent = span(start, cursor.start + cursor.index);
    return mapping
      ? { kind: "mapping", style: "flow", entries, ...extent }
      : { kind: "sequence", style: "flow", items, ...extent };
  }
  /** Moves past one key, scalar, or alias. Only a mapping value keeps an indicator colon, which `scalar` refuses. */
  flowToken(cursor: FlowCursor, site: FlowSite, isValue: boolean): string {
    const { raw, index: from } = cursor;
    flowReferencePattern.lastIndex = from;
    if (raw[from] === '"' || raw[from] === "'") {
      cursor.index = quotedEnd(raw, from) ?? this.flowFailure("unclosed", site.opener, site.start);
    } else if (raw[from] === "*" && flowReferencePattern.test(raw))
      cursor.index = flowReferencePattern.lastIndex;
    else
      while (
        cursor.index < raw.length &&
        raw[cursor.index] !== "," &&
        raw[cursor.index] !== site.closer &&
        (isValue || !isFlowColon(raw, cursor.index))
      )
        cursor.index++;
    return raw.slice(from, cursor.index).trimEnd();
  }
  flowEntry(cursor: FlowCursor, site: FlowSite, seen: Map<string, number>): YamlEntry {
    const start = cursor.start + cursor.index;
    const rawKey = this.flowToken(cursor, site, false);
    const isQuoted = rawKey.startsWith('"') || rawKey.startsWith("'");
    if (!isQuoted) this.rejectExpression(rawKey, start, true);
    const separator = this.flowNext(cursor);
    if (separator === undefined) return this.flowFailure("unclosed", site.opener, site.start);
    if (separator !== ":")
      return separator === "," || separator === site.closer
        ? this.flowFailure("value", site.opener, start)
        : this.flowFailure("malformed", site.opener, site.start);
    if (entryPattern.exec(`${rawKey}:`)?.[1] !== rawKey) return this.flowFailure("key", site.opener, start);
    const { key, merge } = this.key(rawKey, start, seen);
    cursor.index++;
    const colon = cursor.start + cursor.index;
    this.flowNext(cursor);
    const value = this.flowValue(cursor, site);
    return { key, keySpan: span(start, start + rawKey.length), colon, merge, value };
  }
  flowValue(cursor: FlowCursor, site: FlowSite, anchored = false): YamlNode {
    const { raw, index: from } = cursor;
    const start = cursor.start + from;
    const char = raw[from];
    if (char === undefined) return this.flowFailure("unclosed", site.opener, site.start);
    if (char === "," || char === site.closer) return this.flowFailure("value", site.opener, start);
    if (char === "[" || char === "{") {
      this.rejectExpression(raw.slice(from, from + 2), start, true);
      return this.flowNode(cursor, site.depth + 1);
    }
    flowReferencePattern.lastIndex = from;
    const name = char === "&" ? flowReferencePattern.exec(raw)?.[1] : undefined;
    if (name !== undefined) {
      if (anchored) return fail({ code: "anchor", form: "second", name, at: this.at(start) });
      const anchor = this.reserve(name, start);
      cursor.index = flowReferencePattern.lastIndex;
      this.flowNext(cursor);
      return this.bind(this.flowValue(cursor, site, true), anchor);
    }
    if (site.opener === "[" && /^[?:](?:[\s,\]]|$)/.test(raw.slice(from, from + 2)))
      return this.flowFailure("pair", site.opener, start);
    const token = this.flowToken(cursor, site, site.opener === "{");
    if (char !== '"' && char !== "'") this.rejectExpression(token, start, true);
    return this.scalar(token, start, { depth: site.depth, flow: true });
  }
  scalar(raw: string, start: number, site: ScalarSite): YamlNode {
    if (raw.startsWith("[") || raw.startsWith("{")) return this.flowCollection(raw, start, site.depth + 1);
    const extent = span(start, start + raw.length);
    const alias = aliasPattern.exec(raw)?.[1];
    if (alias) return { kind: "alias", name: alias, aliasSpan: extent, ...extent };
    const match = anchorPattern.exec(raw);
    if (match?.[1]) {
      if (site.anchored) return fail({ code: "anchor", form: "second", name: match[1], at: this.at(start) });
      const anchor = this.reserve(match[1], start);
      const rest = match[2] ?? "";
      return this.bind(this.scalar(rest, extent.end - rest.length, { ...site, anchored: true }), anchor);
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
    if (/^[|>](?:[+-]?[1-9]|[1-9][+-])$/.test(raw)) return fail({ code: "block-scalar", at: this.at(start) });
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
      spelling: raw,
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
      if (!row.trim() && !row.includes("\t")) {
        data.push("");
        continue;
      }
      const spaces = /^ */.exec(row)?.[0].length ?? 0;
      const requiredIndent = contentIndent ?? line.indent + 1;
      if (row[spaces] === "\t" && spaces < requiredIndent) {
        if (row.trimStart().startsWith("#")) break;
        if (!row.trim()) {
          let next = nextLineIndex + 1;
          while (next < this.rawLines.length && !this.rawLines[next]?.trim()) next++;
          const following = this.rawLines[next];
          if (following === undefined || !following.startsWith(" ".repeat(requiredIndent))) break;
        }
        return fail({ code: "tab", at: { line: nextLineIndex + 1, column: spaces + 1 } });
      }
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
  child(line: Line, depth: number): YamlNode {
    if (line.body.startsWith("[") || line.body.startsWith("{")) {
      this.index++;
      return this.scalar(line.body, line.start, { depth });
    }
    return isItem(line.body) ? this.sequence(line, depth + 1) : this.mapping(line.indent, depth + 1);
  }
  key(rawKey: string, start: number, seen: Map<string, number>): Pick<YamlEntry, "key" | "merge"> {
    const quoted = rawKey.startsWith('"') || rawKey.startsWith("'");
    const key = this.decode(start, () =>
      quoted ? decodeYamlQuotedScalar(rawKey) : resolveYamlPlainKey(rawKey),
    );
    const merge = rawKey === "<<";
    if (!merge) {
      const first = seen.get(key);
      if (first !== undefined)
        return fail({ code: "duplicate-key", key, first: this.at(first), at: this.at(start) });
      seen.set(key, start);
    }
    return { key, merge };
  }
  member(keyLine: Line, depth: number, seen: Map<string, number>): YamlEntry {
    let line = keyLine;
    let rawKey: string | undefined;
    let colon: number;
    let explicit: YamlSpan | undefined;
    if (explicitKey.test(keyLine.body)) {
      const key = keyLine.body.slice(2);
      const next = this.peek();
      if (
        key.length <= YAML_IMPLICIT_KEY_LIMIT ||
        entryPattern.exec(`${key}:`)?.[1] !== key ||
        !next ||
        next.number !== keyLine.number + 1 ||
        next.indent !== keyLine.indent ||
        !explicitValue.test(next.body)
      )
        return fail({ code: "line", at: this.at(keyLine.start) });
      explicit = span(keyLine.start, keyLine.start + 2);
      line = next;
      this.index++;
      rawKey = key;
      colon = line.start + 1;
    } else {
      rawKey = (entryPattern.exec(line.body) ?? compactPattern.exec(line.body))?.[1];
      if (rawKey === undefined) return fail({ code: "line", at: this.at(line.start) });
      colon = line.start + rawKey.length + 1;
    }
    const keyStart = explicit?.end ?? keyLine.start;
    const keySpan = span(keyStart, keyStart + rawKey.length);
    const rawValue = line.body.slice(colon - line.start);
    if (rawValue && !/^\s/.test(rawValue)) return fail({ code: "colon-space", at: this.at(colon) });
    const { key, merge } = this.key(rawKey, keyStart, seen);
    let raw = rawValue.trimStart();
    let start = line.start + line.body.length - raw.length;
    const anchorMatch = anchorPattern.exec(raw);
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
    if (blockHeader.test(raw)) payload = this.blockScalar(line, raw, start);
    else if (raw === "") {
      const next = this.peek();
      if (next && next.indent > line.indent) payload = this.child(next, depth);
      else if (mode === "wrap") tagFailure("payload-missing", tagStart);
    } else if (mode === "discard") {
      payload =
        raw.startsWith("[") || raw.startsWith("{")
          ? this.scalar(raw, start, { depth })
          : { kind: "scalar", style: "plain", value: raw, start, end: start + raw.length };
    } else payload = this.scalar(raw, start, { depth, anchored: !!anchor && !mode });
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
      const line = this.peek();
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
      const line = this.peek();
      if (!line || line.indent < first.indent) break;
      if (line.indent > first.indent) return fail({ code: "indentation", at: this.at(line.start) });
      if (!isItem(line.body)) break;
      this.index++;
      const raw = line.body.slice(1).trimStart();
      if (!raw) return fail({ code: "empty-item", at: this.at(line.start) });
      const start = line.start + line.body.length - raw.length;
      const marker = span(line.start, start);
      if (/^-(?:\s|$)/.test(raw)) return fail({ code: "nested-sequence", at: this.at(start) });
      const anchor = anchorPattern.exec(raw);
      let value: YamlNode;
      if (anchor?.[1] && !anchor[2]) {
        const property = this.reserve(anchor[1], start);
        const next = this.peek();
        value = this.bind(
          next && next.indent > line.indent ? this.child(next, depth) : empty(property.end),
          property,
        );
      } else if (blockHeader.test(raw)) value = this.blockScalar(line, raw, start);
      else if (entryPattern.test(raw) || (explicitKey.test(raw) && raw.length > YAML_IMPLICIT_KEY_LIMIT)) {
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
  rootMapping(first: Line | undefined): YamlMapping {
    if (first?.indent !== 0 || !first.body.startsWith("{")) return this.mapping(0, 1);
    this.checkDepth(1, first.start);
    // Bound the structural check used to classify unsupported roots, even with a higher caller limit.
    const diagnosticDepth = Number.isFinite(this.maxDepth)
      ? Math.min(this.maxDepth, DEFAULT_MAX_DEPTH)
      : DEFAULT_MAX_DEPTH;
    try {
      const node = this.flowCollection(first.body, first.start, 1, diagnosticDepth);
      if (node.kind === "mapping") {
        this.index++;
        return node;
      }
    } catch (error) {
      if (!(error instanceof YamlReadError)) throw error;
      // Keep the existing syntax error for malformed roots without exposing their contents.
    }
    return fail({ code: "line", at: this.at(first.start) });
  }
  document(): YamlDocument {
    const first = this.peek();
    if (first?.body.startsWith("!") && Object.keys(this.policy.tags).length)
      return fail({
        code: "tag",
        name: first.body.split(/\s/, 1)[0] ?? "",
        form: "root",
        at: this.at(first.start),
      });
    const root = this.rootMapping(first);
    const extra = this.lines[this.index];
    if (extra) return fail({ code: extra.body === "-" ? "empty-item" : "line", at: this.at(extra.start) });
    if (root.style === "flow" && root.entries.length > 0)
      return this.flowFailure("root-mapping", "{", root.start);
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
  return new YamlDocumentReader(text, policy, limits?.maxDepth ?? DEFAULT_MAX_DEPTH, maxBytes).document();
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
      const indented = /^[ \t]/.test(current) || /^[ \t]/.test(next);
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
  interface ProjectionSite {
    readonly stack: readonly string[];
    readonly origin: number;
    readonly path: readonly (string | number)[];
  }
  const childSite = (site: ProjectionSite, key: string | number): ProjectionSite =>
    hooks?.plainScalar ? { ...site, path: [...site.path, key] } : site;
  const projectMap = (node: YamlMapping, site: ProjectionSite) => {
    const fields = new Map<string, unknown>();
    for (const entry of node.entries) {
      if (!entry.merge) continue;
      // A literal merge list enumerates sources; unlike an aliased list it isn't expanded itself.
      const sources = entry.value.kind === "sequence" ? entry.value.items : [{ value: entry.value }];
      for (const { value: source } of sources) {
        // An aliased merge list supplies mappings at this location, not at indexed child paths.
        const resolved = project(source, site, true);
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
    for (const [key, value] of Object.entries(explicit))
      fields.set(key, project(value, childSite(site, key)));
    return Object.fromEntries(fields);
  };
  const project = (node: YamlNode, site: ProjectionSite, mergeList = false): unknown => {
    spend(site.origin);
    switch (node.kind) {
      case "scalar": {
        const value =
          node.style === "plain" && node.spelling !== undefined
            ? hooks?.plainScalar?.(node.spelling, site.path)
            : undefined;
        return value === undefined ? node.value : value;
      }
      case "mapping":
        return projectMap(node, site);
      case "sequence":
        return node.items.map((item, index) =>
          project(item.value, mergeList ? site : childSite(site, index)),
        );
      case "tagged": {
        const value = node.mode === "wrap" && node.payload ? project(node.payload, site) : undefined;
        return hooks ? hooks.tag(node.name, value, node) : value;
      }
      case "alias": {
        const offset = node.aliasSpan.start;
        const name = node.name;
        if (site.stack.length >= document.limits.maxDepth)
          return fail({
            code: "alias-limit",
            form: "depth",
            limit: document.limits.maxDepth,
            at: at(offset),
          });
        const anchor = document.anchors.get(name);
        if (!anchor || anchor.start > offset)
          return fail({ code: "alias", name, form: "unknown", at: at(offset) });
        if (site.stack.includes(name))
          return fail({ code: "alias", name, form: "recursive", at: at(offset) });
        return project(anchor, { ...site, stack: [...site.stack, name], origin: offset }, mergeList);
      }
    }
  };
  const origin = document.lineStarts[0] ?? 0;
  spend(origin);
  return projectMap(document.root, { stack: [], origin, path: [] });
}
