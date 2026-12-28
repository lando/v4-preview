import type {
  LegacyNode,
  LegacyScalarNode,
  LegacyScalarStyle,
  LegacySourcePosition,
  LegacySourceSpan,
} from "./contract.ts";
import { legacyParseError } from "./errors.ts";
import type { ResolvedLegacyLimits } from "./limits.ts";
import { resolvePlainScalar } from "./scalars.ts";

export const isYamlWhitespace = (char: string | undefined): boolean =>
  char === " " || char === "\t" || char === "\r" || char === "\n";

export const isYamlBoundary = (char: string | undefined): boolean =>
  char === undefined || isYamlWhitespace(char);

export class LegacyScanner {
  offset: number;
  aliasCount = 0;
  readonly anchors = new Map<string, LegacyNode>();
  readonly definedAnchors = new Set<string>();
  private readonly starts: number[];

  constructor(
    readonly content: string,
    readonly file: string,
    readonly limits: ResolvedLegacyLimits,
  ) {
    // Keep offsets in the original string, with column one after the stream marker.
    this.offset = content.startsWith("\ufeff") ? 1 : 0;
    this.starts = [this.offset];
    for (let index = this.offset; index < content.length; index += 1) {
      if (content[index] === "\r") {
        if (content[index + 1] === "\n") index += 1;
        this.starts.push(index + 1);
      } else if (content[index] === "\n") this.starts.push(index + 1);
    }
  }

  get char(): string {
    return this.content[this.offset] ?? "";
  }
  get done(): boolean {
    return this.offset >= this.content.length;
  }
  get atBreak(): boolean {
    return this.char === "\n" || this.char === "\r";
  }
  get atDocumentMarker(): boolean {
    const previous = this.content[this.offset - 1];
    return (
      (this.offset === this.starts[0] || previous === "\r" || previous === "\n") &&
      (this.content.startsWith("---", this.offset) || this.content.startsWith("...", this.offset)) &&
      isYamlBoundary(this.content[this.offset + 3])
    );
  }

  position(offset = this.offset): LegacySourcePosition {
    let low = 0;
    let high = this.starts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if ((this.starts[middle] ?? 0) <= offset) low = middle;
      else high = middle;
    }
    return { line: low + 1, column: offset - (this.starts[low] ?? 0) + 1, offset };
  }

  span(start: number, end = this.offset): LegacySourceSpan {
    return { start: this.position(start), end: this.position(end) };
  }

  fail(
    message: string,
    offset = this.offset,
    remediation = "Correct the YAML syntax at this location and retry.",
  ): never {
    throw legacyParseError(this.file, message, this.position(offset), remediation);
  }

  depth(depth: number): void {
    if (depth > this.limits.maxDepth) {
      this.fail(
        `Landofile nesting depth exceeds the maximum depth of ${this.limits.maxDepth}.`,
        this.offset,
        "Reduce block and flow nesting or raise the configured maximum depth.",
      );
    }
  }

  spaces(): void {
    while (this.char === " " || this.char === "\t") this.offset += 1;
  }

  lineEnd(offset = this.offset): number {
    let low = 0;
    let high = this.starts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if ((this.starts[middle] ?? 0) <= offset) low = middle;
      else high = middle;
    }
    const next = this.starts[low + 1];
    if (next === undefined) return this.content.length;
    // `next` is the first character of the following line, after the break.
    let end = next - 1;
    if (end > 0 && this.content[end] === "\n" && this.content[end - 1] === "\r") end -= 1;
    return end;
  }

  nextLine(): void {
    this.offset = this.lineEnd();
    this.consumeBreak();
  }

  consumeBreak(): void {
    if (this.char === "\r") this.offset += 1;
    if (this.char === "\n") this.offset += 1;
  }

  finishLine(): void {
    this.spaces();
    if (!this.done && !this.atBreak && this.char !== "#") this.fail("Unexpected text after YAML value.");
    this.nextLine();
  }

  significant(): number {
    let breaks = 0;
    while (!this.done) {
      while (this.char === " ") this.offset += 1;
      if (this.char === "\t") {
        const tab = this.offset;
        this.spaces();
        if (!this.done && !this.atBreak && this.content[this.offset] !== "#")
          this.fail("Tab indentation is not supported.", tab, "Use spaces for YAML indentation.");
      }
      if (this.char === "#") {
        while (!this.done && !this.atBreak) this.offset += 1;
      }
      if (!this.atBreak) break;
      this.consumeBreak();
      breaks += 1;
    }
    return breaks;
  }

  blockPlainBreak(minIndent: number): number {
    const start = this.offset;
    let breaks = 0;
    do {
      this.consumeBreak();
      breaks += 1;
      const lineStart = this.offset;
      while (this.char === " ") this.offset += 1;
      const indent = this.offset - lineStart;
      this.spaces();
      if (this.atBreak) continue;
      // A comment terminates the scalar instead of acting as an empty line.
      if (indent >= minIndent && !this.done && this.char !== "#" && !this.atDocumentMarker) return breaks;
      break;
    } while (this.atBreak);
    this.offset = start;
    return 0;
  }

  structural(): void {
    if (this.atDocumentMarker) {
      this.fail(
        "Unexpected YAML document marker.",
        this.offset,
        "Keep one YAML document. Use '---' only at its start and '...' only at its end.",
      );
    }
    if (
      (this.content.startsWith("%YAML", this.offset) && isYamlBoundary(this.content[this.offset + 5])) ||
      (this.content.startsWith("%TAG", this.offset) && isYamlBoundary(this.content[this.offset + 4]))
    ) {
      this.fail(
        "YAML directives are not supported.",
        this.offset,
        "Remove the directive and use ordinary YAML nodes.",
      );
    }
    if (this.char === "?" && isYamlBoundary(this.content[this.offset + 1]))
      this.fail(
        "Complex keys are not supported.",
        this.offset,
        "Use a scalar mapping key instead of an explicit complex key.",
      );
  }

  flowSpace(): void {
    while (!this.done) {
      this.spaces();
      if (this.char === "#" || this.atBreak) {
        this.nextLine();
        this.significant();
      } else break;
    }
    this.structural();
  }

  scalar(text: string, style: LegacyScalarStyle, start: number): LegacyScalarNode {
    return { kind: "scalar", text, style, anchor: undefined, tag: undefined, span: this.span(start) };
  }

  mappingColon(): number {
    let index = this.offset;
    const end = this.lineEnd();
    const quote = this.content[index];
    if (quote === "'" || quote === '"') {
      index += 1;
      while (index < end) {
        const char = this.content[index];
        index += 1;
        if (char === "\\" && quote === '"') index += 1;
        else if (char === quote) {
          if (quote === "'" && this.content[index] === "'") index += 1;
          else break;
        }
      }
      while (this.content[index] === " " || this.content[index] === "\t") index += 1;
      return this.content[index] === ":" ? index : -1;
    }
    if (quote === "[" || quote === "{" || quote === "|" || quote === ">") return -1;
    for (; index < end; index += 1) {
      const char = this.content[index];
      if (char === "#" && (index === this.offset || isYamlWhitespace(this.content[index - 1]))) break;
      if (char === ":" && isYamlBoundary(this.content[index + 1])) return index;
    }
    return -1;
  }

  uniqueKey(keys: Map<string, number>, key: LegacyScalarNode): string | undefined {
    if (key.text === "<<" && key.style === "plain" && key.tag === undefined) return undefined;
    const projectedKey =
      key.style === "plain" && key.tag === undefined ? String(resolvePlainScalar(key.text)) : key.text;
    const first = keys.get(projectedKey);
    if (first !== undefined) {
      this.fail(
        `Duplicate YAML mapping key "${key.text}" at lines ${first} and ${key.span.start.line}.`,
        key.span.start.offset,
        "Remove or rename the second explicit mapping key.",
      );
    }
    keys.set(projectedKey, key.span.start.line);
    return projectedKey;
  }
}
