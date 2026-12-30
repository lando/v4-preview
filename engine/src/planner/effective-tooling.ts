import type { ToolingNormalizationSource } from "@lando/landofile/tooling-normalize";
import {
  type AppPlanBase,
  CompiledToolingTask,
  ServiceName,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import { LauncherServiceFacts } from "./launchers.ts";
import type { EffectiveTooling } from "./tooling-composition.ts";
import type { EffectiveToolingResolution } from "./tooling-provenance.ts";
import { ToolingProvenance, UNKNOWN_TOOLING_ORIGIN, toolingIssueSource } from "./tooling-provenance.ts";

export {
  type EffectiveTooling,
  compileEffectiveTooling,
  connectionClientOwners,
} from "./tooling-composition.ts";
export {
  type EffectiveToolingResolution,
  type ToolingProvenance,
  resolveEffectiveTooling,
  toolingOriginAt,
} from "./tooling-provenance.ts";

const TOOLING_PLAN_KEY = "@lando/core/effective-tooling";
const ToolingPlan = Schema.Struct({
  version: Schema.Literal(2),
  tasks: Schema.Record(Schema.String, CompiledToolingTask),
  internalNames: Schema.Array(Schema.String),
  connectionClients: Schema.Record(Schema.String, ServiceName),
  provenance: ToolingProvenance,
  collisions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  launcherServices: Schema.optionalKey(LauncherServiceFacts),
}).check(
  Schema.makeFilter(
    (value) => Object.keys(value.tasks).every((name) => Object.hasOwn(value.provenance, name)),
    { expected: "provenance for every effective tooling task" },
  ),
);
// Applied plans are durable intent: read their historical shape without rewriting or replanning it.
// Derived plan caches reject the previous revision before reaching this decoder.
const LegacyAppliedToolingPlan = Schema.Struct({
  version: Schema.optionalKey(Schema.Never),
  tasks: Schema.Record(Schema.String, CompiledToolingTask),
  internalNames: Schema.Array(Schema.String),
  connectionClients: Schema.optionalKey(Schema.Record(Schema.String, ServiceName)),
  disabledSources: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export const EffectiveToolingPlan = Schema.Union([ToolingPlan, LegacyAppliedToolingPlan]);
const decodeToolingPlan = Schema.decodeUnknownSync(EffectiveToolingPlan);
const toolingPlanFor = (plan: AppPlanBase) => {
  const value = plan.extensions[TOOLING_PLAN_KEY];
  return value === undefined ? undefined : decodeToolingPlan(value);
};
const provenanceForPlan = (plan: AppPlanBase): ToolingProvenance => {
  const value = toolingPlanFor(plan);
  return value?.version === 2 ? value.provenance : {};
};

/** Effective tasks with the provenance and internal names recorded beside them. */
export interface ToolingTaskSet {
  readonly tasks: EffectiveTooling;
  readonly collisions?: Readonly<Record<string, readonly string[]>>;
  readonly provenance: ToolingProvenance;
  readonly internalNames: readonly string[];
}

/** The tooling task set a plan recorded, decoded once. */
export const toolingTaskSetForPlan = (plan: AppPlanBase): ToolingTaskSet => {
  const value = toolingPlanFor(plan);
  return {
    tasks: value?.tasks ?? {},
    ...(value?.version === 2 && value.collisions !== undefined ? { collisions: value.collisions } : {}),
    provenance: value?.version === 2 ? value.provenance : {},
    internalNames: value?.internalNames ?? [],
  };
};

export const toolingSourceResolverForResolution = (
  resolution: { readonly tasks: EffectiveTooling; readonly provenance: ToolingProvenance },
  sourcePath: string,
) => {
  return (name: string): ToolingNormalizationSource => {
    const source = toolingIssueSource(
      resolution.provenance,
      name,
      resolution.tasks[name]?.disabled === true ? ["disabled"] : [],
    );
    return {
      path: source !== undefined && "file" in source ? source.file : sourcePath,
      locate: (path) => toolingIssueSource(resolution.provenance, name, path.slice(2)),
    };
  };
};

/** Capture the extension once for a batch of normalization and source lookups. */
export const toolingSourceResolverForPlan = (plan: AppPlanBase) =>
  toolingSourceResolverForResolution(toolingTaskSetForPlan(plan), plan.metadata.source);

export const connectionClientsForPlan = (plan: AppPlanBase): Readonly<Record<string, ServiceName>> =>
  toolingPlanFor(plan)?.connectionClients ?? {};

export const launcherServicesForPlan = (plan: AppPlanBase): LauncherServiceFacts => {
  const tooling = toolingPlanFor(plan);
  return tooling?.version === 2 ? (tooling.launcherServices ?? {}) : {};
};

export interface ToolingPlanOptions {
  readonly collisions?: ToolingTaskSet["collisions"];
  readonly connectionClients?: Readonly<Record<string, ServiceName>>;
  readonly provenance?: ToolingProvenance;
  readonly internalNames?: readonly string[];
  readonly launcherServices?: LauncherServiceFacts;
}

export const attachEffectiveTooling = <Plan extends AppPlanBase>(
  plan: Plan,
  tooling: EffectiveTooling,
  options: ToolingPlanOptions = {},
): Plan => ({
  ...plan,
  extensions: {
    ...plan.extensions,
    [TOOLING_PLAN_KEY]: {
      version: 2,
      tasks: tooling,
      ...(options.collisions && Object.keys(options.collisions).length > 0
        ? { collisions: options.collisions }
        : {}),
      internalNames: [...(options.internalNames ?? [])],
      connectionClients: options.connectionClients ?? {},
      ...(options.launcherServices === undefined ? {} : { launcherServices: options.launcherServices }),
      provenance: Object.fromEntries(
        Object.keys(tooling).map((name) => [
          name,
          options.provenance?.[name] ?? { origin: UNKNOWN_TOOLING_ORIGIN, overrides: [] },
        ]),
      ),
    },
  },
});

export const effectiveToolingForPlan = (plan: AppPlanBase): EffectiveTooling | undefined =>
  toolingPlanFor(plan)?.tasks;

export const attachResolutionTooling = <Plan extends AppPlanBase>(
  plan: Plan,
  resolution: EffectiveToolingResolution,
): Plan => attachEffectiveTooling(plan, resolution.tasks, resolution);

/** Tooling task ids Lando generated rather than the author declaring them. */
export const internalToolingNamesForPlan = (plan: AppPlanBase): readonly string[] =>
  toolingPlanFor(plan)?.internalNames ?? [];

export const toolingIssueSourceForPlan = (
  plan: AppPlanBase,
  name: string,
  relativePath: ValidationIssuePath,
) => toolingIssueSource(provenanceForPlan(plan), name, relativePath);

/** Recorded metadata is overall invocation context, not proof of an authored issue location. */
export const toolingSourcePathForPlan = (plan: AppPlanBase, name: string): string => {
  const value = toolingPlanFor(plan);
  const source = toolingIssueSource(
    value?.version === 2 ? value.provenance : {},
    name,
    value?.tasks[name]?.disabled === true ? ["disabled"] : [],
  );
  return source !== undefined && "file" in source ? source.file : plan.metadata.source;
};
