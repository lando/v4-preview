import { resolve } from "node:path";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Renderer, RuntimeCwd } from "@lando/sdk/services";
import { Effect } from "effect";
import { buildPlanDocument, renderPlan } from "./plan-render.ts";
import { WorkflowPlanReport } from "./plan-schema.ts";

const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const texts = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;

export const spec = {
  id: "github-actions:plan",
  namespace: "github-actions",
  bootstrap: "minimal",
  strict: true,
  flags: {
    root: { type: "string", description: "Repository directory (defaults to invocation working directory)." },
    workflow: {
      type: "string",
      description:
        "Exact .github/workflows/<filename>.yml or .yaml path; required for workflow_dispatch and workflow_call.",
    },
    event: {
      type: "option",
      required: true,
      options: ["push", "pull_request", "workflow_dispatch", "workflow_call", "schedule"],
      description: "Event to plan for (required).",
    },
    ref: {
      type: "string",
      description: "Pushed or dispatched ref: a branch name, refs/heads/<branch>, or refs/tags/<tag>.",
    },
    "base-ref": { type: "string", description: "Target branch of the pull request." },
    activity: { type: "string", description: "Pull request activity type (default opened)." },
    "changed-file": {
      type: "string",
      multiple: true,
      description: "A path the event changed; repeat for each file.",
    },
    "no-changed-files": { type: "boolean", description: "The event changed no files." },
    diff: {
      type: "string",
      description:
        "Compare local commits to HEAD from the previous tip for a push or the merge base for a pull request.",
    },
    input: { type: "string", multiple: true, description: "Workflow input as name=value; repeatable." },
    var: { type: "string", multiple: true, description: "vars context value as name=value; repeatable." },
    schedule: { type: "string", description: "The declared cron expression that fired." },
    "event-path": { type: "string", description: "Event payload JSON file, as GitHub would deliver it." },
    job: { type: "string", description: "Show only this job ID." },
    matrix: {
      type: "string",
      multiple: true,
      description: "Show only legs whose axis equals value (axis=value); needs --job.",
    },
    assume: {
      type: "string",
      multiple: true,
      description:
        "What-if fact as path=value: needs.<job>.result, needs.<job>.outputs.<name>, or an allowed github field; repeatable.",
    },
  },
  resultSchema: WorkflowPlanReport,
  run: Effect.fnUntraced(function* (input) {
    const flags = input.flags;
    const cwd = yield* RuntimeCwd;
    const root = text(flags.root);
    const repository = root === undefined ? cwd : resolve(cwd, root);
    const eventPath = text(flags["event-path"]);
    const options = Object.fromEntries(
      Object.entries({
        root: repository,
        event: flags.event,
        workflow: text(flags.workflow),
        ref: text(flags.ref),
        baseRef: text(flags["base-ref"]),
        activity: text(flags.activity),
        changedFiles: texts(flags["changed-file"]),
        noChangedFiles: flags["no-changed-files"] === true ? true : undefined,
        inputs: texts(flags.input),
        vars: texts(flags.var),
        schedule: text(flags.schedule),
        eventPath: eventPath === undefined ? undefined : resolve(cwd, eventPath),
        job: text(flags.job),
        matrix: texts(flags.matrix),
        assume: texts(flags.assume),
      }).filter(([, value]) => value !== undefined),
    );
    const module = yield* Effect.promise(() => import("./plan.ts"));
    const diff = text(flags.diff);
    if (diff === undefined) return yield* module.planWorkflowsFromInput(options);
    // Refuse a misplaced --diff before running git; planning itself never reads git.
    const prepared = yield* module.preparePlan(options, true);
    const { readGitChanges } = yield* Effect.promise(() => import("./git-changes.ts"));
    const gitComparison = yield* readGitChanges({
      root: repository,
      base: diff,
      event: prepared.options.event === "push" ? "push" : "pull_request",
      ...(prepared.ref === undefined ? {} : { ref: prepared.ref }),
    });
    return yield* module.planPrepared(prepared, gitComparison);
  }),
  completion: () => ({ ok: true, exitCode: 0 }),
  render: Effect.fnUntraced(function* ({ result }) {
    const renderer = yield* Renderer;
    yield* renderer.output.document(buildPlanDocument(result), {
      plain: renderPlan(result),
    });
  }),
} as const satisfies ExecutableCommandSpec<WorkflowPlanReport>;
