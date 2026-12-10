import type { LandofileWriteValidationError } from "@lando/sdk/errors";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import type { YamlReadPolicy } from "@lando/sdk/yaml";
import { Result } from "effect";
import { changedLocations, projectDefinitionEdit } from "./definition-edit";
import { getAtPath, setAtPath, unsetAtPath } from "./dot-path";
import { type Resolved, selectedEntryRefusal } from "./selected-entry";
import { parseTypedValue } from "./value-parse";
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

export const setCandidates = (
  document: ReturnType<typeof readEditDocument>,
  input: EditLocation & { readonly raw: string; readonly type?: ValueType | undefined },
  selected: Resolved,
): Result.Result<readonly (WriteIntent & { readonly value: unknown })[], LandofileWriteValidationError> => {
  const value = parseConfigValue(input.raw, input.type ?? "string", input.file);
  if (Result.isFailure(value)) return Result.fail(value.failure);
  const values = [value.success];
  if (input.type === undefined) {
    const parsed = parseTypedValue(input.raw, "yaml");
    if (Result.isSuccess(parsed) && typeof parsed.success !== "string") values.push(parsed.success);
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
