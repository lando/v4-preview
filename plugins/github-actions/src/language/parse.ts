import { convertWorkflowTemplate } from "@actions/workflow-parser";
import { convertActionTemplate } from "@actions/workflow-parser/actions/action-template";
import { ErrorPolicy } from "@actions/workflow-parser/model/convert";
import { Effect } from "effect";
import { isDuplicateKey } from "../parser-diagnostics.ts";
import { LanguageError, languageError, languageSource } from "./errors.ts";
import { preflightLanguage } from "./preflight.ts";
import { readYamlTemplate } from "./yaml-reader.ts";

// One upstream token reader for inspection and bounded pure planning. The caller
// selects and completes its explicit structural policy before supplying this guard.
export const readLanguageTokens = (
  name: string,
  content: string,
  kind: "workflow" | "action",
  guard: ReturnType<typeof preflightLanguage>,
) => ({ ...readYamlTemplate(name, content, kind), source: languageSource({ file: name }), ...guard });
const parse = (name: string, content: string, kind: "workflow" | "action") =>
  Effect.try({
    try: () => {
      const guard = preflightLanguage(name, content, "reject-warnings");
      const { context, value, ...metadata } = readLanguageTokens(name, content, kind, guard);
      const first = context.errors.getErrors()[0];
      if (first !== undefined || value === undefined) {
        // Upstream diagnostic text is inspected only to classify a fixed code, never emitted.
        const code =
          first !== undefined && isDuplicateKey(first) ? "workflow-duplicate-key" : "workflow-invalid";
        throw languageError(code, { file: name, ...(first?.range?.start ?? {}) });
      }
      return { token: value, context, ...metadata };
    },
    catch: (error) =>
      error instanceof LanguageError ? error : languageError("parser-failure", { file: name }),
  });
export const parseWorkflowLanguage = Effect.fnUntraced(function* (name: string, content: string) {
  const result = yield* parse(name, content, "workflow");
  const workflow = yield* Effect.tryPromise({
    try: () =>
      convertWorkflowTemplate(result.context, result.token, undefined, {
        fetchReusableWorkflowDepth: 0,
        errorPolicy: ErrorPolicy.TryConversion,
      }),
    catch: () => languageError("workflow-invalid", { file: name }),
  });
  if (workflow === undefined || result.context.errors.count > 0)
    return yield* Effect.fail(
      languageError("workflow-invalid", {
        file: name,
        ...result.context.errors.getErrors()[0]?.range?.start,
      }),
    );
  return {
    source: result.source,
    token: result.token,
    workflow,
    sourceIndex: result.sourceIndex,
    aliasProvenance: result.aliasProvenance,
  };
});
export const parseActionLanguage = Effect.fnUntraced(function* (name: string, content: string) {
  const result = yield* parse(name, content, "action");
  const action = yield* Effect.try({
    try: () => convertActionTemplate(result.context, result.token),
    catch: () => languageError("action-invalid", { file: name }),
  });
  if (result.context.errors.count > 0)
    return yield* Effect.fail(
      languageError("action-invalid", { file: name, ...result.context.errors.getErrors()[0]?.range?.start }),
    );
  return {
    source: result.source,
    token: result.token,
    action,
    sourceIndex: result.sourceIndex,
    aliasProvenance: result.aliasProvenance,
  };
});
export type ParsedWorkflowLanguage = Effect.Success<ReturnType<typeof parseWorkflowLanguage>>;
