import type { LanguageSource } from "../language/errors.ts";
import {
  type FilterBudget,
  FilterLimit,
  compileFilterPattern,
  orderedFilterMatch,
} from "./filter-pattern.ts";

export type EventName = "push" | "pull_request" | "workflow_dispatch" | "workflow_call" | "schedule";
export type FilterKind =
  | "branches"
  | "branches-ignore"
  | "tags"
  | "tags-ignore"
  | "paths"
  | "paths-ignore"
  | "types";
export interface EventFilter {
  readonly patterns: readonly string[];
  readonly source: LanguageSource;
}
export interface InputDefinition {
  readonly source?: LanguageSource;
  readonly type: "boolean" | "number" | "string" | "choice" | "environment";
  readonly required: boolean;
  readonly default?: string | number | boolean;
  readonly options?: readonly string[];
}
/** One declared trigger. Undeclared-by-us events (`release`, `issues`, ...) keep only their name. */
export interface EventTrigger {
  readonly name: string;
  readonly source: LanguageSource;
  readonly filters: Readonly<Partial<Record<FilterKind, EventFilter>>>;
  readonly schedules?: readonly string[];
  readonly inputs?: Readonly<Record<string, InputDefinition>>;
  readonly secrets?: Readonly<Record<string, { readonly required: boolean }>>;
}
/** A normalized event request. `changedFiles` absent means the diff is unknown. */
export interface EventRequest {
  readonly name: EventName;
  readonly ref?: string;
  readonly baseRef?: string;
  readonly activity?: string;
  readonly changedFiles?: readonly string[];
  readonly pathFilters?: "always-run";
  readonly schedule?: string;
}
export type NotMatchedReason =
  | "event-not-declared"
  | "branch-filter"
  | "branch-ignore"
  | "tag-filter"
  | "tag-ignore"
  | "ref-kind"
  | "path-filter"
  | "path-ignore"
  | "activity-filter"
  | "schedule-not-declared";
export type UndeterminedReason = "changed-files-required" | "schedule-required" | "filter-unsupported";
export type TriggerDecision =
  | {
      readonly status: "invalid";
      readonly reason: "ref-required" | "base-ref-required" | "invalid-options";
      readonly source: LanguageSource;
    }
  | { readonly status: "matched"; readonly reason: "event-matched"; readonly source: LanguageSource }
  | { readonly status: "not-matched"; readonly reason: NotMatchedReason; readonly source: LanguageSource }
  | {
      readonly status: "undetermined";
      readonly reason: UndeterminedReason;
      readonly source: LanguageSource;
      readonly remediation: string;
    };

const remediation: Record<UndeterminedReason, string> = {
  "changed-files-required":
    "This workflow filters on changed paths. Pass --changed-file <path> for each changed file, or --no-changed-files when the diff is empty.",
  "schedule-required": "Pass --schedule '<cron>' with the declared cron expression that fired.",
  "filter-unsupported":
    "This filter is empty, uses a pattern outside GitHub's documented filter syntax, or is too costly to evaluate locally, so only GitHub can decide it.",
};
class Undetermined extends Error {
  constructor(
    readonly reason: UndeterminedReason,
    readonly source: LanguageSource,
  ) {
    super(reason);
  }
}
const defaultActivities = ["opened", "synchronize", "reopened"];

// Validate only the filters the request consults; an unsupported pattern stops at that filter.
// GitHub documents no meaning for an empty list, so it is not read as "matches nothing" or as absent.
const compileFilter = (filter: EventFilter): ((value: string, budget: FilterBudget) => boolean) => {
  const compiled = filter.patterns.map(compileFilterPattern);
  const patterns = compiled.flatMap((pattern) => (pattern === undefined ? [] : [pattern]));
  if (patterns.length === 0 || patterns.length !== compiled.length || patterns.length > 128)
    throw new Undetermined("filter-unsupported", filter.source);
  return (value, budget) => {
    if (value.length > 4096) throw new Undetermined("filter-unsupported", filter.source);
    try {
      return orderedFilterMatch(patterns, value, budget);
    } catch (error) {
      if (error instanceof FilterLimit) throw new Undetermined("filter-unsupported", filter.source);
      throw error;
    }
  };
};

const notMatched = (reason: NotMatchedReason, source: LanguageSource): TriggerDecision => ({
  status: "not-matched",
  reason,
  source,
});
const refFilters = (
  trigger: EventTrigger,
  kind: "branch" | "tag",
  name: string,
  budget: FilterBudget,
): TriggerDecision | undefined => {
  const include = trigger.filters[kind === "tag" ? "tags" : "branches"];
  const ignore = trigger.filters[kind === "tag" ? "tags-ignore" : "branches-ignore"];
  if (include !== undefined && ignore !== undefined)
    throw new Undetermined("filter-unsupported", ignore.source);
  if (include === undefined && ignore === undefined) {
    // Declaring only the other ref kind's filters excludes this kind entirely.
    const other =
      trigger.filters[kind === "tag" ? "branches" : "tags"] ??
      trigger.filters[kind === "tag" ? "branches-ignore" : "tags-ignore"];
    return other === undefined ? undefined : notMatched("ref-kind", other.source);
  }
  if (include !== undefined && !compileFilter(include)(name, budget))
    return notMatched(kind === "tag" ? "tag-filter" : "branch-filter", include.source);
  if (ignore !== undefined && compileFilter(ignore)(name, budget))
    return notMatched(kind === "tag" ? "tag-ignore" : "branch-ignore", ignore.source);
  return undefined;
};
const pathFilters = (
  trigger: EventTrigger,
  changedFiles: readonly string[] | undefined,
  budget: FilterBudget,
): TriggerDecision | undefined => {
  const include = trigger.filters.paths;
  const ignore = trigger.filters["paths-ignore"];
  const consulted = include ?? ignore;
  if (consulted === undefined) return undefined;
  if (include !== undefined && ignore !== undefined)
    throw new Undetermined("filter-unsupported", ignore.source);
  // No diff can decide an empty list, so asking for changed files would not help.
  if (consulted.patterns.length === 0) throw new Undetermined("filter-unsupported", consulted.source);
  if (changedFiles === undefined) throw new Undetermined("changed-files-required", consulted.source);
  // A known-empty diff is decided without reading the patterns.
  if (changedFiles.length === 0)
    return include !== undefined
      ? notMatched("path-filter", include.source)
      : notMatched("path-ignore", consulted.source);
  const matches = compileFilter(consulted);
  if (include !== undefined && !changedFiles.some((file) => matches(file, budget)))
    return notMatched("path-filter", include.source);
  if (ignore !== undefined && changedFiles.every((file) => matches(file, budget)))
    return notMatched("path-ignore", ignore.source);
  return undefined;
};

const decide = (trigger: EventTrigger, request: EventRequest, budget: FilterBudget): TriggerDecision => {
  const matched: TriggerDecision = { status: "matched", reason: "event-matched", source: trigger.source };
  switch (request.name) {
    case "workflow_dispatch":
    case "workflow_call":
      return matched;
    case "schedule":
      if (request.schedule === undefined) throw new Undetermined("schedule-required", trigger.source);
      return trigger.schedules?.includes(request.schedule) === true
        ? matched
        : notMatched("schedule-not-declared", trigger.source);
    case "pull_request": {
      if (!request.baseRef) return { status: "invalid", reason: "base-ref-required", source: trigger.source };
      if (!request.activity) return { status: "invalid", reason: "invalid-options", source: trigger.source };
      const types = trigger.filters.types;
      if (!(types?.patterns ?? defaultActivities).includes(request.activity))
        return notMatched("activity-filter", types?.source ?? trigger.source);
      return (
        refFilters(trigger, "branch", request.baseRef, budget) ??
        pathFilters(trigger, request.changedFiles, budget) ??
        matched
      );
    }
    case "push": {
      const ref = request.ref;
      if (!ref) return { status: "invalid", reason: "ref-required", source: trigger.source };
      const tag = ref.startsWith("refs/tags/");
      const name = ref.slice(tag ? "refs/tags/".length : "refs/heads/".length);
      // Tags and pushes of more than 1,000 commits bypass only the path filters.
      return (
        refFilters(trigger, tag ? "tag" : "branch", name, budget) ??
        (tag || request.pathFilters === "always-run"
          ? undefined
          : pathFilters(trigger, request.changedFiles, budget)) ??
        matched
      );
    }
    default: {
      const exhaustive: never = request.name;
      return exhaustive;
    }
  }
};

/** Decide whether one workflow's declared triggers accept the request, and why not. */
export const selectEvent = (
  triggers: readonly EventTrigger[],
  request: EventRequest,
  workflowSource: LanguageSource,
): TriggerDecision => {
  const trigger = triggers.find((candidate) => candidate.name === request.name);
  if (trigger === undefined) return notMatched("event-not-declared", workflowSource);
  try {
    return decide(trigger, request, { remaining: 2_000_000 });
  } catch (error) {
    if (!(error instanceof Undetermined)) throw error;
    return {
      status: "undetermined",
      reason: error.reason,
      source: error.source,
      remediation: remediation[error.reason],
    };
  }
};
