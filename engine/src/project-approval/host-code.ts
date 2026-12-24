import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import {
  type OutsideFiles,
  eventFilePath,
  eventOutsideFile,
  eventStepHostReach,
  isInactiveEventStep,
  projectHostCode,
  toolingHostSites,
} from "@lando/landofile/host-code";
import { type AuthoredDocument, provenanceOf } from "@lando/landofile/provenance";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { valueOriginAt } from "@lando/sdk/landofile";
import type { LoadScopedLandofile, ToolingTaskShape, ValidationIssuePath } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { contributedTooling } from "../planner/contributed-tooling.ts";
import { installedPluginCommands } from "../plugins/contribution-graph.ts";
import {
  type DecideProjectApproval,
  confirmProjectHostApproval,
  requireProjectApproval,
} from "./authorize.ts";
import { type CoveredFile, describeOutsideFile, findOutsideFiles } from "./outside-files.ts";
import { coveredContentDigest, makeHostApprovalStore } from "./store.ts";

type HostCodeItems = HostApprovalRequiredError["items"];
export type HostCodeLocation = { readonly file: string; readonly path: ValidationIssuePath };
export type LocateHostCode = (path: ValidationIssuePath) => HostCodeLocation;

/** One approval a document's host code needs. `scope` names the task or event step, `digest` its content. */
export interface HostCodeGrant {
  readonly scope: string;
  readonly digest: string;
  readonly items: HostCodeItems;
}

const toolingContent = (name: string, task: unknown) => ({
  scope: `tooling:${name}`,
  digest: coveredContentDigest("tooling", [name, task]),
});

/** `force` covers a task known to have reached the host, even when it is disabled or lists no site. */
export const toolingGrant = (
  { name, task, locate }: { name: string; task: ToolingTaskShape; locate: LocateHostCode },
  force: boolean,
): HostCodeGrant | undefined => {
  const root = ["tooling", name];
  if (task.disabled === true && !force) return undefined;
  const items: HostCodeItems[number][] = toolingHostSites(task).map(({ kind, path, command }) => ({
    kind,
    ...locate([...root, ...(kind === "tooling-var" ? command : path)]),
  }));
  if (force && items.length === 0) items.push({ kind: "tooling-command", ...locate(root) });
  const [first, ...rest] = items;
  return first === undefined ? undefined : { ...toolingContent(name, task), items: [first, ...rest] };
};

/** The outside file an authored step names literally. A template has none until it runs. */
export const authoredOutsideFile = (step: unknown, outsideFiles: OutsideFiles): CoveredFile | undefined => {
  const outside = eventOutsideFile(step, outsideFiles);
  return outside && { by: "target", outside };
};

/**
 * The approval of one authored event step. A file outside the project that the step names literally is
 * part of what is approved, so a link that points somewhere else needs a new approval.
 */
export const eventGrant = (
  { event, index, step }: { readonly event: string; readonly index: number; readonly step: unknown },
  location: HostCodeLocation,
  file: CoveredFile | undefined,
): HostCodeGrant => {
  const outside = file?.by === "target" ? file.outside : undefined;
  const detail = outside && describeOutsideFile(eventFilePath(step) ?? "", outside);
  return {
    scope: `event:${event}:${index}`,
    digest: coveredContentDigest("event-command", [
      event,
      index,
      step,
      ...(outside === undefined ? [] : [outside]),
    ]),
    items: [{ kind: "event-command", ...location, ...(detail === undefined ? {} : { detail }) }],
  };
};

/**
 * Every tooling and event approval a composed document needs before its host code runs. An entry that
 * cannot be decoded, or whose target a template picks, needs one too. Script content and host exposure
 * have their own approvals.
 *
 * Compare digests only between documents at the same stage: loading replaces expressions such as
 * `${secret:NAME}`, so a composed document's digests can differ from the stored, loaded ones.
 */
export const projectHostCodeGrants = (input: {
  readonly document: Pick<AuthoredDocument, "value"> & {
    readonly provenance?: AuthoredDocument["provenance"] | undefined;
  };
  /** Reported for a declaration whose own file is unknown. */
  readonly file: string;
  /** Paths of the scripts under `.lando/scripts/`, which an event step can name. */
  readonly scripts: readonly string[];
  /** From `findOutsideFiles`, for the document's event steps. */
  readonly outsideFiles: OutsideFiles;
  /** Tasks the project's service types add. Without them, a host task among them gets no grant. */
  readonly contributed?: Readonly<Record<string, ToolingTaskShape>>;
  /** Without them, an `app:<name>` that no task or script claims may be a plugin's, so it gets a grant. */
  readonly pluginCommands?: ReadonlySet<string> | undefined;
}): readonly HostCodeGrant[] => {
  const { value, provenance } = input.document;
  const locate: LocateHostCode = (path) => {
    const source = provenance && valueOriginAt(provenance.origins, path).source;
    return source === undefined ? { file: input.file, path } : { file: source.file, path: source.path };
  };
  const { tooling, events, targets } = projectHostCode(value, input.scripts, input.outsideFiles, {
    contributed: input.contributed,
    isPluginCommand: (id) => input.pluginCommands?.has(id) ?? true,
  });
  return [
    ...tooling.map(({ name, entry, task }) =>
      task === undefined
        ? {
            ...toolingContent(name, entry),
            items: [{ kind: "tooling-command", ...locate(["tooling", name]) }] as const,
          }
        : toolingGrant({ name, task, locate }, false),
    ),
    ...Object.entries(input.contributed ?? {})
      .filter(([name]) => !tooling.some((declared) => declared.name === name))
      .map(([name, task]) => toolingGrant({ name, task, locate }, false)),
    ...events.map(({ event, index, entry, step }) =>
      step !== undefined && (isInactiveEventStep(step) || eventStepHostReach(step, targets) === undefined)
        ? undefined
        : eventGrant(
            { event, index, step: step ?? entry },
            locate(["events", event, index]),
            authoredOutsideFile(step ?? entry, input.outsideFiles),
          ),
    ),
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
  const failure = () =>
    new HostApprovalRequiredError({
      appRoot,
      items,
      message: "Lando could not verify project approval for the listed host code.",
      remediation:
        "Review the listed items and check the project and approval store permissions, then run `lando app:trust` or explicitly pass `--trust-project`.",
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

/** Approve everything `projectHostCodeGrants` finds in a loaded project, and return the files it is in. */
export const admitProjectHostCode = Effect.fnUntraced(function* (landofile: LoadScopedLandofile) {
  const { appRoot } = landofile.context;
  const provenance = provenanceOf(landofile);
  const scripts = yield* bunShellScriptPaths(appRoot);
  const grants = projectHostCodeGrants({
    document: { value: landofile.document, provenance },
    file: provenance?.landofilePath ?? join(appRoot, ".lando.yml"),
    scripts: scripts.map(({ absolutePath }) => absolutePath),
    outsideFiles: yield* findOutsideFiles(appRoot, Object.values(landofile.document.events ?? {}).flat()),
    contributed: yield* contributedTooling(landofile),
    pluginCommands: yield* installedPluginCommands,
  });
  yield* requireHostCodeGrants(yield* StateStore, appRoot, grants, { explicit: true });
  return [...new Set(grants.flatMap(({ items }) => items.map(({ file }) => file)))];
});
