import { Schema } from "effect";
import { type LanguageSource, LanguageSourceSchema, languageSource } from "../language/errors.ts";
import { unsupportedFeatures } from "./compatibility.ts";

export const PlanningCode = Schema.Literals([
  "action-metadata-limit",
  "action-metadata-mismatch",
  "completion-invalid",
  "completion-limit",
  "duplicate-job",
  "elapsed-invalid",
  "job-field-invalid",
  "job-invalid",
  "job-limit",
  "matrix-axis-invalid",
  "matrix-filter-invalid",
  "matrix-input-limit",
  "matrix-invalid",
  "matrix-limit",
  "matrix-work-limit",
  "needs-cycle",
  "outputs-invalid",
  "parallel-limit",
  "plan-invalid",
  "plan-limit",
  "runner-invalid",
  "self-needs",
  "start-invalid",
  "step-limit",
  "strategy-invalid",
  "unknown-needs",
  ...unsupportedFeatures.map(({ refusal }) => refusal).sort(),
  "workflow-matrix-limit",
]);
export class PlanningError extends Schema.TaggedError<PlanningError>()("PlanningError", {
  code: PlanningCode,
  source: LanguageSourceSchema,
  /** For `needs-cycle`: the job IDs around the cycle, first repeated last. */
  cycle: Schema.optionalKey(Schema.Array(Schema.String)),
  message: Schema.Literal("GitHub Actions planning could not complete."),
  remediation: Schema.String,
}) {}
export const planningError = (
  code: PlanningError["code"],
  source: LanguageSource = { file: "planning-input" },
  cycle?: readonly string[],
) =>
  new PlanningError({
    code,
    source: languageSource(source),
    ...(cycle === undefined ? {} : { cycle }),
    message: "GitHub Actions planning could not complete.",
    remediation:
      unsupportedFeatures.find((entry) => entry.refusal === code)?.remediation ??
      (code.includes("limit")
        ? "Reduce the workflow to the finite local planning budgets."
        : "Correct the indicated workflow field or remove unsupported intent before planning."),
  });
