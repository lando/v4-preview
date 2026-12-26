import { Predicate, Result } from "effect";

import type { LandofileLayoutEntry } from "../schema/config-translate.ts";
import { LANDOFILE_EDITOR_SCHEMA_URL } from "../schema/editor.ts";
import { LANDOFILE_MERGE_DIRECTIVE } from "../schema/landofile-directive.ts";
import type { RecipeOptionType } from "../schema/recipe-option.ts";
import { decimalNumberText, quoteYamlScalar, yamlMappingKeyText, yamlScalarText } from "../yaml/index.ts";
import { blockTextLines } from "../yaml/scalar.ts";
import { isWellFormedUtf16 } from "../yaml/scalar-codec.ts";
import { type EmitLayout, hasComment, indexLayout, orderByLayout, writeLayoutBlock } from "./emit-layout.ts";
import { LandofileEmitError } from "./errors.ts";
import { isLandofileOverride, isLandofileReset, isMergeDirective } from "./merge-directives.ts";

const INDENT = "  ";
const COMPACT_LIST_WIDTH = 80;

export const LANDOFILE_LEADING_COMMENT_BLOCKS = {
  "editor-schema": [`# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}`],
  "recipe-provenance": [
    "# Recipe knobs. Change a value here to change every `{{ recipe.<option> }}` site below.",
    "# Replace a `{{ recipe.<option> }}` reference with a literal to take that site over.",
  ],
} as const;

export type LandofileLeadingCommentBlock = keyof typeof LANDOFILE_LEADING_COMMENT_BLOCKS;

/**
 * Options for {@link emitLandofileYaml} / {@link emitLandofileYamlEither}.
 */
export interface EmitLandofileOptions {
  /**
   * Emit map keys in ascending lexicographic order instead of insertion order.
   * Defaults to `false`, preserving construction order with no behavior change.
   * Array element order is never reordered. Canonical-write call sites may opt
   * into sorted output for stabler diffs. A tooling task's `flags` and `args`
   * keep their order even then: missing flags are asked for, and args without
   * `order` are read, in declaration order.
   */
  readonly sortKeys?: boolean;
  /** Write short, untagged lists of strings, numbers, and booleans on one line. Defaults to block lists. */
  readonly compactLists?: boolean;
  /** Write untagged multi-line strings as `|` or `|-` blocks when they read back unchanged. */
  readonly blockText?: boolean;
  /** Write a removed key as `!reset null`, the spelling Compose documents, instead of a bare `!reset`. */
  readonly explicitReset?: boolean;
  /**
   * Authored comments, blank lines and key order for the paths of this value. Never changes a parsed value.
   * Entries listed before the document entry (`[]`) carry comments without placing their key.
   */
  readonly layout?: readonly LandofileLayoutEntry[] | undefined;
  /**
   * Prepend exactly one fixed, named comment block, emitted but never parsed as
   * state. Authored comments go through `layout`.
   */
  readonly leadingCommentBlock?: LandofileLeadingCommentBlock;
  /** Only declared choices can annotate recipe.options, never prompts or answers. */
  readonly recipeOptionTypes?: Readonly<Record<string, RecipeOptionType>> | undefined;
}

interface EmitState {
  readonly sortKeys: boolean;
  readonly compactLists: boolean;
  readonly blockText: boolean;
  readonly explicitReset: boolean;
  readonly layout: EmitLayout | undefined;
  readonly recipeOptionTypes: EmitLandofileOptions["recipeOptionTypes"];
  /** Maps whose key order is meaning, which `sortKeys` and `layout` leave as written. */
  readonly ordered: ReadonlySet<object>;
  // Tracks the plain objects currently on the recursion stack so a cyclic
  // structure fails loudly instead of recursing forever.
  readonly seen: WeakSet<object>;
}

// Keys are canonicalized by the shared YAML key policy: a key stays plain only
// when no YAML parser can re-resolve it into a different node, and is
// double-quoted otherwise. Package maps make that mandatory, since a Composer
// name always carries `/` and a scoped npm name leads with a reserved `@`.

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!Predicate.isObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  // Predicate.isObject also accepts instances; only literal records (and null-prototype records) are emittable maps. Dates,
  // RegExps, Maps, class instances, and other exotic objects are rejected.
  return proto === Object.prototype || proto === null;
};

const emitScalar = (value: unknown, path: string, style?: "flow"): string => {
  if (value === null) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new LandofileEmitError({
        message: `Cannot emit non-finite number ${String(value)} at ${path} in a Landofile.`,
      });
    }
    return decimalNumberText(value);
  }
  if (typeof value === "string") {
    if (!isWellFormedUtf16(value))
      throw new LandofileEmitError({ message: `Cannot emit malformed UTF-16 at ${path}.` });
    return style === "flow" && value.startsWith(":") ? quoteYamlScalar(value) : yamlScalarText(value);
  }
  throw new LandofileEmitError({
    message: `Cannot emit value of type ${typeof value} at ${path} in a Landofile.`,
  });
};

type Path = LandofileLayoutEntry["path"];

const pathText = (path: Path): string =>
  path.reduce<string>(
    (text, key) => (typeof key === "number" ? `${text}[${key}]` : text === "" ? key : `${text}.${key}`),
    "",
  );

const compactListLine = (items: readonly unknown[], prefix: string, path: string): string | undefined => {
  let line = `${prefix} [`;
  for (const [index, item] of items.entries()) {
    // Config set can create a field beneath a null block item, but not beneath a null flow item.
    if (typeof item !== "number" && typeof item !== "boolean" && typeof item !== "string") return undefined;
    if (typeof item === "string" && /\p{White_Space}/u.test(item)) return undefined;
    line += `${index === 0 ? "" : ", "}${emitScalar(item, `${path}[${index}]`, "flow")}`;
    if (line.length >= COMPACT_LIST_WIDTH) return undefined;
  }
  return `${line}]`;
};

const withOptionChoices = (line: string, type: RecipeOptionType, path: string): string => {
  const option = type.kind === "optional" ? type.inner : type;
  if (option.kind !== "enum" && option.kind !== "boolean") return line;
  const values = option.kind === "boolean" ? [true, false] : option.values;
  if (values.length > 6) return line;
  const choices = values.map((choice) => emitScalar(choice, path));
  const last = choices.pop();
  const annotated = `${line} # ${choices.length ? `${choices.join(", ")} or ` : ""}${last}`;
  return annotated.length <= 120 ? annotated : line;
};

// One traversal helper so every key-write path validates keys and honors
// `sortKeys` identically. Symbol-keyed records are rejected because their
// hidden members would be silently dropped, breaking the round-trip law.
const entriesOf = (
  object: Record<string, unknown>,
  location: Path,
  state: EmitState,
): Array<[string, unknown]> => {
  const path = pathText(location);
  for (const symbolKey of Object.getOwnPropertySymbols(object)) {
    throw new LandofileEmitError({
      message: `Cannot emit symbol key ${String(symbolKey)} at ${path === "" ? "<root>" : path} in a Landofile.`,
    });
  }
  const entries = Object.entries(object);
  for (const [key] of entries) {
    if (!isWellFormedUtf16(key))
      throw new LandofileEmitError({ message: `Cannot emit malformed UTF-16 key at ${path}.` });
    if (/\s/u.test(key)) {
      throw new LandofileEmitError({
        message: `Cannot emit map key ${quoteYamlScalar(key)} at ${path === "" ? "<root>" : path} in a Landofile; keys must not contain whitespace.`,
      });
    }
  }
  if (state.ordered.has(object)) return entries;
  const last = path === "" && object.recipe !== undefined ? "variants" : undefined;
  if (state.layout) {
    const { at } = state.layout;
    const ordered = orderByLayout(entries, (key) => at([...location, key])?.order, isNested);
    return [...ordered.filter(([key]) => key !== last), ...ordered.filter(([key]) => key === last)];
  }
  if (state.sortKeys)
    entries.sort(([a], [b]) => (a === last ? 1 : b === last ? -1 : a < b ? -1 : a > b ? 1 : 0));
  return entries;
};

const unwrapOverride = (value: unknown): unknown => (isLandofileOverride(value) ? value.value : value);

const isNested = (value: unknown): boolean => {
  const inner = unwrapOverride(value);
  if (typeof inner === "string") return inner.includes("\n");
  return Array.isArray(inner) ? inner.length > 0 : isPlainObject(inner) && Object.keys(inner).length > 0;
};

const orderedMaps = (root: Record<string, unknown>): ReadonlySet<object> => {
  const ordered = new Set<object>();
  if (Array.isArray(root.variants)) {
    for (const variant of root.variants) {
      if (!isPlainObject(variant)) continue;
      ordered.add(variant);
      if (isPlainObject(variant.config)) addOrderedMaps(variant.config, ordered);
    }
  }
  addOrderedMaps(root, ordered);
  return ordered;
};

const addOrderedMaps = (root: Record<string, unknown>, ordered: Set<object>): void => {
  // Map-form dependencies become an ordered list on load, including after a list/map merge.
  const services = unwrapOverride(root.services);
  if (isPlainObject(services)) {
    for (const service of Object.values(services).map(unwrapOverride)) {
      if (!isPlainObject(service)) continue;
      const dependencies = unwrapOverride(service.depends_on);
      if (isPlainObject(dependencies)) ordered.add(dependencies);
    }
  }
  const tooling = unwrapOverride(root.tooling);
  if (!isPlainObject(tooling)) return;
  for (const task of Object.values(tooling).map(unwrapOverride)) {
    if (!isPlainObject(task)) continue;
    for (const inputs of [task.flags, task.args].map(unwrapOverride))
      if (isPlainObject(inputs)) ordered.add(inputs);
  }
};

const enterObject = (value: Record<string, unknown>, location: Path, state: EmitState): void => {
  if (state.seen.has(value)) {
    const path = pathText(location);
    throw new LandofileEmitError({
      message: `Cannot emit a cyclic structure at ${path === "" ? "<root>" : path} in a Landofile.`,
    });
  }
  state.seen.add(value);
};

const assertEmptyMapIsEmittable = (value: Record<string, unknown>, path: Path, state: EmitState): void => {
  entriesOf(value, path, state);
};

const emitMapEntries = (
  object: Record<string, unknown>,
  indent: number,
  lines: Array<string>,
  path: Path,
  state: EmitState,
): void => {
  enterObject(object, path, state);
  const pad = INDENT.repeat(indent);
  for (const [key, value] of entriesOf(object, path, state)) {
    const keyPath = [...path, key];
    const notes = state.layout?.at(keyPath);
    if (
      path.length === 0 &&
      state.sortKeys &&
      key === "variants" &&
      object.recipe !== undefined &&
      !hasComment(notes)
    )
      lines.push(
        "",
        "# Edit the recipe options above to switch these entries on or off at the next start.",
        "# Matching entries override the settings above them.",
      );
    else if (path.length === 0 && state.layout?.isRootSpaced && notes?.order === undefined && isNested(value))
      writeLayoutBlock(lines, [""], pad);
    writeLayoutBlock(lines, notes?.above, pad);
    const keyText = yamlMappingKeyText(key, pad);
    const option =
      indent === 2 && pathText(path) === "recipe.options" ? state.recipeOptionTypes?.[key] : undefined;
    emitMember(value, {
      prefix: `${pad}${keyText}:`,
      indent: indent + 1,
      path: keyPath,
      lines,
      state,
      option,
    });
  }
  state.seen.delete(object);
};

const emitListItemMap = (
  item: Record<string, unknown>,
  itemIndent: number,
  lines: Array<string>,
  path: Path,
  state: EmitState,
): void => {
  enterObject(item, path, state);
  const pad = INDENT.repeat(itemIndent);
  const entries = entriesOf(item, path, state);
  const [firstEntry, ...remainingEntries] = entries;
  const notes = state.layout?.at(path);
  if (firstEntry === undefined) {
    lines.push(`${pad}- {}${notes?.inline ?? ""}`);
    writeLayoutBlock(lines, notes?.below, pad);
    state.seen.delete(item);
    return;
  }
  const [firstKey, firstValue] = firstEntry;
  const firstPath = [...path, firstKey];
  const firstKeyText = yamlMappingKeyText(firstKey, `${pad}${INDENT}`);

  writeLayoutBlock(lines, state.layout?.at(firstPath)?.above, pad);
  emitMember(firstValue, {
    prefix: `${pad}- ${firstKeyText}:`,
    indent: itemIndent + 2,
    path: firstPath,
    lines,
    state,
    itemInline: notes?.inline,
  });

  for (const [key, value] of remainingEntries) {
    emitMapEntries({ [key]: value }, itemIndent + 1, lines, path, state);
  }
  writeLayoutBlock(lines, notes?.below, `${pad}${INDENT}`);
  state.seen.delete(item);
};

const emitMember = (
  value: unknown,
  context: {
    readonly prefix: string;
    readonly indent: number;
    readonly path: Path;
    readonly lines: string[];
    readonly state: EmitState;
    readonly option?: RecipeOptionType | undefined;
    readonly tagged?: true;
    /** A comment on the list item whose first key this is. */
    readonly itemInline?: string | undefined;
  },
): void => {
  const { prefix, indent, path: location, lines, state } = context;
  const path = pathText(location);
  const notes = state.layout?.at(location);
  const inline = `${notes?.inline ?? ""}${context.itemInline ?? ""}`;
  if (isMergeDirective(value)) {
    const keys = Reflect.ownKeys(value);
    const expected = isLandofileReset(value)
      ? [LANDOFILE_MERGE_DIRECTIVE]
      : [LANDOFILE_MERGE_DIRECTIVE, "value"];
    if (keys.length !== expected.length || keys.some((key) => !expected.includes(key)))
      throw new LandofileEmitError({ message: `Malformed merge directive at ${path}.` });
    enterObject(value, location, state);
    if (isLandofileOverride(value)) {
      if (isMergeDirective(value.value))
        throw new LandofileEmitError({ message: `Nested merge directive at ${path}.` });
      emitMember(value.value, { ...context, prefix: `${prefix} !override`, tagged: true });
      state.seen.delete(value);
      return;
    }
    lines.push(`${prefix} !reset${state.explicitReset ? " null" : ""}${inline}`);
    state.seen.delete(value);
  } else if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${prefix} []${inline}`);
    } else {
      const isCommented =
        notes?.below.some((line) => line !== "") ||
        value.some((_, index) => hasComment(state.layout?.at([...location, index])));
      const compact =
        state.compactLists && !context.tagged && !isCommented
          ? compactListLine(value, prefix, path)
          : undefined;
      lines.push(`${compact ?? prefix}${inline}`);
      if (compact === undefined) emitArrayItems(value, indent, lines, location, state);
    }
  } else if (isPlainObject(value)) {
    if (Object.keys(value).length === 0) {
      assertEmptyMapIsEmittable(value, location, state);
      lines.push(`${prefix} {}${inline}`);
    } else {
      lines.push(`${prefix}${inline}`);
      emitMapEntries(value, indent, lines, location, state);
    }
  } else {
    const [header, ...body] = (state.blockText && !context.tagged && blockTextLines(value)) || [];
    const line = `${prefix} ${header ?? emitScalar(value, path)}${inline}`;
    lines.push(context.option && !hasComment(notes) ? withOptionChoices(line, context.option, path) : line);
    for (const text of body) lines.push(text === "" ? "" : INDENT.repeat(indent) + text);
  }
  const isContainer = typeof unwrapOverride(value) === "object" && isNested(value);
  writeLayoutBlock(lines, notes?.below, INDENT.repeat(isContainer ? indent : indent - 1));
};

const emitArrayItems = (
  array: ReadonlyArray<unknown>,
  itemIndent: number,
  lines: Array<string>,
  path: Path,
  state: EmitState,
): void => {
  const pad = INDENT.repeat(itemIndent);
  for (const [index, item] of array.entries()) {
    const itemPath = [...path, index];
    if (Array.isArray(item)) {
      throw new LandofileEmitError({
        message: `Cannot emit a nested array as a Landofile list item at ${pathText(itemPath)}.`,
      });
    }
    writeLayoutBlock(lines, state.layout?.at(itemPath)?.above, pad);
    if (isPlainObject(item)) {
      emitListItemMap(item, itemIndent, lines, itemPath, state);
      continue;
    }
    emitMember(item, { prefix: `${pad}-`, indent: itemIndent + 1, path: itemPath, lines, state });
  }
};

/**
 * Serialize a canonical Landofile object (or a `Partial<LandofileShape>`
 * fragment) to the YAML subset that `parseLandofile` round-trips.
 *
 * The input is native YAML authoring data: ordinary encoded field values with
 * branded merge directives. Decode transport wire envelopes to that native
 * representation before emission. This is not a decoded runtime tree whose
 * leaves may contain `DateTime` values. Strings are quoted according to
 * the shared `@lando/sdk/yaml` scalar policy so the emitted text re-parses to
 * the exact same value.
 *
 * Throws {@link LandofileEmitError} on a non-emittable input: a map key containing
 * whitespace, a non-finite number, an unsupported value type
 * (`undefined`, `bigint`, symbol, function, `Date`, `RegExp`, `Map`, a class
 * instance, or any other non-plain object), a symbol key, a cyclic structure, or
 * a nested array list item.
 *
 * @param value - the native authoring Landofile object to serialize.
 * @param options - optional emit controls; see {@link EmitLandofileOptions}.
 */
export const emitLandofileYaml = (value: Record<string, unknown>, options?: EmitLandofileOptions): string => {
  const lines: Array<string> = [];
  if (!isPlainObject(value)) {
    throw new LandofileEmitError({
      message: `Cannot emit a Landofile from a ${typeof value === "object" ? "non-plain object" : typeof value} root.`,
    });
  }
  const sortKeys = options?.sortKeys ?? false;
  const state: EmitState = {
    sortKeys,
    compactLists: options?.compactLists ?? false,
    blockText: options?.blockText ?? false,
    explicitReset: options?.explicitReset ?? false,
    layout: options?.layout && indexLayout(options.layout),
    recipeOptionTypes: options?.recipeOptionTypes,
    ordered: sortKeys || options?.layout ? orderedMaps(value) : new Set(),
    seen: new WeakSet(),
  };
  const document = state.layout?.at([]);
  writeLayoutBlock(lines, document?.above, "");
  if (document?.inline) lines.push(document.inline.trimStart());
  // The blank line keeps a document comment from reading as one about the first key.
  if (document?.above.length || document?.inline) writeLayoutBlock(lines, [""], "");
  emitMapEntries(value, 0, lines, [], state);
  writeLayoutBlock(lines, document?.below, "");
  if (state.layout) while (lines.at(-1) === "") lines.pop();
  lines.push("");
  // Lando's own header is not layout, so a blank line above the first setting does not follow it.
  const header = options?.leadingCommentBlock
    ? LANDOFILE_LEADING_COMMENT_BLOCKS[options.leadingCommentBlock]
    : [];
  return [...header, ...lines].join("\n");
};

/**
 * The same emit as {@link emitLandofileYaml}, returned as a `Result` for
 * callers that prefer typed handling over a throw. A non-emittable input yields
 * `Result.fail(LandofileEmitError)`. The exported function name is retained.
 *
 * @param value - the native authoring Landofile object to serialize.
 * @param options - optional emit controls; see {@link EmitLandofileOptions}.
 */
export const emitLandofileYamlEither = (
  value: Record<string, unknown>,
  options?: EmitLandofileOptions,
): Result.Result<string, LandofileEmitError> => {
  try {
    return Result.succeed(emitLandofileYaml(value, options));
  } catch (cause) {
    if (cause instanceof LandofileEmitError) return Result.fail(cause);
    return Result.fail(
      new LandofileEmitError({
        message: cause instanceof Error ? cause.message : "Failed to emit Landofile YAML.",
        cause,
      }),
    );
  }
};
