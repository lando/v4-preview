import { join } from "node:path";
import { installedPluginCommands } from "@lando/engine/plugins/contribution-graph";
import type { ApprovalGrant } from "@lando/engine/project-approval/authorize";
import { itemStaysInProject, sourceStaysInProject } from "@lando/engine/project-approval/exposure-facts";
import { projectHostCodeGrants } from "@lando/engine/project-approval/host-code";
import { findOutsideFiles } from "@lando/engine/project-approval/outside-files";
import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { inspectOfflineToolingSettings } from "@lando/landofile/host-code";
import {
  type ProjectHostItem,
  inspectOfflineProjectHostAccess,
  inventoryProjectHostAccess,
} from "@lando/landofile/project-host-inventory";
import { type AuthoredDocument, authoredDocumentFrom } from "@lando/landofile/provenance";
import { invalidManifest } from "@lando/scaffold/template";
import { canonicalJson } from "@lando/sdk/digest";
import { TemplatePolicyError } from "@lando/sdk/errors";
import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { Effect, Result } from "effect";
import type { ExistingFileReader } from "./existing-file";
import type { Output } from "./files";
import {
  composeAddLandoAfter,
  composeAddLandoBefore,
  inspectLandoCandidate,
  invalidAddLandoCandidate,
} from "./lando-candidate";
import { isFragmentSelfEvidentlyServiceOnly, offlineExposureKeys } from "./lando-offline-authority";

const isHostTarget = (value: unknown) =>
  typeof value === "string" && (value === ":host" || containsExpressionOpener(value));

export const refuseAuthority = (
  message: string,
  remediation = "Remove the host-facing declaration or use a plugin for host work.",
) => new TemplatePolicyError({ message, remediation });

const itemLocation = ({ path }: ProjectHostItem) => {
  // Named service and sandbox entries are authored keys.
  const authoredKey = path[0] === "services" ? 1 : path[0] === "agent" && path[1] === "sandboxes" ? 2 : -1;
  return path.map((segment, index) => (index === authoredKey ? "<redacted>" : segment)).join(".");
};

const isHostCode = ({ kind }: ProjectHostItem) =>
  kind.endsWith("-command") || kind === "tooling-var" || kind === "unavailable-authority";

const exposureRefused = (hostExposures: readonly string[]) =>
  new TemplatePolicyError({
    message: "The Lando part requires project approval for its host exposure.",
    remediation: "Review the listed declarations before applying the fragment.",
    hostExposures: [...new Set(hostExposures)],
  });

/** What gives a container a path of the host. */
const HOST_PATH_KINDS: ReadonlySet<ProjectHostItem["kind"]> = new Set([
  "bind-mount",
  "secret-file",
  "env-file",
  "build-context",
]);

/** Refuse host access, except to a path inside the project, which containers already see. */
const refuseHostAccess = Effect.fnUntraced(function* (
  root: string,
  document: AuthoredDocument,
  items: readonly ProjectHostItem[],
) {
  const refused = yield* Effect.filter(items, (item) =>
    HOST_PATH_KINDS.has(item.kind)
      ? Effect.map(itemStaysInProject(root, document.value, item), (inside) => !inside)
      : Effect.succeed(true),
  );
  if (refused.length === 0) return;
  const code = refused.find(isHostCode);
  if (code !== undefined)
    return yield* refuseAuthority(`The Lando part may execute host code at ${itemLocation(code)}.`);
  return yield* exposureRefused(refused.map((item) => `${item.kind}: ${itemLocation(item)}`));
});

const outsideFilesOf = (root: string, { value }: AuthoredDocument) =>
  findOutsideFiles(root, isPlainRecord(value.events) ? Object.values(value.events).flat() : []);

const hostItems = Effect.fnUntraced(function* (root: string, document: AuthoredDocument) {
  return inventoryProjectHostAccess({
    document,
    identity: "",
    layers: [],
    scripts: [],
    outsideFiles: yield* outsideFilesOf(root, document),
    unavailable: [],
  }).items;
});

export const checkAuthoredAuthority = Effect.fnUntraced(function* (
  root: string,
  value: Record<string, unknown>,
  file: string,
) {
  const defaults = isPlainRecord(value.toolingDefaults) ? value.toolingDefaults : undefined;
  if (isHostTarget(defaults?.service))
    return yield* refuseAuthority("The Lando part cannot give tooling a host execution default.");
  if (
    isPlainRecord(defaults?.vars) &&
    Object.values(defaults.vars).some(
      (variable) =>
        isPlainRecord(variable) &&
        typeof variable.sh === "string" &&
        (variable.service === undefined || isHostTarget(variable.service)),
    )
  )
    return yield* refuseAuthority("Shell variables in tooling defaults need an explicit non-host service.");
  const document = authoredDocumentFrom(value, { file, layer: "canonical", path: [] });
  yield* refuseHostAccess(root, document, yield* hostItems(root, document));
  if (Object.hasOwn(value, "includes"))
    return yield* refuseAuthority(
      "An authored include in the Lando part requires inspection of the included files.",
    );
});

/** Whether a variant applies can differ from run to run, so a fragment can't declare one. */
export const checkFragmentAuthority = Effect.fnUntraced(function* (
  root: string,
  fragment: Record<string, unknown>,
  file: string,
) {
  if (Object.hasOwn(fragment, "variants"))
    return yield* refuseAuthority(
      "The Lando fragment cannot declare variants.",
      "Choose what to write with template expressions, and leave out variants.",
    );
  yield* checkAuthoredAuthority(root, fragment, file);
  // The project may use a config or secret of this name from a place no offline check can see.
  for (const [kind, key] of [
    ["bind-mount", "configs"],
    ["secret-file", "secrets"],
  ] as const) {
    const definitions = fragment[key];
    for (const definition of Object.values(isPlainRecord(definitions) ? definitions : {}))
      if (
        isPlainRecord(definition) &&
        definition.file !== undefined &&
        !(yield* sourceStaysInProject(root, definition.file))
      )
        return yield* exposureRefused([`${kind}: ${key}.<redacted>.file`]);
  }
});

export const checkRecipeAuthority = Effect.fnUntraced(function* (
  root: string,
  source: Record<string, unknown>,
  file: string,
) {
  yield* checkAuthoredAuthority(root, source, file);
  for (const variant of Array.isArray(source.variants) ? source.variants : [])
    if (isPlainRecord(variant) && isPlainRecord(variant.config))
      yield* checkAuthoredAuthority(root, variant.config, file);
});

export const validateFinalLandoOutputs = Effect.fn("Template.validateLandoOutputs")(function* (
  root: string,
  outputs: ReadonlyMap<string, Output>,
  includedPaths: readonly string[],
) {
  const document = yield* inspectLandoCandidate(root, outputs);
  for (const path of includedPaths)
    if (!document.provenance.localIncludePaths.includes(join(root, path)))
      return yield* invalidManifest("The candidate Landofile does not load the new fragment.");

  yield* refuseHostAccess(root, document, yield* hostItems(root, document));
});

export interface PlannedFragmentInfo {
  readonly path: string;
  readonly root: string;
  readonly included: boolean;
  readonly value: Record<string, unknown>;
}

/** A task is the same while its content is, an event step while its authored line is: others can move it. */
const hostCodeKey = ({ scope, digests, items }: ApprovalGrant) =>
  scope.startsWith("event:") ? canonicalJson(items) : `${scope} ${digests.join(" ")}`;

const introducedHostCode = (after: ApprovalGrant, before: readonly ApprovalGrant[]) => {
  const [kind = "", name = ""] = after.scope.split(":");
  if (kind === "event")
    return `A "${name}" event step in the Lando fragment reaches the host, directly or through a task, script, or hook.`;
  return before.some(({ scope }) => scope === after.scope)
    ? `The Lando fragment changes the project's host task "${name}".`
    : `The Lando fragment makes the task "${name}" run on the host.`;
};

const changedOfflineToolingSettings = (
  before: AuthoredDocument,
  after: AuthoredDocument,
  opaquePaths: readonly (readonly (string | number)[])[],
) => {
  const names = new Set(
    opaquePaths.flatMap(([field, name]) => (field === "tooling" && typeof name === "string" ? [name] : [])),
  );
  for (const name of names) {
    const previous = new Map(
      inspectOfflineToolingSettings(before.value, name).map(({ path, settings }) => [
        canonicalJson(path),
        settings,
      ]),
    );
    for (const { path, settings } of inspectOfflineToolingSettings(after.value, name)) {
      const old = previous.get(canonicalJson(path));
      if (
        old !== undefined &&
        Object.entries(settings).some(
          ([key, value]) => Object.hasOwn(old, key) && canonicalJson(old[key]) !== canonicalJson(value),
        )
      )
        return name;
    }
  }
  return undefined;
};

/** Refuse host access the project gains or changes with the planned files. What it had is not the template's. */
const refuseAddedHostAccess = Effect.fnUntraced(function* (
  root: string,
  before: AuthoredDocument | undefined,
  after: AuthoredDocument,
) {
  const scripts = (yield* bunShellScriptPaths(root).pipe(Effect.orElseSucceed(() => []))).map(
    ({ absolutePath }) => absolutePath,
  );
  const pluginCommands = yield* installedPluginCommands;
  const inspect = Effect.fnUntraced(function* (document: AuthoredDocument) {
    const outsideFiles = yield* outsideFilesOf(root, document);
    const grants = projectHostCodeGrants({
      // Templates are checked before planning, so nothing is captured yet.
      document: { ...document, sites: [], environmentSites: [] },
      pluginCommands,
      file: join(root, ".lando.yml"),
      scripts,
      outsideFiles,
    });
    const { items, opaquePaths, unconfirmedGrants } = inspectOfflineProjectHostAccess({
      document,
      identity: "",
      layers: [],
      scripts: [],
      outsideFiles,
      unavailable: [],
    });
    return { grants, opaquePaths, unconfirmedGrants, exposure: offlineExposureKeys(document.value, items) };
  });
  const previous = before === undefined ? undefined : yield* inspect(before);
  const current = yield* inspect(after);
  const had = previous?.grants ?? [];
  const known = new Set(had.map(hostCodeKey));
  const unconfirmed = new Set(current.unconfirmedGrants.map((path) => canonicalJson(path)));
  const added = current.grants.find(
    (grant) => !known.has(hostCodeKey(grant)) && !unconfirmed.has(canonicalJson(grant.at)),
  );
  if (added !== undefined)
    return yield* refuseAuthority(
      introducedHostCode(added, had),
      "Use another task name or a step that runs in a service, or use a plugin for host work.",
    );
  const opaquePaths = [...(previous?.opaquePaths ?? []), ...current.opaquePaths];
  const changed =
    before === undefined ? undefined : changedOfflineToolingSettings(before, after, opaquePaths);
  if (changed !== undefined)
    return yield* refuseAuthority(
      `The Lando fragment changes inherited settings of the project's host task "${changed}".`,
    );
  const exposed = new Set(previous?.exposure.map(({ key }) => key));
  yield* refuseHostAccess(
    root,
    after,
    current.exposure.flatMap(({ item, key }) => (exposed.has(key) ? [] : [item])),
  );
  return opaquePaths;
});

export const validateAddLandoOutputs = Effect.fn("Template.validateAddLandoOutputs")(function* (input: {
  readonly root: string;
  readonly outputs: ReadonlyMap<string, Output>;
  readonly fragments: readonly PlannedFragmentInfo[];
  readonly existingFiles: ExistingFileReader;
}) {
  const { root, outputs, fragments, existingFiles } = input;
  const included = fragments.filter((fragment) => fragment.included);
  const before = yield* composeAddLandoBefore(
    root,
    existingFiles,
    new Set(fragments.map(({ path }) => path)),
  );
  let hasGap = before.hasGap;
  const opaqueTasks = new Set(before.status === "composed" ? before.variantTasks : []);

  if (before.status !== "failed" && (included.length > 0 || outputs.has(".lando.yml"))) {
    const composed = yield* composeAddLandoAfter(root, outputs, existingFiles).pipe(Effect.result);
    if (Result.isFailure(composed)) return yield* invalidAddLandoCandidate(root, composed.failure);
    const after = composed.success;
    if (after !== undefined) {
      for (const { path } of included)
        if (!after.provenance.localIncludePaths.includes(join(root, path)))
          return yield* invalidManifest("The candidate Landofile does not load the new fragment.");
      const opaquePaths = yield* refuseAddedHostAccess(
        root,
        before.status === "composed" ? before.document : undefined,
        after,
      );
      if (opaquePaths.length > 0) hasGap = true;
      for (const [field, task] of opaquePaths)
        if (field === "tooling" && typeof task === "string") opaqueTasks.add(task);
    }
  }

  return {
    downgradeToManual: new Set(
      included
        .filter(({ value }) => hasGap && !isFragmentSelfEvidentlyServiceOnly(value, opaqueTasks))
        .map(({ path }) => path),
    ),
  };
});
