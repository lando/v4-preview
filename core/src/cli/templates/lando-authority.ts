import { join } from "node:path";
import { installedPluginCommands } from "@lando/engine/plugins/contribution-graph";
import type { ApprovalGrant } from "@lando/engine/project-approval/authorize";
import {
  bindStaysInProject,
  exposedValues,
  sourceStaysInProject,
} from "@lando/engine/project-approval/exposure-facts";
import { projectHostCodeGrants } from "@lando/engine/project-approval/host-code";
import { findOutsideFiles } from "@lando/engine/project-approval/outside-files";
import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { type ProjectHostItem, inventoryProjectHostAccess } from "@lando/landofile/project-host-inventory";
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
  isFragmentSelfEvidentlyServiceOnly,
} from "./lando-candidate";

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

/** Refuse host access, except a mount or secret file from inside the project, which containers already see. */
const refuseHostAccess = Effect.fnUntraced(function* (
  root: string,
  document: AuthoredDocument,
  items: readonly ProjectHostItem[],
) {
  const refused = yield* Effect.filter(items, (item) =>
    item.kind === "bind-mount" || item.kind === "secret-file"
      ? Effect.map(bindStaysInProject(root, document.value, item), (inside) => !inside)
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
  if (["includes", "include", "toolingIncludes"].some((key) => Object.hasOwn(value, key)))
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
const hostCodeKey = ({ scope, digest, items }: ApprovalGrant) =>
  scope.startsWith("event:") ? canonicalJson(items) : `${scope} ${digest}`;

const introducedHostCode = (after: ApprovalGrant, before: readonly ApprovalGrant[]) => {
  const [kind = "", name = ""] = after.scope.split(":");
  if (kind === "event")
    return `A "${name}" event step in the Lando fragment reaches the host, directly or through a task, script, or hook.`;
  return before.some(({ scope }) => scope === after.scope)
    ? `The Lando fragment changes the project's host task "${name}".`
    : `The Lando fragment makes the task "${name}" run on the host.`;
};

/** Exposures and probes. The grants cover host code in tooling and events. */
const exposureItems = (root: string, document: AuthoredDocument) =>
  Effect.map(hostItems(root, document), (items) =>
    items.filter(({ path }) => path[0] !== "tooling" && path[0] !== "events"),
  );

/** An exposure is the same while both its authored location and what it exposes are. */
const exposureKeys = (root: string, document: AuthoredDocument) =>
  Effect.map(exposureItems(root, document), (items) =>
    items.map((item) => ({
      item,
      key: canonicalJson([item.kind, item.status, item.source, exposedValues(document.value, item)]),
    })),
  );

/** Refuse host access the project gains or changes with the planned files. What it had is not the template's. */
const refuseAddedHostAccess = Effect.fnUntraced(function* (
  root: string,
  before: AuthoredDocument | undefined,
  after: AuthoredDocument,
) {
  const scripts = yield* bunShellScriptPaths(root).pipe(Effect.orElseSucceed(() => []));
  const pluginCommands = yield* installedPluginCommands;
  const grants = Effect.fnUntraced(function* (document: AuthoredDocument) {
    return projectHostCodeGrants({
      // Templates are checked before planning, so nothing is captured yet.
      document: { ...document, sites: [], environmentSites: [] },
      pluginCommands,
      file: join(root, ".lando.yml"),
      scripts: scripts.map(({ absolutePath }) => absolutePath),
      outsideFiles: yield* outsideFilesOf(root, document),
    });
  });
  const had = before === undefined ? [] : yield* grants(before);
  const known = new Set(had.map(hostCodeKey));
  const added = (yield* grants(after)).find((grant) => !known.has(hostCodeKey(grant)));
  if (added !== undefined)
    return yield* refuseAuthority(
      introducedHostCode(added, had),
      "Use another task name or a step that runs in a service, or use a plugin for host work.",
    );
  const exposed = new Set(
    before === undefined ? [] : (yield* exposureKeys(root, before)).map(({ key }) => key),
  );
  yield* refuseHostAccess(
    root,
    after,
    (yield* exposureKeys(root, after)).flatMap(({ item, key }) => (exposed.has(key) ? [] : [item])),
  );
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

  if (before.status !== "failed" && (included.length > 0 || outputs.has(".lando.yml"))) {
    const composed = yield* composeAddLandoAfter(root, outputs, existingFiles).pipe(Effect.result);
    if (Result.isFailure(composed))
      return yield* invalidManifest("The template produced an invalid Landofile configuration.");
    const after = composed.success;
    if (after !== undefined) {
      for (const { path } of included)
        if (!after.provenance.localIncludePaths.includes(join(root, path)))
          return yield* invalidManifest("The candidate Landofile does not load the new fragment.");
      yield* refuseAddedHostAccess(root, before.status === "composed" ? before.document : undefined, after);
    }
  }

  const variantTasks = before.status === "composed" ? before.variantTasks : new Set<string>();
  return {
    downgradeToManual: new Set(
      included
        .filter(({ value }) => before.hasGap && !isFragmentSelfEvidentlyServiceOnly(value, variantTasks))
        .map(({ path }) => path),
    ),
  };
});
