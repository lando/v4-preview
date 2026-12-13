import { isDeepStrictEqual } from "node:util";
import { decode, encode } from "@lando/managed-file/codecs";
import { composeBlock, containsBlockFence, insertBlock } from "@lando/managed-file/marker";
import { lossyNumberOffset } from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import type { TemplateMerge } from "@lando/sdk/schema";
import {
  PLAIN_YAML_POLICY,
  type YamlNode,
  emitYamlDocument,
  numberText,
  readYamlDocument,
  yamlDocumentValue,
  yamlLine,
} from "@lando/sdk/yaml";
import { Effect, Predicate } from "effect";
import { conflict } from "./files";

function additions(path: string, current: unknown, incoming: unknown): unknown {
  if (Array.isArray(current) && Array.isArray(incoming)) {
    const result = [...current];
    for (const item of incoming) if (!result.some((old) => isDeepStrictEqual(old, item))) result.push(item);
    return result;
  }
  if (Array.isArray(current) || Array.isArray(incoming)) throw conflict(path);
  if (Predicate.isObject(current) && Predicate.isObject(incoming)) {
    const result = { ...current };
    for (const [key, value] of Object.entries(incoming)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) throw conflict(path);
      result[key] = Object.hasOwn(current, key) ? additions(path, current[key], value) : value;
    }
    return result;
  }
  if (!isDeepStrictEqual(current, incoming)) throw conflict(path);
  return current;
}

// Splice additions at block boundaries and verify the decoded result before publication.
function mergeYaml(path: string, text: string, set: unknown) {
  const doc = readYamlDocument(text, PLAIN_YAML_POLICY);
  // The original scalar tokens must agree with their projected values before comparison.
  if (lossyNumberOffset(doc) !== undefined) throw conflict(path);
  const before = yamlDocumentValue(doc);
  const after = additions(path, before, set);
  const edits: Array<{ offset: number; text: string }> = [];
  const visit = (node: YamlNode, old: unknown, next: unknown) => {
    if (isDeepStrictEqual(old, next)) return;
    let extra: unknown;
    if (node.kind === "mapping" && Predicate.isObject(old) && Predicate.isObject(next)) {
      for (const entry of node.entries) visit(entry.value, old[entry.key], next[entry.key]);
      const entries = Object.entries(next).filter(([key]) => !Object.hasOwn(old, key));
      if (entries.length === 0) return;
      extra = Object.fromEntries(entries);
    } else if (node.kind === "sequence" && Array.isArray(old) && Array.isArray(next)) {
      extra = next.slice(old.length);
    } else throw conflict(path);
    if (node.style === "flow") throw conflict(path);
    const indent = " ".repeat(node.start - yamlLine(doc, node.start).start);
    const offset = yamlLine(doc, Math.max(0, node.end - 1)).end;
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = emitYamlDocument(extra)
      .trimEnd()
      .split("\n")
      .map((line) => indent + line)
      .join(newline);
    edits.push({ offset, text: (offset > 0 && text[offset - 1] !== "\n" ? newline : "") + lines + newline });
  };
  visit(doc.root, before, after);
  let result = text;
  for (const edit of edits.reverse().sort((a, b) => b.offset - a.offset))
    result = result.slice(0, edit.offset) + edit.text + result.slice(edit.offset);
  if (!isDeepStrictEqual(yamlDocumentValue(readYamlDocument(result, PLAIN_YAML_POLICY)), after))
    throw conflict(path);
  return result;
}

export const mergeContent = Effect.fnUntraced(function* (
  merge: TemplateMerge,
  text: string | undefined,
  marker: string,
) {
  const { path, format } = merge;
  const fail = () => conflict(path);
  if (format === "text") {
    if (containsBlockFence("#", marker, text ?? "") || containsBlockFence("#", marker, merge.block))
      return yield* Effect.fail(fail());
    return insertBlock(text ?? null, composeBlock("#", marker, merge.block));
  }
  if (format === "yaml")
    return yield* Effect.try({
      try: () => (text === undefined ? emitYamlDocument(merge.set) : mergeYaml(path, text, merge.set)),
      catch: fail,
    });
  if (format === "env") {
    const values = Object.entries(merge.set);
    if (values.some(([, value]) => value === null || typeof value === "object"))
      return yield* Effect.fail(fail());
    const entries = values.map(([key, value]) => ({
      key,
      value,
      rendered: typeof value === "number" ? numberText(value) : String(value),
    }));
    if (text === undefined)
      return yield* encode(
        "env",
        Object.fromEntries(entries.map(({ key, rendered }) => [key, rendered])),
      ).pipe(mapFailures(fail));
    const prior = yield* decode("env", text).pipe(mapFailures(fail));
    if (
      !Predicate.isObject(prior) ||
      text.split(/\r?\n/u).some((line) => !/^\s*(?:#.*|[A-Za-z_][A-Za-z0-9_]*=.*)?$/u.test(line))
    )
      return yield* Effect.fail(fail());
    const extra: Array<[string, string]> = [];
    for (const { key, value, rendered } of entries) {
      if (!Object.hasOwn(prior, key)) extra.push([key, rendered]);
      // Accept the earlier stringifier's spelling without rewriting the existing line.
      else if (prior[key] !== rendered && prior[key] !== String(value)) return yield* Effect.fail(fail());
    }
    if (!extra.length) return text;
    const encoded = yield* encode("env", Object.fromEntries(extra)).pipe(mapFailures(fail));
    return text + (text && !text.endsWith("\n") ? "\n" : "") + encoded;
  }
  if (text === undefined) return yield* encode("json", merge.set).pipe(mapFailures(fail));
  const prior = yield* decode("json", text, { losslessJson: true }).pipe(mapFailures(fail));
  const next = yield* Effect.try({ try: () => additions(path, prior, merge.set), catch: fail });
  return isDeepStrictEqual(prior, next) ? text : yield* encode("json", next).pipe(mapFailures(fail));
});
