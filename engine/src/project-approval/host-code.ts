import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalText, PendingApproval } from "@lando/landofile/approval-text";
import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { type InvocationProgram, sitesUnder } from "@lando/landofile/compiled-sites";
import {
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
  type ReachedText,
  eventEntryDetail,
  eventStepDetail,
  reachedHostCode,
  toolingEntryDetail,
  toolingSiteDetail,
} from "@lando/landofile/host-code-text";
import { type AuthoredDocument, provenanceOf } from "@lando/landofile/provenance";
import { landofileValidationError } from "@lando/landofile/validation";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { valueOriginAt } from "@lando/sdk/landofile";
import {
  EventStep,
  type LoadScopedLandofile,
  type ToolingTaskShape,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import { StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Effect, Option, Schema } from "effect";
import { type HostCodeDocument, resolveHostCode } from "../planner/planned-host-code.ts";
import { installedPluginCommands } from "../plugins/contribution-graph.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import {
  type DecideProjectApproval,
  approvalCommands,
  confirmProjectHostApproval,
  requireProjectApproval,
} from "./authorize.ts";
import { reportApprovals } from "./masking.ts";
import {
  type CoveredFile,
  type OutsideApproval,
  describeOutsideFile,
  findOutsideFiles,
  literalTargets,
  outsideApproval,
} from "./outside-files.ts";
import { coveredContentDigest, makeHostApprovalStore } from "./store.ts";

type HostCodeItems = readonly [PendingApproval, ...PendingApproval[]];
export type HostCodeLocation = { readonly file: string; readonly path: ValidationIssuePath };
export type LocateHostCode = (path: ValidationIssuePath) => HostCodeLocation;

/** One approval a document's host code needs. `scope` names the task or event step, `digest` its content. */
export interface HostCodeGrant {
  readonly scope: string;
  readonly digest: string;
  readonly items: HostCodeItems;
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

const toolingContent = (name: string, task: unknown, sites: InvocationProgram) => ({
  scope: `tooling:${name}`,
  digest: coveredContentDigest("tooling", [name, task, ...coveredCaptures(sites)]),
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
): HostCodeGrant | undefined => {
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

/** One authored event step. `sites` and `shownSites` are the step's own, as for a tooling task. */
interface EventGrantInput {
  readonly event: string;
  readonly index: number;
  readonly step: unknown;
  readonly sites: InvocationProgram;
  readonly shownSites: InvocationProgram;
}

/** What an event step reaches beyond its own text, for whoever approves it to see. None of it is covered. */
interface EventReach {
  readonly runs: ReachedText | undefined;
  readonly outside: readonly OutsideApproval[];
}

const decodeStep = Schema.decodeUnknownOption(EventStep);

/**
 * The approval of one authored event step. A file outside the project or an app folder that the step names
 * literally is part of what is approved, so a link that points somewhere else needs a new approval.
 */
export const eventGrant = (
  { event, index, step, sites, shownSites }: EventGrantInput,
  location: HostCodeLocation,
  files: readonly CoveredFile[],
  { runs, outside }: EventReach,
): HostCodeGrant => {
  const decoded = Option.getOrUndefined(decodeStep(step));
  const [first, ...rest] = outside;
  return {
    scope: `event:${event}:${index}`,
    digest: coveredContentDigest("event-command", [
      event,
      index,
      step,
      ...files.filter(({ by }) => by === "target").map(({ outside }) => outside),
      ...coveredCaptures(sites),
    ]),
    items: [
      {
        kind: "event-command",
        ...location,
        describe: (text) =>
          decoded === undefined
            ? eventEntryDetail(text, event, step)
            : eventStepDetail(
                text,
                event,
                decoded,
                shownSites,
                outside.map(({ path, leadsTo }) => `  ${describeOutsideFile(path, leadsTo, text.quoted)}`),
                runs,
              ),
        ...(first === undefined ? {} : { outside: [first, ...rest] }),
      },
    ],
  };
};

/** The paths outside the project that a step names, or may name once an expression has a value. */
export const stepOutsidePaths = (step: unknown, outsideFiles: OutsideFiles): readonly OutsideApproval[] =>
  eventHostPaths(step).flatMap((named) =>
    isTemplated(named.path)
      ? [{ path: named.path, leadsTo: { kind: "decided-at-run" as const } }]
      : outsideApproval(named.path, outsideFiles.get(eventPathKey(named))),
  );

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
  const shownSites = [...input.document.environmentSites, ...sites];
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
  });
  return [
    ...tooling.map(({ name, entry, task }) =>
      task === undefined
        ? {
            ...toolingContent(name, entry, sitesUnder(sites, ["tooling", name])),
            items: [
              {
                kind: "tooling-command",
                ...locate(["tooling", name]),
                describe: (text: ApprovalText) => toolingEntryDetail(text, name, entry),
              },
            ] as const,
          }
        : toolingGrant(
            {
              name,
              task,
              sites: sitesUnder(sites, ["tooling", name]),
              shownSites: sitesUnder(shownSites, ["tooling", name]),
              locate,
            },
            false,
          ),
    ),
    ...events.map(({ event, index, entry, step }): HostCodeGrant | undefined => {
      const own = sitesUnder(sites, ["events", event, index]);
      if (
        step !== undefined &&
        (isInactiveEventStep(step) || eventStepHostReach(step, targets, own) === undefined)
      )
        return undefined;
      const declared = step ?? entry;
      return eventGrant(
        {
          event,
          index,
          step: declared,
          sites: own,
          shownSites: sitesUnder(shownSites, ["events", event, index]),
        },
        locate(["events", event, index]),
        literalTargets(declared, input.outsideFiles),
        {
          runs: step === undefined ? undefined : reachedHostCode(step, targets, shownSites, own),
          outside: stepOutsidePaths(declared, input.outsideFiles),
        },
      );
    }),
  ].filter((grant) => grant !== undefined);
};

interface HostCodeDecision {
  readonly explicit?: true;
  readonly explicitRoot?: string | undefined;
  readonly decide?: DecideProjectApproval | undefined;
}

/**
 * Require every grant for the project at `appRoot`. One question covers all that are missing, and a yes
 * records each of them, so nothing the first grant leads to asks again.
 */
export const requireHostCodeGrants = Effect.fnUntraced(function* (
  stateStore: StateStoreShape,
  appRoot: string,
  grants: readonly (HostCodeGrant & { readonly verifyUnchanged?: Effect.Effect<void, unknown> })[],
  decision: HostCodeDecision,
) {
  const listed = (from: readonly HostCodeGrant[]) => from.flatMap(({ items }) => items);
  const [first, ...rest] = listed(grants);
  if (first === undefined) return;
  let items: HostCodeItems = [first, ...rest];
  const commands = yield* approvalCommands;
  const report = yield* reportApprovals;
  const failure = () =>
    new HostApprovalRequiredError({
      appRoot,
      items: report(items),
      message: "Lando could not verify project approval for the listed host code.",
      remediation: `Review the listed items and check the project and approval store permissions, then ${commands}.`,
    });
  const root = Effect.tryPromise({ try: () => realpath(appRoot), catch: failure });
  yield* Effect.gen(function* () {
    const canonicalRoot = yield* root;
    const store = yield* makeHostApprovalStore(stateStore);
    const missing = yield* Effect.filter(grants, ({ scope, digest }) =>
      Effect.map(store.has({ canonicalRoot, scope, digest }), (approved) => !approved),
    );
    const [unapproved, ...others] = listed(missing);
    if (unapproved !== undefined) items = [unapproved, ...others];
    const decide: DecideProjectApproval =
      decision.explicit === true || decision.explicitRoot === canonicalRoot
        ? () => Effect.succeed(true)
        : (decision.decide ?? confirmProjectHostApproval);
    let answer: boolean | undefined;
    for (const { scope, digest, verifyUnchanged = Effect.void } of grants)
      yield* requireProjectApproval(
        store,
        {
          canonicalRoot,
          scope,
          digest,
          items,
          verifyUnchanged: Effect.flatMap(root, (current) =>
            current === canonicalRoot ? verifyUnchanged : Effect.fail(failure()),
          ),
        },
        (request) =>
          Effect.gen(function* () {
            answer ??= yield* decide(request);
            return answer;
          }),
      );
  }).pipe(mapFailures((error) => (isRefusal(error) ? error : failure())));
});

const isRefusal = Schema.is(HostApprovalRequiredError);

const RESOLVE_THEN_TRUST =
  "Run `lando app:config:lint`, fix the errors it lists, then run `lando app:trust` again.";

/** Whether an unresolved path is part of what `scope` covers. Every task inherits from `toolingDefaults`. */
const coversPath = (scope: string, [section, name, index]: ValidationIssuePath): boolean =>
  section === "events"
    ? scope === `event:${name}:${index}`
    : section === "tooling"
      ? scope === `tooling:${name}`
      : section === "toolingDefaults" && scope.startsWith("tooling:");

/**
 * Approve everything a run of the project will ask for, and return it. Host code whose content cannot be resolved is refused by name, and
 * nothing is approved, and so is an event step that Lando would not run. When the problem is elsewhere in
 * the project, the rest is approved and a warning says what the approval may lack.
 */
export const admitProjectHostCode = Effect.fnUntraced(function* (landofile: LoadScopedLandofile) {
  const { appRoot } = landofile.context;
  const provenance = provenanceOf(landofile);
  const scripts = yield* bunShellScriptPaths(appRoot);
  const { document, refused, unresolved } = yield* resolveHostCode(landofile);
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
      .filter(({ scope }) => unresolved.paths.some((path) => coversPath(scope, path)))
      .flatMap(({ items }) => items);
    if (first !== undefined)
      return yield* new HostApprovalRequiredError({
        appRoot,
        items: (yield* reportApprovals)([first, ...rest]),
        message: `Lando can't tell what the listed host code runs, so it approved nothing. ${unresolved.reason}`,
        remediation: RESOLVE_THEN_TRUST,
      });
  }
  yield* requireHostCodeGrants(yield* StateStore, appRoot, grants, { explicit: true });
  if (unresolved !== undefined)
    yield* publishCommandWarnings([
      {
        code: "LANDO_TRUST_INCOMPLETE",
        message: `Lando couldn't resolve the whole project, so this approval doesn't include tasks that service types add. ${unresolved.reason}`,
        remediation: RESOLVE_THEN_TRUST,
        context: { appRoot, reason: unresolved.reason },
      },
    ]);
  return grants.flatMap(({ items }) => items);
});
