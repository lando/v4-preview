import { isDeepStrictEqual } from "node:util";
import { decode, encode } from "@lando/managed-file/codecs";
import { addToJson } from "@lando/managed-file/json-additions";
import {
  composeBlock,
  containsBlockFence,
  insertBlock,
  locateBlockSpan,
  normalizeBlockText,
} from "@lando/managed-file/marker";
import {
  type TemplateScopes,
  evaluate,
  invalidManifest,
  lossyNumberOffset,
  manifestAt,
  mergeExpression,
} from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import { TemplateConflictError } from "@lando/sdk/errors";
import type { TemplateMerge, ValidationIssuePath } from "@lando/sdk/schema";
import {
  PLAIN_YAML_POLICY,
  type YamlNode,
  emitYamlDocument,
  numberText,
  readYamlDocument,
  yamlDocumentValue,
  yamlLine,
} from "@lando/sdk/yaml";
import { Effect, Predicate, Schema } from "effect";
import { contentLines } from "./added-lines";
import { type MergeOwner, mergeConflicts } from "./merge-conflicts";
import { renderTemplateValue } from "./render-value";

const unsafeKeys = new Set(["__proto__", "constructor", "prototype"]);

const hasUnsafeKey = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(hasUnsafeKey)
    : Predicate.isObject(value) &&
      Object.entries(value).some(([key, entry]) => unsafeKeys.has(key) || hasUnsafeKey(entry));

/** Evaluate the `{{ }}` expressions in what a merge adds. `path` is the merge's rendered output path. */
export const renderMerge = (
  merge: TemplateMerge,
  path: string,
  scopes: TemplateScopes,
  { location, marker }: { readonly location: string; readonly marker: string },
) => {
  const render = (text: string) =>
    text.includes("{{") ? evaluate(mergeExpression(text), scopes) : Effect.succeed(text);
  return Effect.gen(function* () {
    if (merge.format === "text") {
      const value = yield* render(merge.block);
      const block = typeof value === "number" ? numberText(value) : value;
      if (typeof block !== "string" && typeof block !== "boolean")
        return yield* invalidManifest("A merge block must render to text.");
      if (String(block).trim() === "")
        return yield* invalidManifest("A merge block must not render to empty text.");
      if (containsBlockFence("#", marker, String(block)))
        return yield* invalidManifest("A merge block must not contain its own marker lines.");
      return { ...merge, path, block: String(block) };
    }
    const set = yield* renderTemplateValue(merge.set, render, "Merge");
    if (!Schema.is(Schema.Record(Schema.String, Schema.Json))(set))
      return yield* invalidManifest("Merge values must render to JSON values.");
    if (hasUnsafeKey(set))
      return yield* invalidManifest("Merge keys cannot be __proto__, constructor, or prototype.");
    if (merge.format === "env")
      for (const [name, value] of Object.entries(set)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))
          return yield* invalidManifest(
            `${JSON.stringify(name)} is not a valid environment variable name. Use letters, digits and underscores, and do not start with a digit.`,
          );
        if (value === null || typeof value === "object")
          return yield* invalidManifest(`${name} must render to text, a number, or true or false.`);
      }
    return { ...merge, path, set };
  }).pipe(mapFailures((error) => manifestAt(`${location}, merge ${path}`, error)));
};

type Conflicts = ReturnType<typeof mergeConflicts>;

function additions(
  conflicts: Conflicts,
  current: unknown,
  incoming: unknown,
  at: ValidationIssuePath = [],
): unknown {
  if (Array.isArray(current) && Array.isArray(incoming)) {
    const result = [...current];
    for (const item of incoming) if (!result.some((old) => isDeepStrictEqual(old, item))) result.push(item);
    return result;
  }
  if (Predicate.isObject(current) && Predicate.isObject(incoming)) {
    const result = { ...current };
    for (const [key, value] of Object.entries(incoming)) {
      result[key] = Object.hasOwn(current, key)
        ? additions(conflicts, current[key], value, [...at, key])
        : value;
    }
    return result;
  }
  if (!isDeepStrictEqual(current, incoming)) throw conflicts.value(at, current, incoming);
  return current;
}

// Splice additions at block boundaries and verify the decoded result before publication.
function mergeYaml(conflicts: Conflicts, text: string, set: unknown) {
  const doc = readYamlDocument(text, PLAIN_YAML_POLICY);
  // The original scalar tokens must agree with their projected values before comparison.
  const lineOf = (offset: number) => yamlLine(doc, offset).number;
  const lossy = lossyNumberOffset(doc);
  if (lossy !== undefined) throw conflicts.number(lineOf(lossy));
  const before = yamlDocumentValue(doc);
  const after = additions(conflicts, before, set);
  const edits: Array<{ offset: number; text: string; added: string }> = [];
  const visit = (node: YamlNode, old: unknown, next: unknown, at: ValidationIssuePath) => {
    if (isDeepStrictEqual(old, next)) return;
    let extra: unknown;
    if (node.kind === "mapping" && Predicate.isObject(old) && Predicate.isObject(next)) {
      const own = node.entries.filter(({ merge }) => !merge);
      for (const { key, value } of own) visit(value, old[key], next[key], [...at, key]);
      const written = new Set(own.map(({ key }) => key));
      const source = node.entries.find(({ merge }) => merge);
      for (const key of Object.keys(old))
        if (source !== undefined && !written.has(key) && !isDeepStrictEqual(old[key], next[key]))
          throw conflicts.shared([...at, key], lineOf(source.keySpan.start));
      const entries = Object.entries(next).filter(([key]) => !Object.hasOwn(old, key));
      if (entries.length === 0) return;
      extra = Object.fromEntries(entries);
    } else if (node.kind === "sequence" && Array.isArray(old) && Array.isArray(next)) {
      extra = next.slice(old.length);
    } else throw conflicts.shared(at, lineOf(node.start));
    if (node.style === "flow") {
      const { length } = node.kind === "mapping" ? node.entries : node.items;
      throw conflicts.flowStyle(at, lineOf(node.start), length === 0);
    }
    const indent = " ".repeat(node.start - yamlLine(doc, node.start).start);
    const offset = yamlLine(doc, Math.max(0, node.end - 1)).end;
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = emitYamlDocument(extra)
      .trimEnd()
      .split("\n")
      .map((line) => indent + line)
      .join(newline);
    edits.push({
      offset,
      text: (offset > 0 && text[offset - 1] !== "\n" ? newline : "") + lines + newline,
      added: lines,
    });
  };
  visit(doc.root, before, after, []);
  let result = text;
  const lastFirst = edits.reverse().sort((a, b) => b.offset - a.offset);
  for (const edit of lastFirst) result = result.slice(0, edit.offset) + edit.text + result.slice(edit.offset);
  if (!isDeepStrictEqual(yamlDocumentValue(readYamlDocument(result, PLAIN_YAML_POLICY)), after))
    throw conflicts.unexpected();
  return { content: result, added: lastFirst.reverse().flatMap((edit) => contentLines(edit.added)) };
}

/**
 * The merged file, and the lines added to it. An unchanged file adds none. `owner` says who wrote `text`,
 * so a collision tells the right person what to fix.
 */
export const mergeContent = Effect.fnUntraced(function* (
  merge: TemplateMerge,
  text: string | undefined,
  marker: string,
  owner: MergeOwner,
) {
  const { path, format } = merge;
  const conflicts = mergeConflicts(path, owner);
  const created = (content: string) => ({ content, added: contentLines(content) });
  if (format === "text") {
    const block = composeBlock("#", marker, merge.block);
    const present = locateBlockSpan("#", marker, text ?? "");
    if (present.kind === "absent")
      return { content: insertBlock(text ?? null, block), added: contentLines(block) };
    const existing = text ?? "";
    if (present.kind === "malformed")
      return yield* conflicts.brokenBlock(contentLines(existing.slice(0, present.start)).length + 1);
    if (normalizeBlockText(present.text) !== normalizeBlockText(block)) return yield* conflicts.block();
    return { content: existing, added: [] };
  }
  if (format === "yaml")
    return yield* Effect.try({
      try: () =>
        text === undefined ? created(emitYamlDocument(merge.set)) : mergeYaml(conflicts, text, merge.set),
      catch: (cause) =>
        cause instanceof TemplateConflictError ? cause : (conflicts.yaml(cause) ?? conflicts.unexpected()),
    });
  if (format === "env") {
    const values = Object.entries(merge.set);
    const entries = values.map(([key, value]) => ({
      key,
      value,
      rendered: typeof value === "number" ? numberText(value) : String(value),
    }));
    if (text === undefined)
      return yield* encode(
        "env",
        Object.fromEntries(entries.map(({ key, rendered }) => [key, rendered])),
      ).pipe(Effect.map(created), mapFailures(conflicts.unexpected));
    const unsafe = text
      .split(/\r?\n/u)
      .findIndex((line) => !/^\s*(?:#.*|[A-Za-z_][A-Za-z0-9_]*=.*)?$/u.test(line));
    if (unsafe !== -1) return yield* conflicts.envLine(unsafe + 1);
    const prior = yield* decode("env", text).pipe(mapFailures(conflicts.unexpected));
    if (!Predicate.isObject(prior)) return yield* conflicts.unexpected();
    const extra: Array<[string, string]> = [];
    for (const { key, value, rendered } of entries) {
      if (!Object.hasOwn(prior, key)) extra.push([key, rendered]);
      // Accept the earlier stringifier's spelling without rewriting the existing line.
      else if (prior[key] !== rendered && prior[key] !== String(value))
        // An env file holds only text, so a kind mismatch would mislead.
        return yield* conflicts.value([key], prior[key], rendered);
    }
    if (!extra.length) return { content: text, added: [] };
    const encoded = yield* encode("env", Object.fromEntries(extra)).pipe(mapFailures(conflicts.unexpected));
    return {
      content: text + (text && !text.endsWith("\n") ? "\n" : "") + encoded,
      added: contentLines(encoded),
    };
  }
  if (text === undefined)
    return yield* encode("json", merge.set).pipe(Effect.map(created), mapFailures(conflicts.unexpected));
  const prior = yield* decode("json", text, { losslessJson: true }).pipe(
    mapFailures(({ cause }) => conflicts.json(cause)),
  );
  const next = yield* Effect.try({
    try: () => additions(conflicts, prior, merge.set),
    catch: (cause) => (cause instanceof TemplateConflictError ? cause : conflicts.unexpected()),
  });
  return yield* addToJson(text, next).pipe(mapFailures(conflicts.unexpected));
});
