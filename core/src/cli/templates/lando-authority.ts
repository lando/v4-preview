import { join } from "node:path";
import { bunShellScriptPaths, canonicalIdFromRelativePath } from "@lando/landofile/bun-sh-discovery";
import { type ProjectHostItem, inventoryProjectHostAccess } from "@lando/landofile/project-host-inventory";
import { authoredDocumentFrom } from "@lando/landofile/provenance";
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

export const refuseAuthority = (message: string) =>
  new TemplatePolicyError({
    message,
    remediation: "Remove the host-facing declaration or use a plugin for host work.",
  });

const describeLandoExposures = (exposures: readonly ProjectHostItem[]) => [
  ...new Set(
    exposures.map(({ kind, path }) => {
      // Named service and sandbox entries are authored keys.
      const authoredKey =
        path[0] === "services" ? 1 : path[0] === "agent" && path[1] === "sandboxes" ? 2 : -1;
      const location = path.map((segment, index) => (index === authoredKey ? "<redacted>" : segment));
      return `${kind}: ${location.join(".")}`;
    }),
  ),
];

const refuseHostAccess = (items: readonly ProjectHostItem[]) => {
  if (items.length === 0) return Effect.void;
  if (
    items.some(
      ({ kind }) => kind.endsWith("-command") || kind === "tooling-var" || kind === "unavailable-authority",
    )
  )
    return refuseAuthority("The Lando part may execute host code.");
  return Effect.fail(
    new TemplatePolicyError({
      message: "The Lando part requires project approval for its host exposure.",
      remediation: "Review the listed declarations before applying the fragment.",
      hostExposures: describeLandoExposures(items),
    }),
  );
};

const hostItems = (document: Parameters<typeof inventoryProjectHostAccess>[0]["document"]) =>
  inventoryProjectHostAccess({ document, identity: "", layers: [], scripts: [], unavailable: [] }).items;

export const checkAuthoredAuthority = Effect.fnUntraced(function* (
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
  yield* refuseHostAccess(hostItems(authoredDocumentFrom(value, { file, layer: "canonical", path: [] })));
  if (["includes", "include", "toolingIncludes"].some((key) => Object.hasOwn(value, key)))
    return yield* refuseAuthority(
      "An authored include in the Lando part requires inspection of the included files.",
    );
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

  yield* refuseHostAccess(hostItems(document));
});

export interface PlannedFragmentInfo {
  readonly path: string;
  readonly root: string;
  readonly included: boolean;
  readonly value: Record<string, unknown>;
}

const existingHostTasks = (items: readonly ProjectHostItem[]): ReadonlySet<string> => {
  const tasks = new Set<string>();
  for (const item of items) {
    if (
      (item.kind === "tooling-command" || item.kind === "tooling-var") &&
      item.path[0] === "tooling" &&
      typeof item.path[1] === "string"
    ) {
      tasks.add(item.path[1]);
    }
  }
  return tasks;
};

const discoverProjectScriptNames = Effect.fnUntraced(function* (root: string) {
  const entries = yield* bunShellScriptPaths(root).pipe(Effect.catch(() => Effect.succeed([])));
  const names = new Set<string>();
  for (const entry of entries) {
    const parsed = canonicalIdFromRelativePath(entry.relativePath);
    if (parsed !== null) names.add(parsed.name);
  }
  return names;
});

const checkEventTarget = (
  eventName: string,
  rawTarget: string,
  hostTasks: ReadonlySet<string>,
  projectScripts: ReadonlySet<string>,
) => {
  const name = rawTarget.startsWith("app:") ? rawTarget.slice(4) : rawTarget;
  if (hostTasks.has(name) || containsExpressionOpener(rawTarget)) {
    return refuseAuthority(`Event "${eventName}" cannot invoke existing host tooling task "${rawTarget}".`);
  }
  if (projectScripts.has(name.toLowerCase())) {
    return refuseAuthority(`Event "${eventName}" cannot invoke project host script "${name}".`);
  }
  return Effect.void;
};

const checkFragmentAgainstHostTasks = Effect.fnUntraced(function* (
  fragment: Record<string, unknown>,
  hostTasks: ReadonlySet<string>,
  projectScripts: ReadonlySet<string>,
) {
  if (isPlainRecord(fragment.tooling)) {
    for (const taskName of Object.keys(fragment.tooling)) {
      if (hostTasks.has(taskName)) {
        return yield* refuseAuthority(
          `The Lando fragment cannot modify existing host tooling task "${taskName}".`,
        );
      }
    }
  }
  if (
    Object.hasOwn(fragment, "toolingDefaults") &&
    fragment.toolingDefaults !== undefined &&
    hostTasks.size > 0
  ) {
    return yield* refuseAuthority(
      "The Lando fragment cannot declare toolingDefaults in a project with existing host tasks.",
    );
  }
  if (isPlainRecord(fragment.events)) {
    for (const [eventName, steps] of Object.entries(fragment.events)) {
      if (!Array.isArray(steps)) continue;
      const bracketMatch = /^(?:pre|post)-(.+)$/u.exec(eventName);
      const bracketedHostTask =
        bracketMatch !== null && bracketMatch[1] !== undefined && hostTasks.has(bracketMatch[1]);
      for (const step of steps) {
        if (bracketedHostTask) {
          const lacksExplicitService =
            typeof step === "string" ||
            (isPlainRecord(step) &&
              (step.cmd !== undefined || typeof step.defer === "string") &&
              (step.service === undefined || isHostTarget(step.service)));
          if (lacksExplicitService) {
            return yield* refuseAuthority(
              `Event "${eventName}" would inherit host execution from an existing host task.`,
            );
          }
        }
        if (isPlainRecord(step) && typeof step.task === "string") {
          yield* checkEventTarget(eventName, step.task, hostTasks, projectScripts);
        }
        if (isPlainRecord(step) && typeof step.command === "string") {
          yield* checkEventTarget(eventName, step.command, hostTasks, projectScripts);
        }
      }
    }
  }
});

export const validateAddLandoOutputs = Effect.fn("Template.validateAddLandoOutputs")(function* (input: {
  readonly root: string;
  readonly outputs: ReadonlyMap<string, Output>;
  readonly fragments: readonly PlannedFragmentInfo[];
  readonly existingFiles: ExistingFileReader;
}) {
  const { root, outputs, fragments, existingFiles } = input;
  const newFragmentPaths = new Set(fragments.map(({ path }) => path));
  const before = yield* composeAddLandoBefore(root, existingFiles, newFragmentPaths);
  const beforeItems = before.status === "composed" ? hostItems(before.document) : [];
  const hostTasks = existingHostTasks(beforeItems);
  const projectScripts = yield* discoverProjectScriptNames(root);

  const downgradeToManual = new Set<string>();
  for (const fragment of fragments) {
    if (!fragment.included) continue;
    yield* checkFragmentAgainstHostTasks(fragment.value, hostTasks, projectScripts);
    if (before.hasGap && !isFragmentSelfEvidentlyServiceOnly(fragment.value)) {
      downgradeToManual.add(fragment.path);
    }
  }

  if (downgradeToManual.size > 0) {
    return { downgradeToManual };
  }

  const remainingIncluded = fragments.filter((f) => f.included);
  if (before.status === "failed" || (remainingIncluded.length === 0 && !outputs.has(".lando.yml"))) {
    return { downgradeToManual };
  }

  const afterResult = yield* composeAddLandoAfter(root, outputs, existingFiles).pipe(Effect.result);
  if (Result.isFailure(afterResult)) {
    return yield* invalidManifest("The template produced an invalid Landofile configuration.");
  }
  const afterDoc = afterResult.success;
  if (afterDoc === undefined) return { downgradeToManual };

  for (const fragment of remainingIncluded) {
    if (!afterDoc.provenance.localIncludePaths.includes(join(root, fragment.path))) {
      return yield* invalidManifest("The candidate Landofile does not load the new fragment.");
    }
  }

  const afterItems = hostItems(afterDoc);
  const beforeKeys = new Set(beforeItems.map((item) => canonicalJson(item)));
  const introduced = afterItems.filter((item) => !beforeKeys.has(canonicalJson(item)));
  yield* refuseHostAccess(introduced);
  return { downgradeToManual };
});
