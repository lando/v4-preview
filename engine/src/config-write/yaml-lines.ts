import { splitMappingEntry } from "@lando/sdk/landofile";
import { stripYamlLineComment } from "@lando/sdk/yaml";
import { Result } from "effect";
import { type UnsupportedEdit, unsupported } from "./unsupported-edit.ts";

export interface YamlLine {
  readonly start: number;
  readonly end: number;
  readonly contentEnd: number;
  readonly indent: number;
  readonly body: string;
  readonly code: string;
  /**
   * End of the `- ` marker, present only on a compact item's first line. `indent` then
   * measures the column of its first key, where the item's fields align.
   */
  readonly markerEnd?: number;
}

export const commentOffset = (text: string): number => stripYamlLineComment(text).length;

export const scanYamlLines = (source: string): Result.Result<readonly YamlLine[], UnsupportedEdit> => {
  const lines: YamlLine[] = [];
  let scalarIndent: number | undefined;
  for (const match of source.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)) {
    if (match[0] === "") continue;
    const start = match.index;
    const text = match[0].replace(/[\r\n]+$/, "");
    if (text.includes("\t") || /^(?:---|\.\.\.)(?:\s|$)/.test(text)) {
      return unsupported(
        "tabs-or-document-marker",
        "Tabs or document separators cannot be edited safely.",
        [],
      );
    }
    const body = text.trimStart();
    const indent = text.length - body.length;
    if (body !== "" && scalarIndent !== undefined && indent <= scalarIndent) scalarIndent = undefined;
    const scalarContent = scalarIndent !== undefined;
    if (!scalarContent) {
      const itemPrefix = body.match(/^-\s+/)?.[0] ?? "";
      const item = body.slice(itemPrefix.length);
      const mapping = splitMappingEntry(item, { compactValue: itemPrefix === "" });
      const raw = (mapping?.rawValue ?? (itemPrefix === "" ? "" : item)).trimStart();
      const value = raw.slice(0, commentOffset(raw)).trimEnd();
      if (/^(?:&[^\s,[\]{}]+\s+)?(?:!(?:override|reset)\s+)?[|>][+-]?$/.test(value)) {
        scalarIndent = indent + (mapping === undefined ? 0 : itemPrefix.length);
      }
    }
    lines.push({
      start,
      end: start + match[0].length,
      contentEnd: start + text.length,
      indent,
      body,
      code: !scalarContent && body.startsWith("#") ? "" : body,
    });
  }
  return Result.succeed(lines);
};
