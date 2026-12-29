import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalText, PendingApproval } from "@lando/landofile/approval-text";
import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { type InvocationProgram, sitesUnder } from "@lando/landofile/compiled-sites";
import {
  type EventHostTargets,
  type OutsideFiles,
  eventHostPaths,
  eventPathKey,
  eventStepHostReach,
  isInactiveEventStep,
  isTemplated,
  projectHostCode,
  toolingHostSites,
} from "@lando/landofile/host-code";
import {
  eventEntryDetail,
  eventStepDetail,
  reachedHostCode,
  taskOfHook,
  toolingEntryDetail,
  toolingSiteDetail,
} from "@lando/landofile/host-code-text";
import { type AuthoredDocument, provenanceOf } from "@lando/landofile/provenance";
import { landofileValidationError } from "@lando/landofile/validation";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { valueOriginAt } from "@lando/sdk/landofile";
import type {
  EventStep,
  LoadScopedLandofile,
  ToolingTaskShape,
  ValidationIssuePath,
} from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { eventHasData } from "../planner/event-names.ts";
import { type HostCodeDocument, resolveHostCode } from "../planner/planned-host-code.ts";
import { installedPluginCommands } from "../plugins/contribution-graph.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import {
  type ApprovalGrant,
  type ApprovalRequest,
  projectRootChanged,
  requireProjectApprovals,
} from "./authorize.ts";
import { admitProjectExposures } from "./exposure.ts";
import { retainGeneratedGlobalDefaults } from "./global-defaults.ts";
import { reportApprovals } from "./masking.ts";
import {
  type OutsideApproval,
  describeOutsideFile,
  findOutsideFiles,
  literalTargets,
  outsideApproval,
} from "./outside-files.ts";
import { reviewProjectScript } from "./scripts.ts";
import { coveredContentDigest } from "./store.ts";

export type HostCodeLocation = { readonly file: string; readonly path: ValidationIssuePath };
export type LocateHostCode = (path: ValidationIssuePath) => HostCodeLocation;

/** A project's tooling and events, with all that their approvals depend on. */
export interface HostCode {
  readonly targets: EventHostTargets;
  /** For text only, with the values that came from the user's environment. */
  readonly shownSites: InvocationProgram;
  readonly locate: LocateHostCode;
}

/**
 * The values planning froze into expressions that wait for a run, as an approval covers them. The text
 * alone would let a changed project value run something else without a new question. `env` is the user's
 * own environment, and a secret is only a reference here.
 */
const coveredCaptures = (sites: InvocationProgram) => {
  const covered = sites.flatMap(({ path, captures }) => {
    const kept = Object.entries(captures).filter(
      ([key]) => !key.startsWith('["env",') && !key.startsWith('["secrets",'),
    );
    return kept.length === 0 ? [] : [{ path, captures: Object.fromEntries(kept) }];
  });
  if (covered.length === 0) return [];
  const byPath = (site: (typeof covered)[number]) => JSON.stringify(site.path);
  return [covered.sort((left, right) => (byPath(left) < byPath(right) ? -1 : 1))];
};

const toolingContent = (
  name: string,
  task: unknown,
  sites: InvocationProgram,
): Pick<ApprovalGrant, "scope" | "digests"> => ({
  scope: `tooling:${name}`,
  digests: [coveredContentDigest("tooling", [name, task, ...coveredCaptures(sites)])],
});

/**
 * What a grant for one tooling task covers. `sites` are the task's own, relative to it. `shownSites` are
 * those plus the values that came from the user's environment, for text only: they are never covered.
 */
export interface ToolingGrantInput {
  readonly name: string;
  readonly task: ToolingTaskShape;
  readonly sites: InvocationProgram;
  readonly shownSites: InvocationProgram;
  readonly locate: LocateHostCode;
}

/** `force` covers a task known to have reached the host, even when it is disabled or lists no site. */
export const toolingGrant = (
  { name, task, sites, shownSites, locate }: ToolingGrantInput,
  force: boolean,
): ApprovalGrant | undefined => {
  const root = ["tooling", name];
  if (task.disabled === true && !force) return undefined;
  const items = toolingHostSites(task).map(
    (site): PendingApproval => ({
      kind: site.kind,
      ...locate([...root, ...(site.kind === "tooling-var" ? site.command : site.path)]),
      describe: (text) => toolingSiteDetail(text, name, task, site, shownSites),
    }),
  );
  if (force && items.length === 0)
    items.push({
      kind: "tooling-command",
      ...locate(root),
      describe: (text) => toolingEntryDetail(text, name, task),
    });
  const isVar = ({ kind }: PendingApproval) => kind === "tooling-var";
  // A variable's command runs before the task's own.
  const [first, ...rest] = [...items.filter(isVar), ...items.filter((item) => !isVar(item))];
  return first === undefined ? undefined : { ...toolingContent(name, task, sites), items: [first, ...rest] };
};

/** The approval of one task as the project declares it, when it reaches the host. */
export const taskGrant = ({ targets, shownSites, locate }: HostCode, name: string, task: ToolingTaskShape) =>
  toolingGrant(
    {
      name,
      task,
      sites: sitesUnder(targets.sites ?? [], ["tooling", name]),
      shownSites: sitesUnder(shownSites, ["tooling", name]),
      locate,
    },
    false,
  );

/**
 * The approval of one authored event step. A file outside the project or an app folder that the step names
 * literally is part of what is approved, so a link that points somewhere else needs a new approval.
 * `declared` is the step as it is written, when it is not a valid one. `reached` is set for a hook that is
 * asked about because a `lando:` step runs its task.
 */
export const eventGrant = (
  { targets, shownSites, locate }: HostCode,
  event: string,
  index: number,
  step: EventStep | undefined,
  { declared = step, reached = false }: { readonly declared?: unknown; readonly reached?: boolean } = {},
): ApprovalGrant => {
  const at = ["events", event, index] as const;
  const outside = stepOutsidePaths(declared, targets.outsideFiles);
  const outsideLines = (text: ApprovalText, named: EventStep) =>
    stepOutsidePaths(named, targets.outsideFiles).map(
      ({ path, leadsTo }) => `  ${describeOutsideFile(path, leadsTo, text.quoted)}`,
    );
  const [first, ...rest] = outside;
  return {
    // Without its place in the list, so that adding or moving a step does not ask about the others.
    scope: `event:${event}`,
    digests: [
      coveredContentDigest("event-command", [
        event,
        declared,
        ...literalTargets(declared, targets.outsideFiles).map((place) => place.outside),
        ...coveredCaptures(sitesUnder(targets.sites ?? [], at)),
      ]),
    ],
    items: [
      {
        kind: "event-command",
        ...locate(at),
        describe: (text) =>
          step === undefined
            ? eventEntryDetail(text, event, declared)
            : eventStepDetail(
                text,
                event,
                step,
                sitesUnder(shownSites, at),
                outsideLines(text, step),
                reachedHostCode(
                  step,
                  targets,
                  shownSites,
                  at,
                  outsideLines,
                  reached ? taskOfHook(event) : undefined,
                ),
                reached ? "app" : "caller",
              ),
        ...(first === undefined ? {} : { outside: [first, ...rest] }),
      },
    ],
  };
};

/** The paths outside the project that a step names, or may name once an expression has a value. */
const stepOutsidePaths = (step: unknown, outsideFiles: OutsideFiles): readonly OutsideApproval[] =>
  eventHostPaths(step).flatMap((named) =>
    isTemplated(named.path)
      ? [{ path: named.path, leadsTo: { kind: "decided-at-run" as const } }]
      : outsideApproval(named.path, outsideFiles.get(eventPathKey(named))),
  );

/** `at` is where the composed document has it, when its items name another file or place. */
type HostCodeGrant = ApprovalGrant & { readonly at: ValidationIssuePath };

/**
 * Every tooling and event approval a composed document needs before its host code runs. An entry that
 * cannot be decoded, or whose target a template picks, needs one too. Script content and host exposure
 * have their own approvals.
 *
 * Compare digests only between documents at the same stage: loading and planning replace expressions, so
 * the digests a run asks for come only from the document `resolveHostCode` returns.
 */
export const projectHostCodeGrants = (input: {
  readonly document: HostCodeDocument & {
    readonly provenance?: AuthoredDocument["provenance"] | undefined;
  };
  /** Reported for a declaration whose own file is unknown. */
  readonly file: string;
  /** Paths of the scripts under `.lando/scripts/`, which an event step can name. */
  readonly scripts: readonly string[];
  /** From `findOutsideFiles`, for the document's event steps. */
  readonly outsideFiles: OutsideFiles;
  /** Without them, an `app:<name>` that no task or script claims may be a plugin's, so it gets a grant. */
  readonly pluginCommands?: ReadonlySet<string> | undefined;
}): readonly HostCodeGrant[] => {
  const { value, sites, originAt, provenance } = input.document;
  const locate: LocateHostCode = (path) => {
    const planned = originAt?.(path);
    if (planned !== undefined && "file" in planned && planned.file !== undefined)
      return { file: planned.file, path: planned.path };
    const source = provenance && valueOriginAt(provenance.origins, path).source;
    return source === undefined ? { file: input.file, path } : { file: source.file, path: source.path };
  };
  const { tooling, events, targets } = projectHostCode(value, input.scripts, input.outsideFiles, {
    isPluginCommand: (id) => input.pluginCommands?.has(id) ?? true,
    sites,
    hasData: eventHasData,
  });
  const code = { targets, shownSites: [...input.document.environmentSites, ...sites], locate };
  const placed = (at: ValidationIssuePath, grant: ApprovalGrant | undefined): readonly HostCodeGrant[] =>
    grant === undefined ? [] : [{ ...grant, at }];
  return [
    ...tooling.flatMap(({ name, entry, task }) =>
      placed(
        ["tooling", name],
        task === undefined
          ? {
              ...toolingContent(name, entry, sitesUnder(sites, ["tooling", name])),
              items: [
                {
                  kind: "tooling-command",
                  ...locate(["tooling", name]),
                  describe: (text) => toolingEntryDetail(text, name, entry),
                },
              ],
            }
          : taskGrant(code, name, task),
      ),
    ),
    ...events.flatMap(({ event, index, entry, step }) =>
      placed(
        ["events", event, index],
        step !== undefined &&
          (isInactiveEventStep(step) ||
            eventStepHostReach(step, targets, ["events", event, index]) === undefined)
          ? undefined
          : eventGrant(code, event, index, step, { declared: step ?? entry }),
      ),
    ),
  ];
};

/** A request for grants of the project at `appRoot`, which has to stay where it is. */
export const projectRequest = Effect.fnUntraced(function* (
  appRoot: string,
  grants: readonly ApprovalGrant[],
) {
  const moved = () => projectRootChanged(appRoot, [{ kind: "project-root", file: appRoot, path: [] }]);
  const root = Effect.tryPromise({ try: () => realpath(appRoot), catch: moved });
  const canonicalRoot = yield* root;
  const verify = Effect.flatMap(root, (now) => (now === canonicalRoot ? Effect.void : Effect.fail(moved())));
  return { canonicalRoot, grants, verify } satisfies ApprovalRequest;
});

const RESOLVE_THEN_TRUST =
  "Run `lando app:config:lint`, fix the errors it lists, then run `lando app:trust` again.";

/** Whether an unresolved path is part of the declaration at `at`. Every task inherits from `toolingDefaults`. */
const coversPath = (at: ValidationIssuePath, path: ValidationIssuePath): boolean =>
  path[0] === "toolingDefaults"
    ? at[0] === "tooling"
    : at.every((part, index) => String(part) === String(path[index]));

/**
 * Approve everything a run of the project will ask for, and return it. Host code
 * whose content cannot be resolved is refused by name, and nothing is approved, and so is an event step
 * that Lando would not run. When the problem is elsewhere in the project, the rest is approved and a
 * warning says what the approval may lack.
 */
export const admitProjectHostCode = Effect.fnUntraced(function* (landofile: LoadScopedLandofile) {
  const { appRoot } = landofile.context;
  const provenance = provenanceOf(landofile);
  const scripts = yield* bunShellScriptPaths(appRoot);
  const { document, planned, refused, unresolved } = yield* resolveHostCode(landofile);
  const file = provenance?.landofilePath ?? join(appRoot, ".lando.yml");
  if (refused.length > 0) return yield* landofileValidationError(file, refused, { appRoot });
  const grants = projectHostCodeGrants({
    document: { ...document, provenance },
    file,
    scripts: scripts.map(({ absolutePath }) => absolutePath),
    outsideFiles: yield* findOutsideFiles(appRoot, Object.values(document.value.events ?? {}).flat()),
    pluginCommands: yield* installedPluginCommands,
  });
  if (unresolved !== undefined) {
    const [first, ...rest] = grants
      .filter(({ at }) => unresolved.paths.some((path) => coversPath(at, path)))
      .flatMap(({ items }) => items);
    if (first !== undefined)
      return yield* new HostApprovalRequiredError({
        appRoot,
        items: (yield* reportApprovals)([first, ...rest]),
        message: `Lando can't tell what the listed host code runs, so it approved nothing. ${unresolved.reason}`,
        remediation: RESOLVE_THEN_TRUST,
      });
  }
  const exposures = yield* admitProjectExposures({
    ...(planned === undefined
      ? { landofile }
      : { ...planned, landofile: retainGeneratedGlobalDefaults(landofile, planned.landofile) }),
    ...(unresolved === undefined ? {} : { unplanned: unresolved.reason }),
  });
  const reviews = yield* Effect.forEach(scripts, ({ absolutePath, relativePath }) =>
    reviewProjectScript(appRoot, absolutePath, relativePath),
  );
  const request = yield* projectRequest(appRoot, [...reviews, ...grants]);
  yield* requireProjectApprovals(yield* StateStore, request, () => Effect.succeed(true));
  if (unresolved !== undefined)
    yield* publishCommandWarnings([
      {
        code: "LANDO_TRUST_INCOMPLETE",
        message: `Lando couldn't resolve the whole project, so this approval doesn't include tasks that service types add. ${unresolved.reason}`,
        remediation: RESOLVE_THEN_TRUST,
        context: { appRoot, reason: unresolved.reason },
      },
    ]);
  return [...exposures, ...request.grants.flatMap(({ items }) => items)];
});
