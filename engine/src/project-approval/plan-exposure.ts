import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { sitesUnder } from "@lando/landofile/compiled-sites";
import {
  type EventHostSite,
  type ResolvedEventStep,
  eventStepHostSites,
  isInactiveEventStep,
  projectScriptId,
} from "@lando/landofile/host-code";
import { provenanceOf } from "@lando/landofile/provenance";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { valueOriginAt } from "@lando/sdk/landofile";
import {
  AppLifecycleEventName,
  type AppPlan,
  type AppRef,
  type CurrentExecutableAppPlan,
  type LoadScopedLandofile,
} from "@lando/sdk/schema";
import type { AppPlanPurpose } from "@lando/sdk/services";
import { Effect } from "effect";
import { effectiveToolingForPlan, toolingSourceResolverForPlan } from "../planner/effective-tooling.ts";
import type { KnownEventSetResolution } from "../planner/event-set.ts";
import { invocationAuthorityForPlan, shownSitesForPlan } from "../planner/invocation-authority.ts";
import { installedPluginCommands } from "../plugins/contribution-graph.ts";
import { type ApprovalGrant, ProjectApprovals, missingProjectApproval } from "./authorize.ts";
import {
  recheckProjectExposure,
  rememberProjectExposure,
  requireProjectExposures,
  reviewedInput,
} from "./exposure.ts";
import type { ExposureInput } from "./exposure-facts.ts";
import { retainGeneratedGlobalDefaults } from "./global-defaults.ts";
import { type HostCode, eventGrant, taskGrant } from "./host-code.ts";
import { findOutsideFiles } from "./outside-files.ts";
import { ScratchForkApproval } from "./scratch-fork.ts";
import { reviewProjectScript } from "./scripts.ts";

/**
 * The host code of a plan. `step` is one that is about to run, with its templates filled in, so that the
 * paths it names are looked up too. Every link is followed now, so ask again when a step starts.
 */
export const planHostCode = Effect.fnUntraced(function* (plan: AppPlan, step?: ResolvedEventStep) {
  const appRoot = String(plan.root);
  const events = Object.fromEntries(
    Object.entries(plan.events ?? {}).map(([name, steps]) => [
      name,
      steps.flatMap(({ source, sourceIndex: index, step }) =>
        source === "project" ? [{ index, step }] : [],
      ),
    ]),
  );
  const steps = Object.values(events).flatMap((declared) => declared.map((entry) => entry.step));
  // A step that runs a command of its own reaches no script, so a broken script can't get in its way.
  const paths = steps.some((entry) => typeof entry !== "string" && ("task" in entry || "command" in entry))
    ? yield* bunShellScriptPaths(appRoot).pipe(
        mapFailures(
          ({ message, remediation, path }) =>
            new HostApprovalRequiredError({
              appRoot,
              items: [{ kind: "plan-exposure", file: path, path: [] }],
              message,
              remediation,
            }),
        ),
      )
    : [];
  const scripts = new Map(
    paths.flatMap(({ absolutePath, relativePath }) => {
      const id = projectScriptId(absolutePath);
      return id === undefined ? [] : [[id, { file: absolutePath, relativePath }] as const];
    }),
  );
  const pluginCommands = yield* installedPluginCommands;
  const taskSource = toolingSourceResolverForPlan(plan);
  const declared = reviewedInput(plan)?.landofile;
  const provenance = declared === undefined ? undefined : provenanceOf(declared);
  const code: HostCode = {
    targets: {
      tasks: effectiveToolingForPlan(plan) ?? {},
      events,
      sites: invocationAuthorityForPlan(plan)?.sites ?? [],
      outsideFiles: yield* findOutsideFiles(appRoot, [step, ...steps]),
      isScript: (id) => scripts.has(id),
      // Without the plugin list, a command nobody else claims may be one of theirs.
      isPluginCommand: (id) => pluginCommands?.has(id) ?? true,
    },
    shownSites: shownSitesForPlan(plan),
    locate: (path) => {
      const task = path[0] === "tooling" ? taskSource(String(path[1])) : undefined;
      const origin =
        task === undefined
          ? provenance && valueOriginAt(provenance.origins, path).source
          : task.locate?.(path);
      return {
        file: (origin && "file" in origin ? origin.file : undefined) ?? task?.path ?? plan.metadata.source,
        path: origin?.path ?? path,
      };
    },
  };
  const { targets } = code;
  const authored = (event: string, index: number) =>
    events[event]?.find((entry) => entry.index === index)?.step;
  /**
   * The approvals a step needs to reach `sites`: its own, for the text its author wrote, and one for each
   * task, hook and script there.
   */
  const stepGrant = Effect.fnUntraced(function* (
    event: string,
    index: number,
    sites: readonly EventHostSite[],
  ) {
    const step = authored(event, index);
    if (step === undefined)
      return yield* missingProjectApproval(appRoot, [
        { kind: "plan-exposure", ...code.locate(["events", event, index]) },
      ]);
    const covers = yield* Effect.forEach(
      sites,
      (site): Effect.Effect<ApprovalGrant | undefined, HostApprovalRequiredError> => {
        switch (site.kind) {
          case "task": {
            const task = targets.tasks[site.name];
            return Effect.succeed(task && taskGrant(code, site.name, task));
          }
          case "event":
            return Effect.succeed(eventGrant(code, site.event, site.index, site.step));
          case "script": {
            const script = scripts.get(site.id);
            return script === undefined
              ? Effect.succeed(undefined)
              : reviewProjectScript(appRoot, script.file, script.relativePath);
          }
          case "step":
          case "file":
            return Effect.succeed(undefined);
          default:
            return site satisfies never;
        }
      },
    );
    return {
      ...eventGrant(code, event, index, step),
      covers: covers.filter((grant) => grant !== undefined),
    } satisfies ApprovalGrant;
  });
  return { targets, authored, stepGrant };
});

/** What the project steps of `events` need, in the order they are written. */
export const eventStepGrants = Effect.fnUntraced(function* (
  plan: AppPlan,
  events: readonly AppLifecycleEventName[],
) {
  const steps = events.flatMap((event) =>
    (plan.events?.[event] ?? []).flatMap(({ source, sourceIndex: index, step }) =>
      source === "project" && typeof step !== "string" && !isInactiveEventStep(step)
        ? [{ event, index, step }]
        : [],
    ),
  );
  // Most apps have no such step, so they never wait for a look at the disk.
  if (!steps.some(({ step }) => "task" in step || "command" in step || "service" in step)) return [];
  const { targets, stepGrant } = yield* planHostCode(plan);
  const grants = yield* Effect.forEach(steps, ({ event, index, step }) => {
    const own = sitesUnder(targets.sites ?? [], ["events", event, index]);
    const sites = eventStepHostSites(step, targets, own);
    return sites.length === 0 ? Effect.succeed(undefined) : stepGrant(event, index, sites);
  });
  return grants.filter((grant) => grant !== undefined);
});

export const planExposureGate = Effect.fnUntraced(function* (
  input: {
    readonly landofile: LoadScopedLandofile;
    readonly kind?: AppRef["kind"];
    readonly mode?: "validate";
    readonly purpose: AppPlanPurpose;
    readonly scratchOwner?: ExposureInput["scratchOwner"];
  },
  {
    landofile,
    provenance,
    globalConfig,
  }: Pick<KnownEventSetResolution, "landofile" | "provenance" | "globalConfig">,
) {
  if (input.mode === "validate") return (_plan: CurrentExecutableAppPlan) => Effect.void;
  const create = input.purpose === "create";
  const fork = input.kind === "scratch" ? yield* ScratchForkApproval : undefined;
  // A full fork is checked once its mounts outside the copied workspace are dropped.
  const defer = fork?.full === true;
  const ask = create && !defer && (yield* ProjectApprovals) !== undefined;
  const compiled = retainGeneratedGlobalDefaults(input.landofile, {
    ...input.landofile,
    document: landofile,
    provenance,
  });
  return Effect.fnUntraced(function* (plan: CurrentExecutableAppPlan) {
    const inputs = {
      landofile: compiled,
      plan,
      ...(input.scratchOwner === undefined ? {} : { scratchOwner: input.scratchOwner }),
      ...(globalConfig === undefined ? {} : { globalConfig }),
      ...(fork === undefined ? {} : { fork }),
    };
    rememberProjectExposure(plan, inputs);
    if (ask) {
      // Every step that `stop` or `destroy` runs is asked about now too, so they rarely have to.
      const steps =
        (input.kind ?? "user") === "user" ? yield* eventStepGrants(plan, AppLifecycleEventName.literals) : [];
      yield* requireProjectExposures(inputs, "ask", steps);
    }
    if (!ask && create && input.kind === "global") yield* recheckProjectExposure(plan);
  });
});
