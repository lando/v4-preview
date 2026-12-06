import { diagnostic, location } from "./diagnostics.ts";
import { LanguageError } from "./language/errors.ts";
import { preflightLanguage } from "./language/preflight.ts";
import type { DiagnosticCode, WorkflowDiagnostic } from "./schema.ts";

const inspectionCode = (code: LanguageError["code"]): DiagnosticCode => {
  switch (code) {
    case "file-limit":
    case "yaml-syntax":
    case "yaml-alias-key":
    case "yaml-alias-unresolved":
    case "yaml-alias-cycle":
    case "yaml-expansion-limit":
    case "yaml-depth":
    case "yaml-nodes":
    case "workflow-duplicate-key":
    case "workflow-invalid":
    case "parser-failure":
      return code;
    case "source-limit":
    case "action-invalid":
    case "expression-syntax":
    case "expression-evaluation":
    case "expression-limit":
    case "context-unavailable":
    case "template-key":
      return "parser-failure";
    default:
      return code satisfies never;
  }
};

export const preflight = (
  name: string,
  content: string,
):
  | { readonly status: "accepted"; readonly guard: ReturnType<typeof preflightLanguage> }
  | { readonly status: "rejected"; readonly diagnostic: WorkflowDiagnostic } => {
  try {
    return { status: "accepted", guard: preflightLanguage(name, content, "ignore-warnings") };
  } catch (error) {
    if (!(error instanceof LanguageError))
      return { status: "rejected", diagnostic: diagnostic("parser-failure", location(name)) };
    const { line, column } = error.source;
    const position = line === undefined || column === undefined ? undefined : { line, column };
    const code = inspectionCode(error.code);
    return { status: "rejected", diagnostic: diagnostic(code, location(name, position)) };
  }
};
