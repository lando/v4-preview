import { isLandofileOverride } from "@lando/sdk/landofile";
import { type ValidationIssuePath, validationIssue } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { type DocumentSyntax, resolveDocumentEffect } from "./document";
import { appendedListPath, getAtPath } from "./dot-path";
import { type UnsupportedEdit, documentTooLarge } from "./unsupported-edit";
import {
  type ConfigWriteAdvice,
  documentSizeRemediation,
  editConfigInstruction,
  replacementSuggestion,
} from "./write-advice.ts";
import { writeValidationErrorFromIssues } from "./write-core";
import { type YamlEdit, spliceYamlEdit } from "./yaml-edit";
import { readEditDocument } from "./yaml-locate";
import { authoredTreesEqual, canonicalRewrite } from "./yaml-verify";

export const prepareConfigEdit = Effect.fnUntraced(function* <E, R>(
  input: Omit<YamlEdit, "operation"> &
    ConfigWriteAdvice & {
      readonly source: string;
      readonly operation: "set" | "unset";
      readonly key: string;
      readonly tree: Record<string, unknown>;
      readonly syntax: DocumentSyntax<E, R>;
      readonly document?: ReturnType<typeof readEditDocument>;
    },
) {
  const verify = Effect.fnUntraced(function* (text: string) {
    const parsed = yield* Effect.result(resolveDocumentEffect(input.syntax.parse(text)));
    return Result.isSuccess(parsed) && authoredTreesEqual(parsed.success, input.next);
  });
  const list = input.operation === "set" ? appendedListPath(input.tree, input.path) : undefined;
  const edit: YamlEdit = list === undefined ? input : { ...input, path: list, operation: "append" };
  const document = input.document ?? readEditDocument(input.source, input.syntax.policy);
  const spliced = Result.flatMap(document, (doc) => spliceYamlEdit(doc, edit, input.syntax.policy));
  if (Result.isSuccess(spliced) && (yield* verify(spliced.success))) return spliced.success;
  const refusal: UnsupportedEdit = Result.isFailure(spliced)
    ? spliced.failure
    : {
        reason: "round-trip-mismatch",
        message: "The edited serialization does not round-trip to the intended authored tree.",
        path: edit.path,
      };
  const fail = (suggestion: string | undefined, remediation: string, issue = refusal) =>
    Effect.fail(
      writeValidationErrorFromIssues({
        file: input.file,
        path: input.key,
        issues: [{ ...validationIssue(issue.path, issue.message, suggestion), reason: issue.reason }],
        remediation: `${remediation} The file was left unchanged.`,
      }),
    );
  const fallback = input.local
    ? editConfigInstruction(input)
    : `${editConfigInstruction(input)} or edit the file by hand`;
  // Reads descend into !override's payload, but a path mutation would edit the wrapper.
  // That tree cannot verify a rewrite or a replacement suggestion below the tag.
  if (
    refusal.reason === "tag-or-merge-key" &&
    refusal.path.length < input.path.length &&
    isLandofileOverride(getAtPath(input.tree, refusal.path))
  )
    return yield* fail(undefined, `${fallback}.`);
  if (refusal.reason !== "uncertain-syntax") {
    const canonical = canonicalRewrite(input.source, input.tree, input.next);
    if (canonical !== undefined && (yield* verify(canonical))) return canonical;
  }
  if (refusal.suggestion) {
    const suggestion = refusal.suggestion(input);
    return yield* fail(suggestion, suggestion);
  }
  // The nearest ancestor below the root whose whole replacement passes the same splice and verifier.
  // A document-wide size refusal can still have a smaller ancestor replacement.
  let replaceable: ValidationIssuePath | undefined;
  const start = refusal.reason === "document-too-large" ? edit.path.length : refusal.path.length;
  for (
    let length = Math.min(start, edit.path.length);
    length > 0 && Result.isSuccess(document);
    length -= 1
  ) {
    const path = edit.path.slice(0, length);
    if (getAtPath(input.next, path) === undefined) continue;
    const replaced = spliceYamlEdit(
      document.success,
      { next: input.next, path, operation: "set" },
      input.syntax.policy,
    );
    if (Result.isSuccess(replaced) && (yield* verify(replaced.success))) {
      replaceable = path;
      break;
    }
  }
  const suggestion = replaceable === undefined ? undefined : replacementSuggestion(input, replaceable);
  const issue =
    suggestion === undefined &&
    Result.isSuccess(document) &&
    Result.isSuccess(spliced) &&
    Buffer.byteLength(spliced.success, "utf8") > document.success.limits.maxBytes
      ? documentTooLarge(document.success.limits.maxBytes)
      : refusal;
  const remediation =
    suggestion === undefined && issue.reason === "document-too-large"
      ? documentSizeRemediation
      : `${suggestion === undefined ? "" : `${suggestion} `}${fallback}.`;
  return yield* fail(suggestion, remediation, issue);
});
