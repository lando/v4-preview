import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { type ValidationIssuePath, validationIssue } from "@lando/sdk/schema";
import { LANDOFILE_YAML_POLICY, type YamlReadPolicy } from "@lando/sdk/yaml";
import { Result } from "effect";
import { changedLocations, projectDefinitionEdit } from "./definition-edit";
import { getAtPath, setAtPath, unsetAtPath } from "./dot-path";
import { type ConfigSchemaName, configKeyAcceptsBoolean } from "./key-schema.ts";
import { type Resolved, selectedEntryRefusal } from "./selected-entry";
import { parseTypedValue, projectYamlPermissionModes } from "./value-parse";
import { type ValueType, parseConfigValue, writeValidationErrorFromIssues } from "./write-core";
import type { readEditDocument } from "./yaml-locate";
import { authoredTreesEqual } from "./yaml-verify";

interface EditLocation {
  readonly tree: Record<string, unknown>;
  readonly path: ValidationIssuePath;
  readonly policy: YamlReadPolicy;
  readonly file: string;
  readonly key: string;
}
interface WriteIntent {
  readonly next: unknown;
  readonly changed: boolean;
  readonly definition: boolean;
  readonly paths: readonly ValidationIssuePath[];
}
export const writeIntent = (
  document: ReturnType<typeof readEditDocument>,
  input: EditLocation,
  edit: { readonly operation: "set"; readonly value: unknown } | { readonly operation: "unset" },
): Result.Result<WriteIntent, LandofileWriteValidationError> => {
  const { tree, path } = input;
  const before = getAtPath(tree, path);
  const changed = edit.operation === "set" ? !authoredTreesEqual(before, edit.value) : before !== undefined;
  if (!changed) return Result.succeed({ next: tree, changed, definition: false, paths: [] });
  const projected =
    Result.isSuccess(document) && document.success.anchors.size
      ? projectDefinitionEdit(document.success, input.policy, { ...edit, path })
      : Result.succeed(undefined);
  if (Result.isFailure(projected)) {
    const { path, reason, message } = projected.failure;
    return Result.fail(
      writeValidationErrorFromIssues({
        file: input.file,
        path: input.key,
        issues: [{ path, reason, message }],
      }),
    );
  }
  const next =
    projected.success ??
    (edit.operation === "set" ? setAtPath(tree, path, edit.value) : unsetAtPath(tree, path).next);
  const paths = changedLocations(tree, next, { before, after: getAtPath(next, path) });
  return Result.succeed({ next, changed, definition: projected.success !== undefined, paths });
};

const recipeOptionKind = ({
  tree,
  path,
  schema,
}: EditLocation & { readonly schema?: ConfigSchemaName | undefined }) => {
  if (schema !== "LandofileShape" || path.length < 3 || path[0] !== "recipe" || path[1] !== "options")
    return undefined;
  const kind = typeof getAtPath(tree, path);
  return kind === "boolean" || kind === "number" || kind === "string" ? kind : undefined;
};

export const setCandidates = (
  document: ReturnType<typeof readEditDocument>,
  input: EditLocation & {
    readonly raw: string;
    readonly checkedValue?: unknown;
    readonly type?: ValueType | undefined;
    readonly schema?: ConfigSchemaName | undefined;
    /** The raw text came from a file or stdin; parse failures must not echo it. */
    readonly redactValue?: boolean | undefined;
  },
  selected: Resolved,
): Result.Result<readonly (WriteIntent & { readonly value: unknown })[], LandofileWriteValidationError> => {
  const inferred = input.type === undefined ? recipeOptionKind(input) : undefined;
  const value =
    input.checkedValue === undefined
      ? parseConfigValue(input.raw, input.type ?? inferred ?? "string", input.file, {
          redactValue: input.redactValue === true,
        })
      : Result.succeed(input.checkedValue);
  if (Result.isFailure(value) && inferred !== undefined) {
    const message = `${input.key} is a ${inferred}.`;
    const remediation = inferred === "boolean" ? "Enter true or false." : "Enter a finite number, such as 2.";
    return Result.fail(
      new LandofileWriteValidationError({
        file: input.file,
        path: input.key,
        message,
        remediation,
        issues: [validationIssue(input.path, `Expected a ${inferred}.`, remediation)],
      }),
    );
  }
  if (Result.isFailure(value)) return Result.fail(value.failure);
  const modeValue = (value: unknown) =>
    input.policy === LANDOFILE_YAML_POLICY
      ? projectYamlPermissionModes(input.raw, value, {
          tree: input.tree,
          project: (marked) => {
            const intent = writeIntent(document, input, { operation: "set", value: marked });
            return Result.isSuccess(intent) ? intent.success.next : undefined;
          },
        })
      : value;
  // Inference is text-first, except that an exact `true`/`false` for a key
  // whose schema explicitly accepts that boolean is tried as a boolean first:
  // on a boolean-or-text key (composer, dbClient, xdebug, ini, and Landofile
  // environment map values; the global config's serviceDefaults.environment
  // map is text-only and stays text) the text spelling is either rejected by
  // lint or means something else, while the boolean is what the author typed. Text stays as
  // the fallback candidate, numbers and null never reorder (a version string
  // must stay text), and an unresolvable schema keeps text-first.
  const booleanFirst =
    input.checkedValue === undefined &&
    input.type === undefined &&
    inferred === undefined &&
    (input.raw === "true" || input.raw === "false") &&
    input.schema !== undefined &&
    configKeyAcceptsBoolean(input.schema, input.path, input.raw === "true");
  const values = booleanFirst
    ? [input.raw === "true", value.success]
    : [input.type === "yaml" || input.type === "number" ? modeValue(value.success) : value.success];
  if (
    !booleanFirst &&
    input.checkedValue === undefined &&
    input.type === undefined &&
    inferred === undefined
  ) {
    const parsed = parseTypedValue(input.raw, "yaml");
    if (Result.isSuccess(parsed) && typeof parsed.success !== "string")
      values.push(modeValue(parsed.success));
  }
  const candidates = [];
  let refusal: LandofileWriteValidationError | undefined;
  for (const value of values) {
    const intent = writeIntent(document, input, { operation: "set", value });
    if (Result.isFailure(intent)) {
      refusal ??= intent.failure;
      continue;
    }
    const rename = selectedEntryRefusal(selected, { next: intent.success.next, operation: "set" }, input);
    if (rename) refusal ??= rename;
    else candidates.push({ ...intent.success, value });
  }
  return !candidates.length && refusal ? Result.fail(refusal) : Result.succeed(candidates);
};

export const writePathRefusal = (
  paths: readonly ValidationIssuePath[],
  input: {
    readonly key: string;
    readonly file: string;
    readonly checkPath?: (path: ValidationIssuePath) => LandofileWriteValidationError | undefined;
  },
) => {
  for (const path of paths) {
    const index = path.indexOf("<<");
    if (index >= 0) {
      const message =
        "`<<` is a YAML merge key; to change a merged value, set the key on the mapping that merges it or edit the anchor definition.";
      return writeValidationErrorFromIssues({
        file: input.file,
        path: input.key,
        issues: [{ reason: "tag-or-merge-key", path: path.slice(0, index + 1), message }],
        remediation: message,
      });
    }
    const refusal = input.checkPath?.(path);
    if (refusal) return refusal;
  }
  return undefined;
};
