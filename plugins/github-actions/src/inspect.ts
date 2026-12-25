import { convertWorkflowTemplate, isMapping, isString } from "@actions/workflow-parser";
import { ErrorPolicy } from "@actions/workflow-parser/model/convert";
import { Effect } from "effect";
import { diagnostic, limits, location, safeText } from "./diagnostics.ts";
import type { InspectedWorkflow } from "./inspection-schema.ts";
import { languageSource } from "./language/errors.ts";
import { type ParsedWorkflowLanguage, readLanguageTokens } from "./language/parse.ts";
import { parserDiagnostic } from "./parser-diagnostics.ts";
import { preflight } from "./preflight.ts";
import { projectJob, tokenLocation } from "./projection.ts";

export interface ReadWorkflow {
  readonly row: InspectedWorkflow;
  /** The parsed tokens, present only when the row is `inspected`. */
  readonly parsed?: ParsedWorkflowLanguage;
}

/** One parser and diagnostic adapter for inspection and planning. */
export const readWorkflow = Effect.fn("GithubActions.readWorkflow")(function* (
  name: string,
  content: string,
) {
  const empty: InspectedWorkflow = {
    source: location(name),
    status: "failed",
    triggers: [],
    jobs: [],
    diagnostics: [],
    diagnosticsTruncated: false,
  };
  return yield* Effect.tryPromise({
    try: async (): Promise<ReadWorkflow> => {
      const guard = preflight(name, content);
      if (guard.status === "rejected") return { row: { ...empty, diagnostics: [guard.diagnostic] } };
      const parsed = readLanguageTokens(name, content, "workflow", guard.guard);
      const context = parsed.context;
      const template =
        parsed.value === undefined || context.errors.count > 0
          ? undefined
          : await convertWorkflowTemplate(context, parsed.value, undefined, {
              fetchReusableWorkflowDepth: 0,
              errorPolicy: ErrorPolicy.TryConversion,
            });
      const errors = context.errors.getErrors();
      const diagnostics = errors
        .slice(0, limits.errors)
        .map((error) => parserDiagnostic(name, error, parsed.sourceIndex));
      if (template === undefined && diagnostics.length === 0)
        diagnostics.push(diagnostic("workflow-invalid", location(name)));
      const nameToken =
        parsed.value !== undefined && isMapping(parsed.value) ? parsed.value.find("name") : undefined;
      const row: InspectedWorkflow = {
        ...empty,
        source: tokenLocation(name, parsed.value),
        ...(nameToken !== undefined && isString(nameToken) ? { name: safeText(nameToken.value) } : {}),
        status: diagnostics.length > 0 ? "failed" : "inspected",
        triggers: template === undefined ? [] : Object.keys(template.events).sort().map(safeText),
        jobs: template === undefined ? [] : template.jobs.map((job) => projectJob(name, job)),
        diagnostics,
        diagnosticsTruncated: errors.length > limits.errors,
      };
      return template === undefined || parsed.value === undefined || row.status !== "inspected"
        ? { row }
        : {
            row,
            parsed: {
              source: languageSource({ file: name }),
              token: parsed.value,
              workflow: template,
              sourceIndex: parsed.sourceIndex,
              aliasProvenance: parsed.aliasProvenance,
            },
          };
    },
    catch: (): ReadWorkflow => ({
      row: { ...empty, diagnostics: [diagnostic("parser-failure", location(name))] },
    }),
  }).pipe(Effect.catch((read) => Effect.succeed(read)));
});

export const inspectWorkflow = (name: string, content: string) =>
  readWorkflow(name, content).pipe(Effect.map((read) => read.row));
