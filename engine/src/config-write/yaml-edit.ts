import { emitLandofileYamlEither, isPlainRecord } from "@lando/sdk/landofile";
import { type ValidationIssuePath, formatValidationIssuePath, validationIssue } from "@lando/sdk/schema";
import { decimalNumberText, isYamlPlainSafe, yamlMappingKeyText } from "@lando/sdk/yaml";
import { Effect, Predicate, Result } from "effect";
import {
  type Document,
  type Node,
  Pair,
  Scalar,
  YAMLMap,
  YAMLSeq,
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
} from "yaml";
import { type DocumentSyntax, resolveDocumentEffect } from "./document.ts";
import { writeValidationErrorFromIssues } from "./write-core.ts";

export type UnsupportedEditReason =
  | "uncertain-syntax"
  | "tag-or-merge-key"
  | "merged-key"
  | "anchor-or-alias"
  | "scalar-parent"
  | "block-scalar-parent"
  | "sparse-index"
  | "anchor-in-subtree"
  | "unrepresentable-value"
  | "round-trip-mismatch";

const LANDOFILE_CUSTOM_TAGS = [
  { tag: "!reset", resolve: () => null, stringify: () => "" },
  { tag: "!override", collection: "map" as const, resolve: (value: unknown) => value },
  { tag: "!override", collection: "seq" as const, resolve: (value: unknown) => value },
  { tag: "!override", resolve: (value: unknown) => value },
  {
    tag: "tag:yaml.org,2002:float",
    identify: (value: unknown) => typeof value === "number" && !Number.isInteger(value),
    resolve: (str: string) => Number(str),
    stringify: (item: Scalar) => decimalNumberText(Number(item.value)),
  },
];

export const authoredTreesEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => authoredTreesEqual(value, right[index]))
    );
  }
  if (!Predicate.isObject(left) || !Predicate.isObject(right)) return false;
  const keys = Reflect.ownKeys(left);
  const otherKeys = Reflect.ownKeys(right);
  return (
    keys.length === otherKeys.length &&
    keys.every(
      (key) => otherKeys.includes(key) && authoredTreesEqual(Reflect.get(left, key), Reflect.get(right, key)),
    )
  );
};

export const changedLocations = (
  before: unknown,
  after: unknown,
  edited: { readonly before: unknown; readonly after: unknown },
  path: ValidationIssuePath = [],
): ValidationIssuePath[] => {
  if (authoredTreesEqual(before, after)) return [];
  if (path.length && authoredTreesEqual(before, edited.before) && authoredTreesEqual(after, edited.after))
    return [path];
  if (Array.isArray(before) && Array.isArray(after))
    return Array.from({ length: Math.max(before.length, after.length) }, (_, i) =>
      changedLocations(before[i], after[i], edited, [...path, i]),
    ).flat();
  if (
    isPlainRecord(before) &&
    isPlainRecord(after) &&
    !Object.getOwnPropertySymbols(before).length &&
    !Object.getOwnPropertySymbols(after).length
  ) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) =>
      changedLocations(
        Object.hasOwn(before, key) ? before[key] : undefined,
        Object.hasOwn(after, key) ? after[key] : undefined,
        edited,
        [...path, key],
      ),
    );
  }
  return [path];
};

const shellQuoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

const isProtectedTag = (node: unknown): boolean =>
  isNode(node) && (node.tag === "!reset" || node.tag === "!override");

const hasAnchorInSubtree = (node: unknown): boolean => {
  if (!isNode(node)) return false;
  if (typeof node.anchor === "string" && node.anchor !== "") return true;
  if (isMap(node)) {
    return node.items.some((pair) => hasAnchorInSubtree(pair.key) || hasAnchorInSubtree(pair.value));
  }
  if (isSeq(node)) {
    return node.items.some((item) => hasAnchorInSubtree(item));
  }
  return false;
};

const findAnchorPath = (
  node: unknown,
  anchorName: string,
  path: ValidationIssuePath = [],
): ValidationIssuePath | undefined => {
  if (!isNode(node)) return undefined;
  if (node.anchor === anchorName) return path;
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isScalar(pair.key)) continue;
      const key = String(pair.key.value);
      const found = findAnchorPath(pair.value, anchorName, [...path, key]);
      if (found !== undefined) return found;
    }
  }
  if (isSeq(node)) {
    for (const [index, item] of node.items.entries()) {
      const found = findAnchorPath(item, anchorName, [...path, index]);
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

const findMapPair = (map: YAMLMap, key: string): Pair | undefined =>
  map.items.find((pair) => isPair(pair) && isScalar(pair.key) && String(pair.key.value) === key);

const mergeSourceLabel = (map: YAMLMap, parentPath: ValidationIssuePath): string | undefined => {
  const pair = map.items.find((item) => isPair(item) && isScalar(item.key) && item.key.value === "<<");
  if (pair === undefined) return undefined;
  const { value } = pair;
  if (isAlias(value)) return `*${value.source}`;
  if (isSeq(value)) {
    const aliases = value.items.filter(isAlias).map((item) => `*${item.source}`);
    if (aliases.length > 0) return aliases.join(", ");
  }
  if (isNode(value) && typeof value.anchor === "string" && value.anchor !== "") return `&${value.anchor}`;
  return formatValidationIssuePath([...parentPath, "<<"]);
};

const toYamlKeyNode = (key: string): Scalar => {
  const node = new Scalar(key);
  if (yamlMappingKeyText(key, "") !== key) node.type = Scalar.QUOTE_DOUBLE;
  return node;
};

const scalarValueForYaml = (
  value: string | number | boolean | null,
): string | number | bigint | boolean | null => {
  if (typeof value === "number" && Number.isInteger(value) && Math.abs(value) >= 1e21) {
    return BigInt(decimalNumberText(value));
  }
  return value;
};

const toYamlNode = (doc: Document, value: unknown): Node => {
  if (typeof value === "string") {
    const scalar = new Scalar(value);
    if (!isYamlPlainSafe(value)) scalar.type = Scalar.QUOTE_DOUBLE;
    return scalar;
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return new Scalar(scalarValueForYaml(value));
  }
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    seq.flow = false;
    for (const item of value) seq.items.push(toYamlNode(doc, item));
    return seq;
  }
  if (Predicate.isObject(value)) {
    const map = new YAMLMap();
    map.flow = false;
    for (const [k, v] of Object.entries(value)) {
      map.items.push(new Pair(toYamlKeyNode(k), toYamlNode(doc, v)));
    }
    return map;
  }
  return doc.createNode(value);
};

const updateScalarInPlace = (existing: Scalar, value: string | number | boolean | null): void => {
  existing.value = scalarValueForYaml(value);
  if (typeof value === "string") {
    const keepQuoted =
      existing.type === Scalar.QUOTE_DOUBLE ||
      (existing.type === Scalar.QUOTE_SINGLE && !/[\p{Cc}\u2028\u2029\ufeff\ufffe\uffff]/u.test(value));
    if (!keepQuoted) {
      existing.type = isYamlPlainSafe(value) ? Scalar.PLAIN : Scalar.QUOTE_DOUBLE;
    }
  } else {
    existing.type = Scalar.PLAIN;
  }
};

const isPrimitiveScalar = (value: unknown): value is string | number | boolean | null =>
  value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";

const isNullScalar = (node: unknown): node is Scalar =>
  isScalar(node) && (node.value === null || node.value === undefined);

const buildReplacementNode = (doc: Document, existing: unknown, value: unknown): Node => {
  const replacement = toYamlNode(doc, value);
  if (isNode(existing)) {
    if (existing.commentBefore !== undefined) replacement.commentBefore = existing.commentBefore;
    if (existing.spaceBefore) replacement.spaceBefore = existing.spaceBefore;
    if (isPrimitiveScalar(value) && existing.comment !== undefined) replacement.comment = existing.comment;
  }
  return replacement;
};

const setNodeAtPath = (doc: Document, path: ValidationIssuePath, value: unknown): void => {
  if (doc.contents === null || isNullScalar(doc.contents)) {
    doc.contents = new YAMLMap();
  }
  let container: unknown = doc.contents;
  for (let i = 0; i < path.length - 1; i++) {
    const segment = path[i];
    const nextSegment = path[i + 1];
    if (segment === undefined || nextSegment === undefined) return;
    if (isMap(container) && typeof segment === "string") {
      if (container.flow && container.items.length === 0) container.flow = false;
      let pair = findMapPair(container, segment);
      if (pair === undefined || pair.value === null || pair.value === undefined || isNullScalar(pair.value)) {
        const child = typeof nextSegment === "number" ? new YAMLSeq() : new YAMLMap();
        child.flow = false;
        if (pair === undefined) {
          pair = new Pair(toYamlKeyNode(segment), child);
          container.items.push(pair);
        } else {
          if (isNode(pair.value)) {
            if (pair.value.commentBefore !== undefined) child.commentBefore = pair.value.commentBefore;
            if (pair.value.spaceBefore) child.spaceBefore = pair.value.spaceBefore;
          }
          pair.value = child;
        }
      }
      if (isMap(pair.value) && pair.value.flow && pair.value.items.length === 0) pair.value.flow = false;
      if (isSeq(pair.value) && pair.value.flow && pair.value.items.length === 0) pair.value.flow = false;
      container = pair.value;
    } else if (isSeq(container) && typeof segment === "number") {
      if (container.flow && container.items.length === 0) container.flow = false;
      let item = container.items[segment];
      if (item === undefined || item === null || isNullScalar(item)) {
        const child = typeof nextSegment === "number" ? new YAMLSeq() : new YAMLMap();
        child.flow = false;
        if (isNode(item)) {
          if (item.commentBefore !== undefined) child.commentBefore = item.commentBefore;
          if (item.spaceBefore) child.spaceBefore = item.spaceBefore;
        }
        container.items[segment] = child;
        item = child;
      }
      if (isMap(item) && item.flow && item.items.length === 0) item.flow = false;
      if (isSeq(item) && item.flow && item.items.length === 0) item.flow = false;
      container = item;
    } else {
      return;
    }
  }

  const leaf = path.at(-1);
  if (leaf === undefined) return;

  if (isMap(container) && typeof leaf === "string") {
    if (container.flow && container.items.length === 0) container.flow = false;
    const pair = findMapPair(container, leaf);
    if (pair === undefined) {
      container.items.push(new Pair(toYamlKeyNode(leaf), toYamlNode(doc, value)));
      return;
    }
    if (isPrimitiveScalar(value) && isScalar(pair.value)) {
      updateScalarInPlace(pair.value, value);
      return;
    }
    pair.value = buildReplacementNode(doc, pair.value, value);
  } else if (isSeq(container) && typeof leaf === "number") {
    if (container.flow && (container.items.length === 0 || !isPrimitiveScalar(value))) container.flow = false;
    const existing = container.items[leaf];
    if (existing === undefined) {
      container.items.push(toYamlNode(doc, value));
      return;
    }
    if (isPrimitiveScalar(value) && isScalar(existing)) {
      updateScalarInPlace(existing, value);
      return;
    }
    container.items[leaf] = buildReplacementNode(doc, existing, value);
  }
};

const formatCommentBlock = (comment: string | null | undefined): string => {
  if (!comment) return "";
  return comment
    .split("\n")
    .map((line) => `#${line}`)
    .join("\n")
    .concat("\n");
};

export interface YamlEditResult {
  readonly text: string;
  readonly nextTree: Record<string, unknown>;
}

/**
 * Edit a YAML config document via `yaml`'s AST (`parseDocument`), preserving comments and
 * formatting natively while refusing unsafe alias/merge/tag/anchor-destructive edits and
 * verifying the output round-trips cleanly through the caller's parser.
 */
export const editYamlDocument = Effect.fnUntraced(function* <E, R>(input: {
  readonly source: string;
  readonly tree?: Record<string, unknown>;
  readonly path: ValidationIssuePath;
  readonly operation: "set" | "unset";
  readonly value?: unknown;
  readonly file: string;
  readonly key: string;
  readonly configCommand: string;
  readonly syntax: DocumentSyntax<E, R>;
}) {
  const failEdit = (
    reason: UnsupportedEditReason,
    path: ValidationIssuePath,
    message: string,
    suggestion?: string,
  ) => {
    const remediation =
      suggestion !== undefined
        ? `${suggestion} The file was left unchanged.`
        : `Use \`${input.configCommand} edit\` or edit the file by hand. The file was left unchanged.`;
    return Effect.fail(
      writeValidationErrorFromIssues({
        file: input.file,
        path: input.key,
        issues: [{ ...validationIssue(path, message, suggestion), reason }],
        remediation,
      }),
    );
  };

  if (input.path.length === 0) {
    return yield* failEdit("uncertain-syntax", [], "Empty edit path.");
  }

  if (input.operation === "set") {
    const check = emitLandofileYamlEither({ value: input.value });
    if (Result.isFailure(check)) {
      return yield* failEdit("unrepresentable-value", input.path, check.failure.message);
    }
  }

  const unchanged = Effect.fnUntraced(function* () {
    if (input.tree !== undefined)
      return { text: input.source, nextTree: input.tree } satisfies YamlEditResult;
    const parsed = yield* Effect.result(resolveDocumentEffect(input.syntax.parse(input.source)));
    if (Result.isFailure(parsed)) {
      return yield* failEdit("uncertain-syntax", [], "The YAML source cannot be edited safely.");
    }
    return { text: input.source, nextTree: parsed.success } satisfies YamlEditResult;
  });

  const doc: Document = parseDocument(input.source, {
    customTags: LANDOFILE_CUSTOM_TAGS,
    prettyErrors: false,
  });
  if (doc.errors.length > 0) {
    return yield* failEdit("uncertain-syntax", [], "The YAML source cannot be edited safely.");
  }

  if (doc.contents === null) {
    if (input.operation === "unset") return yield* unchanged();
    doc.contents = new YAMLMap();
  }

  const failAlias = (anchorName: string, at: ValidationIssuePath, rest: ValidationIssuePath) => {
    const defPath = findAnchorPath(doc.contents, anchorName);
    const targetPath = defPath !== undefined ? [...defPath, ...rest] : at;
    const selector = formatValidationIssuePath(targetPath);
    const canSetDef = defPath !== undefined && !targetPath.includes("<<") && input.operation === "set";
    const suggestion = canSetDef
      ? `Update the shared definition with \`${input.configCommand} set ${shellQuoted(selector)} "<value>"\`, or use \`${input.configCommand} edit\` to change &${anchorName} at \`${selector}\`.`
      : `Use \`${input.configCommand} edit\` to change the shared definition &${anchorName} at \`${selector}\`.`;
    return failEdit(
      "anchor-or-alias",
      at,
      `The value at \`${selector}\` is shared by all aliases of &${anchorName}.`,
      suggestion,
    );
  };

  let cursor: unknown = doc.contents;
  let existingTarget: unknown;
  for (let i = 0; i < input.path.length; i++) {
    const segment = input.path[i];
    if (segment === undefined) break;
    const at = input.path.slice(0, i);
    const isLast = i === input.path.length - 1;

    if (isAlias(cursor)) {
      return yield* failAlias(cursor.source, at, input.path.slice(i));
    }

    if (isProtectedTag(cursor)) {
      return yield* failEdit("tag-or-merge-key", at, "Tagged YAML values cannot be edited in place.");
    }

    if (isMap(cursor)) {
      if (typeof segment !== "string") {
        return yield* failEdit("uncertain-syntax", at, "Cannot address a mapping by list index.");
      }
      const pair = findMapPair(cursor, segment);
      const mergeOrigin = mergeSourceLabel(cursor, at);
      if (mergeOrigin !== undefined) {
        if (
          (input.operation === "unset" && isLast) ||
          (pair === undefined && (!isLast || input.operation !== "set"))
        ) {
          const mergePath = [...at, segment];
          const selector = formatValidationIssuePath(mergePath);
          const suggestion = `Set \`${selector}\` as a whole instead, or edit the merge source with \`${input.configCommand} edit\`.`;
          return yield* failEdit(
            "merged-key",
            mergePath,
            `The mapping's merge keys supply \`${selector}\` from \`${mergeOrigin}\`.`,
            suggestion,
          );
        }
      }
      if (pair === undefined) {
        if (input.operation === "unset") return yield* unchanged();
        cursor = undefined;
        break;
      }
      if (isLast) {
        existingTarget = pair.value;
      }
      cursor = pair.value;
    } else if (isSeq(cursor)) {
      if (typeof segment !== "number") {
        return yield* failEdit("uncertain-syntax", at, "Cannot address a list by mapping key.");
      }
      if (segment > cursor.items.length) {
        return yield* failEdit(
          "sparse-index",
          [...at, segment],
          "Sparse or missing list indices cannot be edited safely.",
        );
      }
      if (segment === cursor.items.length) {
        if (input.operation === "unset") return yield* unchanged();
        cursor = undefined;
        break;
      }
      if (isLast) {
        existingTarget = cursor.items[segment];
      }
      cursor = cursor.items[segment];
    } else if (isScalar(cursor)) {
      if (cursor.value === null || cursor.value === undefined) {
        if (input.operation === "unset") return yield* unchanged();
        if (hasAnchorInSubtree(cursor)) {
          const directAnchor = cursor.anchor;
          return yield* failEdit(
            "anchor-or-alias",
            at,
            directAnchor !== undefined
              ? `Editing \`${formatValidationIssuePath(at)}\` would break YAML anchor &${directAnchor}.`
              : `Editing \`${formatValidationIssuePath(at)}\` would disturb YAML anchors inside it.`,
          );
        }
        break;
      }
      const isBlock = cursor.type === Scalar.BLOCK_LITERAL || cursor.type === Scalar.BLOCK_FOLDED;
      return yield* failEdit(
        isBlock ? "block-scalar-parent" : "scalar-parent",
        at,
        isBlock
          ? "A block scalar on the edited path has no fields to edit."
          : "A scalar on the edited path has no fields or entries to edit.",
      );
    } else if (cursor === null || cursor === undefined) {
      if (input.operation === "unset") return yield* unchanged();
      break;
    }
  }

  if (isAlias(existingTarget)) {
    return yield* failAlias(existingTarget.source, input.path, []);
  }
  if (isProtectedTag(existingTarget)) {
    return yield* failEdit("tag-or-merge-key", input.path, "Tagged YAML values cannot be edited in place.");
  }
  const inPlaceAnchoredScalar =
    input.operation === "set" &&
    isScalar(existingTarget) &&
    (input.value === null || typeof input.value !== "object");
  if (existingTarget !== undefined && !inPlaceAnchoredScalar && hasAnchorInSubtree(existingTarget)) {
    const directAnchor =
      isNode(existingTarget) && typeof existingTarget.anchor === "string" && existingTarget.anchor !== "";
    return yield* failEdit(
      directAnchor ? "anchor-or-alias" : "anchor-in-subtree",
      input.path,
      directAnchor
        ? "An anchor is defined on the edited path."
        : "An anchor is defined inside the replaced or removed subtree.",
    );
  }

  // Preserve leading comments if removing the final root key empties the document.
  let removedRootComment: string | null | undefined;
  if (
    input.operation === "unset" &&
    input.path.length === 1 &&
    isMap(doc.contents) &&
    doc.contents.items.length === 1 &&
    typeof input.path[0] === "string"
  ) {
    const only = findMapPair(doc.contents, input.path[0]);
    if (only !== undefined && isNode(only.key)) {
      removedRootComment = only.key.commentBefore;
    }
  }

  if (input.operation === "unset") {
    doc.deleteIn(input.path);
  } else {
    setNodeAtPath(doc, input.path, input.value);
  }

  let output: string;
  if (isMap(doc.contents) && doc.contents.items.length === 0) {
    output =
      formatCommentBlock(doc.commentBefore) +
      formatCommentBlock(doc.contents.commentBefore) +
      formatCommentBlock(removedRootComment) +
      formatCommentBlock(doc.comment);
  } else {
    output = doc.toString({ lineWidth: 0, nullStr: "null" }).replace(/!reset +(?=\r?\n|$)/gu, "!reset");
  }

  if (input.source.includes("\r\n")) {
    output = output.replace(/\r?\n/gu, "\r\n");
  }
  if (input.source !== "" && !input.source.endsWith("\n")) {
    output = output.replace(/\r?\n$/u, "");
  }

  const reparsed = yield* Effect.result(resolveDocumentEffect(input.syntax.parse(output)));
  if (Result.isFailure(reparsed)) {
    return yield* failEdit(
      "round-trip-mismatch",
      input.path,
      "The edited serialization could not be parsed cleanly.",
    );
  }

  return { text: output, nextTree: reparsed.success } satisfies YamlEditResult;
});
