import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { sitesUnder } from "@lando/landofile/compiled-sites";
import {
  type EventHostSite,
  type ResolvedEventStep,
  eventStepHostSites,
  isInactiveEventStep,
  isTemplated,
  projectScriptId,
  valuesOfItems,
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
  type LandofileEventName,
  type LoadScopedLandofile,
} from "@lando/sdk/schema";
import type { AppPlanPurpose } from "@lando/sdk/services";
import { Effect } from "effect";
import { effectiveToolingForPlan, toolingSourceResolverForPlan } from "../planner/effective-tooling.ts";
import type { ReadEnvFile } from "../planner/env-files.ts";
import { eventHasData } from "../planner/event-names.ts";
import type { KnownEventSetResolution } from "../planner/event-set.ts";
import { invocationAuthorityForPlan, shownSitesForPlan } from "../planner/invocation-authority.ts";
import { planUsesEphemeralSteps } from "../planner/resource-capabilities.ts";
import { installedPluginCommands } from "../plugins/contribution-graph.ts";
import {
  type ApprovalGrant,
  ProjectApprovals,
  missingProjectApproval,
  requireApprovals,
} from "./authorize.ts";
import {
  recheckProjectExposure,
  rememberProjectExposure,
  requireProjectExposures,
  reviewedInput,
} from "./exposure.ts";
import type { ExposureInput } from "./exposure-facts.ts";
import { retainGeneratedGlobalDefaults } from "./global-defaults.ts";
import { type HostCode, eventGrant, projectRequest, taskGrant } from "./host-code.ts";
import { locateEnvFiles } from "./input-exposure.ts";
import { findOutsideFiles } from "./outside-files.ts";
import { CurrentScratchApproval } from "./scratch-approval.ts";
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
  // A step that runs a command of its own reaches no script, so a broken script can't get in its way.
  const paths = Object.values(plan.events ?? {})
    .flat()
    .some(({ step }) => typeof step !== "string" && ("task" in step || "lando" in step))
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
      outsideFiles: yield* findOutsideFiles(appRoot, [
        step,
        ...Object.values(events).flatMap((steps) => steps.map((entry) => entry.step)),
      ]),
      hasData: eventHasData,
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
  /** The approvals of the tasks, hooks and scripts at `sites`. */
  const reached = Effect.fnUntraced(function* (sites: readonly EventHostSite[]) {
    const grants = yield* Effect.forEach(
      sites,
      (site): Effect.Effect<ApprovalGrant | undefined, HostApprovalRequiredError> => {
        switch (site.kind) {
          case "task": {
            const task = targets.tasks[site.name];
            return Effect.succeed(task && taskGrant(code, site.name, task));
          }
          case "event":
            return Effect.succeed(eventGrant(code, site.event, site.index, site.step, { reached: true }));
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
    return grants.filter((grant) => grant !== undefined);
  });
  /** The approval of a step that reaches `sites`, for the text its author wrote. */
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
    return {
      ...eventGrant(code, event, index, step),
      covers: yield* reached(sites),
    } satisfies ApprovalGrant;
  });
  return { targets, authored, reached, stepGrant };
});

/** What the steps of `events` need, in the order they are written. */
export const eventStepGrants = Effect.fnUntraced(function* (
  plan: AppPlan,
  events: readonly LandofileEventName[],
) {
  const steps = events.flatMap((event) =>
    (plan.events?.[event] ?? []).flatMap(({ source, sourceIndex: index, step }) =>
      typeof step === "string" || isInactiveEventStep(step) ? [] : [{ source, event, index, step }],
    ),
  );
  // Most apps have no such step, so they never wait for a look at the disk.
  if (!steps.some(({ step }) => "task" in step || "lando" in step || "service" in step)) return [];
  const { targets, reached, stepGrant } = yield* planHostCode(plan);
  const grants = yield* Effect.forEach(steps, ({ source, event, index, step }) => {
    // A step from the user's own config needs no approval, but the project's task it runs does.
    if (source === "host") return reached(eventStepHostSites(step, targets, ["hostEvents", event, index]));
    const sites = eventStepHostSites(step, targets, ["events", event, index]);
    return sites.length === 0
      ? Effect.succeed([])
      : Effect.map(stepGrant(event, index, sites), (grant) => [grant]);
  });
  return grants.flat();
});

/** Lando's own commands that plan the app to create it. */
const CREATE_COMMANDS: ReadonlySet<string> = new Set([
  "app:cache:refresh",
  "app:rebuild",
  "app:restart",
  "app:start",
  "app:storage:reset",
]);

/** The events that a stop runs. */
export const STOP_EVENTS = ["pre-init", "post-init", "pre-stop", "post-stop"] as const;
const DESTROY_EVENTS = [...STOP_EVENTS, "pre-destroy", "post-destroy"] as const;

/**
 * Whether a step of `events`, or of the events that it fires, may run one of those commands. When none does,
 * `seen` ends up with every event that the steps reach.
 */
const mayCreate = (plan: AppPlan, events: readonly LandofileEventName[], seen: Set<string>): boolean =>
  events.some((event) => {
    if (seen.has(event)) return false;
    seen.add(event);
    return (plan.events?.[event] ?? []).some(({ source, sourceIndex, step }) => {
      if (typeof step === "string" || step.lando === undefined || isInactiveEventStep(step)) return false;
      const sites = invocationAuthorityForPlan(plan)?.sites ?? [];
      const own = sitesUnder(sites, [source === "host" ? "hostEvents" : "events", event, sourceIndex]);
      const commands = isTemplated(step.lando)
        ? valuesOfItems(step, "lando", own, eventHasData(event))
        : [step.lando];
      // A name that only the run knows may be any of them.
      if (commands === undefined) return true;
      return commands.some((command) => {
        if (CREATE_COMMANDS.has(command)) return true;
        const task = command.replace(/^app:/u, "");
        const fires =
          command === "app:stop"
            ? STOP_EVENTS
            : command === "app:destroy"
              ? DESTROY_EVENTS
              : [`pre-${task}` as const, `post-${task}` as const];
        return mayCreate(plan, fires, seen);
      });
    });
  });

/**
 * What a command needs before it fires `events`. A step can't ask, so this includes what a stop needs when
 * one stops the app itself, and all that a start needs when one creates it. `exposes` is what the project
 * exposes, when a step uses it.
 */
export const firedEventNeeds = Effect.fnUntraced(function* (
  plan: AppPlan,
  events: readonly LandofileEventName[],
) {
  const seen = new Set<string>();
  const creates = mayCreate(plan, events, seen);
  const lifecycle = AppLifecycleEventName.literals.filter((event) => creates || seen.has(event));
  const fired = [...new Set([...events, ...lifecycle])];
  // A step in a container of its own gives that container all that the service may use.
  const uses =
    creates ||
    planUsesEphemeralSteps(
      Object.fromEntries(Object.entries(plan.events ?? {}).filter(([event]) => seen.has(event))),
    );
  return {
    steps: yield* eventStepGrants(plan, fired),
    exposes: uses ? reviewedInput(plan) : undefined,
  };
});

export const requireFiredEvents = Effect.fnUntraced(function* (
  plan: AppPlan,
  { exposes }: Pick<Effect.Success<ReturnType<typeof firedEventNeeds>>, "exposes">,
  grants: readonly ApprovalGrant[],
) {
  if (exposes !== undefined) return yield* requireProjectExposures({ ...exposes, plan }, "ask", grants);
  if (grants.length > 0) yield* requireApprovals(yield* projectRequest(String(plan.root), grants), "ask");
});

/**
 * Ask about the steps of `events`, before a command that runs them changes anything. After a "no" the
 * command goes on until it reaches a step that is not approved, and that step refuses to run.
 */
export const askAboutEventSteps = Effect.fnUntraced(
  function* (plan: AppPlan, events: readonly LandofileEventName[]) {
    const needs = yield* firedEventNeeds(plan, events);
    yield* requireFiredEvents(plan, needs, needs.steps);
  },
  Effect.catch(() => Effect.void),
);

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
  readEnvFiles: readonly ReadEnvFile[],
) {
  if (input.mode === "validate") return (_plan: CurrentExecutableAppPlan) => Effect.void;
  const create = input.purpose === "create";
  const scratch = input.kind === "scratch" ? yield* CurrentScratchApproval : undefined;
  // A full fork is checked once its mounts outside the copied workspace are dropped.
  const defer = scratch?.full === true;
  const ask = create && !defer && (yield* ProjectApprovals) !== undefined;
  const compiled = retainGeneratedGlobalDefaults(input.landofile, {
    ...input.landofile,
    document: landofile,
    provenance,
  });
  const envFiles = yield* locateEnvFiles(readEnvFiles);
  return Effect.fnUntraced(function* (plan: CurrentExecutableAppPlan) {
    const inputs = {
      landofile: compiled,
      plan,
      envFiles,
      ...(input.scratchOwner === undefined ? {} : { scratchOwner: input.scratchOwner }),
      ...(globalConfig === undefined ? {} : { globalConfig }),
      ...(scratch === undefined ? {} : { scratch }),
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
