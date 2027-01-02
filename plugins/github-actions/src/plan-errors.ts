import { Schema } from "effect";

import type { LanguageSource } from "./language/errors.ts";

const message = "GitHub Actions planning could not start.";
const reasons = [
  "invalid-options",
  "invalid-event",
  "ref-required",
  "invalid-ref",
  "base-ref-required",
  "workflow-required",
  "flag-not-applicable",
  "invalid-input-flag",
  "duplicate-input",
  "input-invalid",
  "invalid-var-flag",
  "conflicting-changed-files",
  "empty-changed-files",
  "event-payload-unreadable",
  "event-payload-invalid",
  "push-deletion-unsupported",
  "event-payload-conflict",
  "job-not-found",
  "matrix-requires-job",
  "invalid-matrix-flag",
  "matrix-no-match",
  "invalid-assume-flag",
  "duplicate-assumption",
  "assume-requires-workflow",
  "assume-not-applicable",
  "assume-undeclared",
  "assume-conflict",
] as const;
export type PlanErrorReason = (typeof reasons)[number];
const remedies: Record<PlanErrorReason, string> = {
  "invalid-options":
    "Supply root, event, and only the documented planning options with their documented types.",
  "invalid-event":
    "Pass --event with one of push, pull_request, workflow_dispatch, workflow_call, or schedule.",
  "ref-required": "A push needs the pushed ref: pass --ref <branch> or --ref refs/tags/<tag>.",
  "invalid-ref": "Pass --ref as a branch name, refs/heads/<branch>, or refs/tags/<tag>.",
  "base-ref-required": "A pull_request needs its target branch: pass --base-ref <branch>.",
  "workflow-required":
    "workflow_dispatch and workflow_call target one workflow: pass --workflow .github/workflows/<file>.yml.",
  "flag-not-applicable":
    "Remove the flag that does not apply to this event; see the planning guide for each event's flags.",
  "invalid-input-flag": "Write each --input as name=value.",
  "duplicate-input": "Pass each input name once.",
  "input-invalid":
    "Supply this input with a value its declared type accepts (true or false, a number, or one of its choice options), or supply a required input that is missing. Undeclared inputs are rejected.",
  "invalid-var-flag": "Write each --var as name=value and pass each name once.",
  "conflicting-changed-files": "Pass only one of --diff, --changed-file paths, or --no-changed-files.",
  "empty-changed-files":
    "Pass at least one changed file, or set noChangedFiles (--no-changed-files) when the diff is empty.",
  "event-payload-unreadable": "Point --event-path at a readable regular file of at most 256 KiB.",
  "event-payload-invalid":
    "Use a UTF-8 JSON event object with GitHub field types. Push tips must be commit IDs and created, deleted, and forced must be booleans.",
  "push-deletion-unsupported":
    "A deleted ref has no new tip to plan. Supply a push that creates or updates a ref.",
  "event-payload-conflict":
    "A flag disagrees with the --event-path payload. Remove the flag or change the payload so they agree.",
  "job-not-found": "Pass --job with the exact ID of a job declared in one of the inspected workflows.",
  "matrix-requires-job": "Select the job with --job before filtering its legs with --matrix.",
  "invalid-matrix-flag": "Write each --matrix filter as axis=value.",
  "matrix-no-match": "No leg of the selected job matches every --matrix filter.",
  "invalid-assume-flag":
    "Write each --assume as needs.<job>.result=<success|failure|cancelled|skipped>, needs.<job>.outputs.<name>=<text>, or one of github.actor, github.triggering_actor, github.repository, github.repository_owner, github.head_ref, github.event.pull_request.draft, github.event.pull_request.head.repo.fork.",
  "duplicate-assumption": "Assume each path once.",
  "assume-requires-workflow":
    "Job IDs belong to one workflow: pass --workflow .github/workflows/<file>.yml with a needs assumption.",
  "assume-not-applicable": "This github fact exists only for pull_request events; remove the assumption.",
  "assume-undeclared":
    "Assume only jobs the workflow declares, and only outputs that job declares under outputs.",
  "assume-conflict":
    "The assumption contradicts the event, the workflow, or another assumption, such as a result for a job whose condition is already decided. Remove it or change it to agree.",
};
export class GithubActionsPlanError extends Schema.TaggedError<GithubActionsPlanError>()(
  "GithubActionsPlanError",
  {
    message: Schema.Literal(message),
    reason: Schema.Literals(reasons),
    remediation: Schema.String,
    /** The input name for `input-invalid`; never its value. */
    input: Schema.optionalKey(Schema.String),
    /** The option that does not apply, for `flag-not-applicable`. */
    flag: Schema.optionalKey(Schema.String),
    /** The matrix axes the selected job declares, for `matrix-no-match`. */
    axes: Schema.optionalKey(Schema.Array(Schema.String)),
    /** The assumed path an `--assume` failure is about; never its value. */
    assumption: Schema.optionalKey(Schema.String),
  },
) {}
export const planError = (
  reason: PlanErrorReason,
  details: {
    readonly input?: string;
    readonly flag?: string;
    readonly axes?: readonly string[];
    readonly assumption?: string;
  } = {},
  source?: LanguageSource,
): GithubActionsPlanError =>
  new GithubActionsPlanError({
    message,
    reason,
    remediation:
      source?.line === undefined || source.column === undefined
        ? remedies[reason]
        : `At ${source.file}:${source.line}:${source.column}. ${remedies[reason]}`,
    ...details,
  });
