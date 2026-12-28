import { type StructuralRedactionNode, structuralRedaction } from "@lando/sdk/command-result";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import {
  LandofileSourceTree,
  type ValidationIssuePath,
  formatValidationIssuePath,
  parseConfigSelector,
  validationIssue,
} from "@lando/sdk/schema";
import { Context, Effect, Result } from "effect";
import {
  type SegmentMismatch,
  getAtPath,
  indexPastEnd,
  resolveSelector,
  segmentMismatch,
} from "./dot-path.ts";
import { type Resolved, type WriteTarget, ambiguousSelectorError, noMatchError } from "./selected-entry.ts";

const pathRemediation =
  'Use dots for bare keys, `[n]` for array indices, `[field=value]` for the list entry whose `field` is `value`, `["key.with.dots"]` for literal keys, and a final `[+]` in `set` to append a list entry.';

const malformedPath = (key: string, file: string, issue: string) =>
  Result.fail(
    new LandofileWriteValidationError({
      message: `\`${key}\` is not a valid config path.`,
      file,
      path: key,
      issues: [validationIssue([], issue)],
      remediation: pathRemediation,
    }),
  );

/**
 * The selector's segments before any document resolves them. Only `set` accepts `[+]`, and only as the
 * final segment; its path then names the list it appends to. A `[field=value]` segment stands for an
 * entry of its list (index 0), which is all a write policy or a schema lookup can know of it.
 */
export const parseConfigPath = (
  key: string,
  file: string,
  verb: "set" | "address" = "address",
): Result.Result<ValidationIssuePath, LandofileWriteValidationError> => {
  const selector = key === "" ? undefined : parseConfigSelector(key);
  if (selector === undefined) return malformedPath(key, file, `Malformed path: \`${key}\``);
  const append = selector.findIndex((segment) => segment._tag === "Append");
  if (append !== -1 && (verb !== "set" || append !== selector.length - 1))
    return malformedPath(
      key,
      file,
      "`[+]` appends a list entry and is valid only as the last segment of a `set` selector.",
    );
  return Result.succeed(
    selector.flatMap((segment): ReadonlyArray<string | number> => {
      switch (segment._tag) {
        case "Key":
          return [segment.key];
        case "Index":
          return [segment.index];
        case "Append":
          return [];
        case "Match":
          return [0];
        default:
          return segment satisfies never;
      }
    }),
  );
};

const mismatchRefusal = (
  mismatch: SegmentMismatch,
  parent: ValidationIssuePath,
): { readonly met: string; readonly by: string; readonly expected: string; readonly remediation: string } => {
  switch (mismatch.met) {
    case "list":
      return {
        met: "a list",
        by: "key",
        expected: "Expected a list index.",
        remediation: `Address list items by index, for example \`${formatValidationIssuePath([...parent, 0])}\`.`,
      };
    case "map":
      return {
        met: "a map",
        by: "index",
        expected: "Expected a map key.",
        remediation: `Address map entries by key, for example \`${formatValidationIssuePath([...parent, "NAME"])}\`.`,
      };
    case "scalar": {
      const container = mismatch.by === "key" ? "map" : "list";
      return {
        met: `a ${mismatch.scalar}`,
        by: mismatch.by,
        expected: `Expected a ${container}.`,
        remediation: `Set \`${formatValidationIssuePath(parent)}\` itself to replace the ${mismatch.scalar} with a ${container}.`,
      };
    }
  }
};

const mismatchError = (
  key: string,
  file: string,
  at: { readonly path: ValidationIssuePath; readonly mismatch: SegmentMismatch; readonly by?: string },
) => {
  const { path, mismatch } = at;
  const parent = path.slice(0, mismatch.position);
  const refusal = mismatchRefusal(mismatch, parent);
  const named = parent.length === 0 ? "The config root" : `\`${formatValidationIssuePath(parent)}\``;
  return new LandofileWriteValidationError({
    message: `${named} is ${refusal.met}, so \`${key}\` cannot address it by ${at.by ?? refusal.by}.`,
    file,
    path: key,
    issues: [validationIssue(path.slice(0, mismatch.position + 1), refusal.expected)],
    remediation: refusal.remediation,
  });
};

/**
 * What a write addresses in this document. A segment cannot change the kind of an existing value it
 * meets, and a `[field=value]` segment must meet a list (or nothing) and match at most one entry.
 */
export const resolveWriteTarget = (
  tree: unknown,
  key: string,
  file: string,
): Result.Result<WriteTarget, LandofileWriteValidationError> => {
  const resolution = resolveSelector(tree, key);
  switch (resolution._tag) {
    case "Malformed":
      return malformedPath(key, file, `Malformed path: \`${key}\``);
    case "Ambiguous":
      return Result.fail(ambiguousSelectorError(key, file, resolution));
    case "Unmatched": {
      const path = [...resolution.list, 0];
      const mismatch = segmentMismatch(tree, path);
      return mismatch === undefined
        ? Result.succeed(resolution)
        : Result.fail(mismatchError(key, file, { path, mismatch, by: `\`${resolution.field}\`` }));
    }
    case "Resolved": {
      const mismatch = segmentMismatch(tree, resolution.path);
      return mismatch === undefined
        ? Result.succeed(resolution)
        : Result.fail(mismatchError(key, file, { path: resolution.path, mismatch }));
    }
    default:
      return resolution satisfies never;
  }
};

/** {@link resolveWriteTarget} when the selector must name an existing entry or a path. */
export const resolveConfigPath = (
  tree: unknown,
  key: string,
  file: string,
): Result.Result<Resolved, LandofileWriteValidationError> =>
  Result.flatMap(resolveWriteTarget(tree, key, file), (target) =>
    target._tag === "Resolved" ? Result.succeed(target) : Result.fail(noMatchError(key, file, target)),
  );

/** {@link resolveConfigPath} for a `set`: an index may append at the end of a list, never past it. */
export const resolveSetPath = (
  tree: unknown,
  key: string,
  file: string,
): Result.Result<Resolved, LandofileWriteValidationError> =>
  Result.flatMap(resolveConfigPath(tree, key, file), (target) => {
    const { path } = target;
    const past = indexPastEnd(tree, path);
    if (past === undefined) return Result.succeed(target);
    const list = formatValidationIssuePath(path.slice(0, past.position));
    const entries = past.length === 1 ? "1 entry" : `${past.length} entries`;
    const append = `\`${list}[+]\` or \`${list}[${past.length}]\``;
    return Result.fail(
      new LandofileWriteValidationError({
        message: `\`${list}\` has ${entries}, so \`${key}\` would leave a gap in the list.`,
        file,
        path: key,
        issues: [
          {
            ...validationIssue(
              path.slice(0, past.position + 1),
              `Index ${path[past.position]} is past the end of the list (${entries}).`,
              `Append with \`${list}[+]\`.`,
            ),
            reason: "index-past-end",
          },
        ],
        remediation: `${past.length === 0 ? "Append" : `Address an existing entry (\`[0]\` to \`[${past.length - 1}]\`), or append`} one entry with ${append}. The file was left unchanged.`,
      }),
    );
  });

/**
 * How a document's schema masks it. `native` marks authored data that holds merge directives in memory, where the
 * policy describes their encoded form.
 */
export interface ConfigMasking {
  readonly policy?: StructuralRedactionNode;
  readonly native?: boolean;
}

/** Masks an authored Landofile held in memory. */
export const authoredMasking: ConfigMasking = {
  policy: structuralRedaction(LandofileSourceTree),
  native: true,
};

/** Reads the value at a resolved path. `masking` says how the document's schema masks it. */
export type ConfigReader = (document: unknown, path: ValidationIssuePath, masking?: ConfigMasking) => unknown;

/** How config commands read a selected value. The CLI and MCP provide a reader that masks the document first. */
export const SelectionReader = Context.Reference<ConfigReader>("@lando/engine/SelectionReader", {
  defaultValue: () => getAtPath,
});

/**
 * The value a read selects, or `undefined` when nothing is there. An unmatched `[field=value]` reads as
 * missing; an ambiguous one is refused.
 */
export const selectConfigValue = (
  tree: unknown,
  key: string,
  file: string,
  read: (document: unknown, path: ValidationIssuePath) => unknown = getAtPath,
): Result.Result<unknown, LandofileWriteValidationError> => {
  const resolution = resolveSelector(tree, key);
  switch (resolution._tag) {
    case "Resolved":
      return Result.succeed(read(tree, resolution.path));
    case "Ambiguous":
      return Result.fail(ambiguousSelectorError(key, file, resolution));
    case "Malformed":
    case "Unmatched":
      return Result.succeed(undefined);
    default:
      return resolution satisfies never;
  }
};

/** {@link selectConfigValue} through the {@link SelectionReader} in context. */
export const readConfigValue = Effect.fnUntraced(function* (
  tree: unknown,
  key: string,
  file: string,
  masking?: ConfigMasking,
) {
  const read = yield* SelectionReader;
  return yield* Effect.fromResult(
    selectConfigValue(tree, key, file, (document, path) => read(document, path, masking)),
  );
});
