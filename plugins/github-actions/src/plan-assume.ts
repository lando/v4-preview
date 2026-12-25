import { isMapping } from "@actions/workflow-parser";
import { Effect, Predicate } from "effect";
import { type JsonData, type NeedFacts, type Status, isStatus } from "./contexts/index.ts";
import type { EventName } from "./events/index.ts";
import type { ParsedWorkflowLanguage } from "./language/parse.ts";
import { type GithubActionsPlanError, planError } from "./plan-errors.ts";
import { type JsonValue, parseJson } from "./plan-payload.ts";
import type { JobAssumptions, JobIntent } from "./planning/intent.ts";
import { jobMapping } from "./planning/job-fields.ts";

/** One explicit what-if fact for a context the event cannot supply. */
export type Assumption =
  | { readonly kind: "result"; readonly path: string; readonly job: string; readonly result: Status }
  | {
      readonly kind: "output";
      readonly path: string;
      readonly job: string;
      readonly output: string;
      readonly value: string;
    }
  | {
      readonly kind: "github";
      readonly path: string;
      readonly keys: readonly string[];
      readonly value: JsonValue;
    };

// Non-sensitive run facts that conditions commonly test and that no simulated event
// carries: who triggered the run, which repository runs it (fork guards), and the pull
// request's draft, head branch, and fork state. Tokens and secrets are never assumable.
const githubFacts: ReadonlyMap<string, "any" | "pull_request"> = new Map([
  ["actor", "any"],
  ["triggering_actor", "any"],
  ["repository", "any"],
  ["repository_owner", "any"],
  ["head_ref", "pull_request"],
  ["event.pull_request.draft", "pull_request"],
  ["event.pull_request.head.repo.fork", "pull_request"],
]);
const name = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const fail = (reason: Parameters<typeof planError>[0], path: string) =>
  Effect.fail(planError(reason, { assumption: path }));

const parse = (
  text: string,
  context: { readonly event: EventName; readonly workflow: boolean },
): Effect.Effect<Assumption, GithubActionsPlanError> => {
  const split = text.indexOf("=");
  const path = split < 1 ? text : text.slice(0, split);
  const value = text.slice(split + 1);
  const keys = path.split(".");
  if (split < 1 || !keys.every((key) => name.test(key))) return fail("invalid-assume-flag", path);
  const [root, job, field, output, ...rest] = keys.map((key) => key.toLowerCase());
  if (root === "needs" && job !== undefined && keys[1] !== undefined) {
    if (!context.workflow) return fail("assume-requires-workflow", path);
    if (field === "result" && output === undefined)
      return isStatus(value)
        ? Effect.succeed({ kind: "result", path, job: keys[1], result: value })
        : fail("invalid-assume-flag", path);
    if (field === "outputs" && keys[3] !== undefined && rest.length === 0)
      return Effect.succeed({ kind: "output", path, job: keys[1], output: keys[3], value });
    return fail("invalid-assume-flag", path);
  }
  const fact = root === "github" ? githubFacts.get(keys.slice(1).join(".").toLowerCase()) : undefined;
  if (fact === undefined) return fail("invalid-assume-flag", path);
  if (fact === "pull_request" && context.event !== "pull_request") return fail("assume-not-applicable", path);
  return Effect.succeed({
    kind: "github",
    path,
    keys: keys.slice(1).map((key) => key.toLowerCase()),
    value: parseJson(value, { valueBytes: 16 * 1024, valueNodes: 1000 }),
  });
};

/** Admit `--assume path=value` facts: each path once, `needs` paths only with one workflow. */
export const admitAssumptions = Effect.fnUntraced(function* (
  values: readonly string[],
  context: { readonly event: EventName; readonly workflow: boolean },
) {
  const assumptions: Assumption[] = [];
  const seen = new Set<string>();
  for (const text of values) {
    const assumption = yield* parse(text, context);
    if (seen.has(assumption.path.toLowerCase())) return yield* fail("duplicate-assumption", assumption.path);
    seen.add(assumption.path.toLowerCase());
    assumptions.push(assumption);
  }
  for (const assumption of assumptions)
    if (
      assumption.kind === "output" &&
      assumptions.some(
        (other) =>
          other.kind === "result" &&
          other.result === "skipped" &&
          other.job.toLowerCase() === assumption.job.toLowerCase(),
      )
    )
      return yield* fail("assume-conflict", assumption.path);
  return assumptions;
});

const same = (left: JsonData | undefined, right: JsonValue): boolean =>
  JSON.stringify(left) === JSON.stringify(right);
/** Merge assumed `github` facts; one the event already supplies must agree with it. */
export const assumeGithub = Effect.fnUntraced(function* (
  github: Readonly<Record<string, JsonData>>,
  assumptions: readonly Assumption[],
) {
  const merged: Record<string, JsonData> = structuredClone(github);
  for (const assumption of assumptions) {
    if (assumption.kind !== "github") continue;
    let target: Record<string, JsonData> = merged;
    for (const [index, key] of assumption.keys.entries()) {
      const existing = target[key];
      if (index === assumption.keys.length - 1) {
        if (existing !== undefined && !same(existing, assumption.value))
          return yield* fail("assume-conflict", assumption.path);
        target[key] = assumption.value;
      } else if (existing === undefined) {
        const created: Record<string, JsonData> = {};
        target[key] = created;
        target = created;
      } else if (Predicate.isObject(existing) && !Array.isArray(existing)) {
        const copy: Record<string, JsonData> = { ...existing };
        target[key] = copy;
        target = copy;
      } else return yield* fail("assume-conflict", assumption.path);
    }
  }
  return merged;
});

/** Resolve assumed job facts against the workflow's declared jobs and outputs. */
export const assumeJobs = Effect.fnUntraced(function* (
  parsed: ParsedWorkflowLanguage,
  assumptions: readonly Assumption[],
) {
  const jobs = new Map<string, { result?: Status; outputs: Record<string, string> }>();
  for (const assumption of assumptions) {
    if (assumption.kind === "github") continue;
    const id = parsed.workflow.jobs
      .map((job) => job.id.value)
      .find((candidate) => candidate.toLowerCase() === assumption.job.toLowerCase());
    if (id === undefined) return yield* fail("assume-undeclared", assumption.path);
    // Output names are authored YAML keys, so they index an object without a prototype.
    const outputs: Record<string, string> = Object.create(null);
    const entry = jobs.get(id) ?? { outputs };
    jobs.set(id, entry);
    if (assumption.kind === "result") {
      entry.result = assumption.result;
      continue;
    }
    const declared = jobMapping(parsed.token, id)?.find("outputs");
    const output =
      declared !== undefined && isMapping(declared)
        ? [...declared]
            .map((pair) => pair.key.toString())
            .find((candidate) => candidate.toLowerCase() === assumption.output.toLowerCase())
        : undefined;
    if (output === undefined) return yield* fail("assume-undeclared", assumption.path);
    entry.outputs[output] = assumption.value;
  }
  const facts = new Map<string, NeedFacts>();
  for (const [id, { result, outputs }] of jobs)
    facts.set(id, {
      ...(result === undefined ? {} : { result }),
      outputs: { values: outputs, complete: result === "skipped" },
    });
  return facts satisfies JobAssumptions;
});

/** Refuse an assumed end the analysis already decided otherwise: a skipped job, or one that runs. */
export const checkAssumedJobs = (
  intents: readonly JobIntent[],
  assumptions: readonly Assumption[],
): Effect.Effect<void, GithubActionsPlanError> => {
  for (const assumption of assumptions) {
    if (assumption.kind === "github") continue;
    const intent = intents.find(
      (candidate) => candidate.job.id.value.toLowerCase() === assumption.job.toLowerCase(),
    );
    const status = intent?.condition.status;
    const contradicts =
      status === "never"
        ? assumption.kind === "output" || assumption.result !== "skipped"
        : status === "always" && assumption.kind === "result" && assumption.result === "skipped";
    if (contradicts) return fail("assume-conflict", assumption.path);
  }
  return Effect.void;
};
