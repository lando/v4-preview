import { YamlEmitError } from "./error.ts";
import { blockTextLines, yamlMappingKeyText, yamlScalarText } from "./scalar.ts";
import { decimalNumberText, isWellFormedUtf16 } from "./scalar-codec.ts";

type EmittedValue = { readonly text: string; readonly block: boolean };

export interface EmitYamlDocumentOptions {
  /** Write multi-line strings below the root as `|` or `|-` blocks when they read back unchanged. */
  readonly blockText?: boolean;
}

/** Later lines of a nested value. An empty line inside block text stays empty. */
const indented = (text: string): string => text.replace(/\n(?!\n)/gu, "\n  ");

export const emitYamlDocument = (value: unknown, options?: EmitYamlDocumentOptions): string => {
  const ancestors = new Set<object>();

  const emit = (input: unknown): EmittedValue => {
    switch (typeof input) {
      case "string":
        if (!isWellFormedUtf16(input)) throw new YamlEmitError("YAML cannot emit malformed UTF-16 strings.");
        if (options?.blockText === true && ancestors.size > 0) {
          const lines = blockTextLines(input);
          if (lines !== undefined) return { text: lines.join("\n"), block: false };
        }
        return { text: yamlScalarText(input), block: false };
      case "boolean":
        return { text: String(input), block: false };
      case "number":
        if (!Number.isFinite(input)) throw new YamlEmitError("YAML requires finite numbers.");
        return { text: decimalNumberText(input), block: false };
      case "object": {
        if (input === null) return { text: "null", block: false };
        if (ancestors.has(input)) throw new YamlEmitError("YAML cannot emit cyclic structures.");
        const array = Array.isArray(input);
        const prototype: unknown = Object.getPrototypeOf(input);
        if (!array && prototype !== Object.prototype && prototype !== null) {
          throw new YamlEmitError("YAML requires plain objects or arrays.");
        }
        ancestors.add(input);
        const lines: string[] = [];
        if (Array.isArray(input)) {
          for (const item of input) {
            const child = emit(item);
            lines.push(`- ${indented(child.text)}`);
          }
        } else {
          const entries: ReadonlyArray<readonly [string, unknown]> = Object.entries(input);
          for (const [key, item] of entries) {
            if (!isWellFormedUtf16(key)) throw new YamlEmitError("YAML cannot emit malformed UTF-16 keys.");
            const child = emit(item);
            const prefix = child.block ? "\n  " : " ";
            lines.push(`${yamlMappingKeyText(key, "")}:${prefix}${indented(child.text)}`);
          }
        }
        ancestors.delete(input);
        return lines.length === 0
          ? { text: array ? "[]" : "{}", block: false }
          : { text: lines.join("\n"), block: true };
      }
      default:
        throw new YamlEmitError("YAML requires JSON-compatible values.");
    }
  };

  return `${emit(value).text}\n`;
};
