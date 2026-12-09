import { type ValidationIssuePath, formatValidationIssuePath, validationIssue } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import type { DocumentSyntax } from "./document";
import { appendedListPath, getAtPath } from "./dot-path";
import type { UnsupportedEdit } from "./unsupported-edit";
import { writeValidationErrorFromIssues } from "./write-core";
import { type YamlEdit, spliceYamlEdit } from "./yaml-edit";
import { readEditDocument } from "./yaml-locate";
import { authoredTreesEqual, canonicalRewrite } from "./yaml-verify";

const shellQuoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** A template command, never authored values: they may hold secrets. */
const replacementSuggestion = (configCommand: string, path: ValidationIssuePath): string => {
  const selector = formatValidationIssuePath(path);
  const command = `${configCommand} set ${shellQuoted(selector)} "<value>" --type yaml`;
  return `Replace \`${selector}\` as a whole: \`${command}\`, where \`<value>\` is a template for its complete new YAML value.`;
};

export const prepareConfigEdit = Effect.fnUntraced(function* <E, R>(
  input: Omit<YamlEdit, "operation"> & {
    readonly source: string;
    readonly operation: "set" | "unset";
    readonly file: string;
    readonly key: string;
    readonly tree: Record<string, unknown>;
    readonly configCommand: string;
    readonly syntax: DocumentSyntax<E, R>;
  },
) {
  const verify = Effect.fnUntraced(function* (text: string) {
    const parsing = input.syntax.parse(text);
    const parsed = yield* Effect.result(Effect.isEffect(parsing) ? parsing : Effect.succeed(parsing));
    return Result.isSuccess(parsed) && authoredTreesEqual(parsed.success, input.next);
  });
  const list = input.operation === "set" ? appendedListPath(input.tree, input.path) : undefined;
  const edit: YamlEdit = list === undefined ? input : { next: input.next, path: list, operation: "append" };
  const document = readEditDocument(input.source, input.syntax.policy);
  const spliced = Result.flatMap(document, (doc) => spliceYamlEdit(doc, edit));
  if (Result.isSuccess(spliced) && (yield* verify(spliced.success))) return spliced.success;
  const canonical =
    Result.isFailure(spliced) && spliced.failure.reason === "uncertain-syntax"
      ? undefined
      : canonicalRewrite(input.source, input.tree, input.next);
  if (canonical !== undefined && (yield* verify(canonical))) return canonical;
  const refusal: UnsupportedEdit = Result.isFailure(spliced)
    ? spliced.failure
    : {
        reason: "round-trip-mismatch",
        message: "The edited serialization does not round-trip to the intended authored tree.",
        path: edit.path,
      };
  // The nearest ancestor below the root whose whole replacement passes the same splice and verifier.
  // The splice itself refuses a document-wide scanner problem and a replaced subtree that defines an anchor.
  let replaceable: ValidationIssuePath | undefined;
  for (
    let length = Math.min(refusal.path.length, edit.path.length);
    length > 0 && Result.isSuccess(document);
    length -= 1
  ) {
    const path = edit.path.slice(0, length);
    if (getAtPath(input.next, path) === undefined) continue;
    const replaced = spliceYamlEdit(document.success, {
      next: input.next,
      path,
      operation: "set",
    });
    if (Result.isSuccess(replaced) && (yield* verify(replaced.success))) {
      replaceable = path;
      break;
    }
  }
  const suggestion =
    replaceable === undefined ? undefined : replacementSuggestion(input.configCommand, replaceable);
  return yield* Effect.fail(
    writeValidationErrorFromIssues({
      file: input.file,
      path: input.key,
      issues: [{ ...validationIssue(refusal.path, refusal.message, suggestion), reason: refusal.reason }],
      remediation: `${suggestion === undefined ? "Use" : `${suggestion} Otherwise, use`} \`${input.configCommand} edit\` or edit the file by hand. The file was left unchanged.`,
    }),
  );
});
