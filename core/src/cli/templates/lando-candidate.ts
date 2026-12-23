import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { LANDOFILE_LAYER_POSITIONS } from "@lando/landofile/layers";
import { composeProjectLandofileDocument } from "@lando/landofile/root-compile";
import { landofileSourceDigest } from "@lando/landofile/source-file";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import { isPathWithin } from "@lando/paths";
import { invalidManifest } from "@lando/scaffold/template";
import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { Effect, Result } from "effect";
import type { ExistingFileReader } from "./existing-file";
import type { Output } from "./files";

const EMPTY_FRAGMENT_DIGEST = landofileSourceDigest(new Uint8Array());

/** Stands in for an included fragment that composition should treat as adding nothing. */
export const emptyFragment = (filePath: string) => ({
  content: "",
  digest: EMPTY_FRAGMENT_DIGEST,
  filePath,
});

/** Inspect only the planned project files. This never reads or evaluates an authored root on disk. */
export const inspectLandoCandidate = Effect.fn("Template.inspectLandoCandidate")(function* (
  root: string,
  outputs: ReadonlyMap<string, Output>,
) {
  const candidates = [];
  for (const position of LANDOFILE_LAYER_POSITIONS) {
    if (outputs.has(`${position.basename}.ts`))
      return yield* invalidManifest("A Lando fragment requires a plain YAML project Landofile.");
    const path = `${position.basename}.yml`;
    const output = outputs.get(path);
    if (output !== undefined)
      candidates.push({
        layer: { ...position, filePath: join(root, path) },
        content: yield* decodeCandidate(output.content),
      });
  }
  return yield* composeProjectLandofileDocument(root, candidates, (sourceRoot, source) =>
    Effect.gen(function* () {
      const filePath = isAbsolute(source) ? source : resolve(sourceRoot, source);
      if (!isPathWithin(root, filePath))
        return yield* invalidManifest("The candidate Landofile includes a file outside the project.");
      const output = outputs.get(relative(root, filePath).split(sep).join("/"));
      if (output === undefined)
        return yield* invalidManifest("The candidate Landofile includes a file outside the template plan.");
      const content = yield* decodeCandidate(output.content);
      return { content, digest: landofileSourceDigest(output.content), filePath };
    }),
  );
});

const collectAddLayers = Effect.fnUntraced(function* (
  root: string,
  overlay: ReadonlyMap<string, Output>,
  existingFiles: ExistingFileReader,
) {
  const candidates: Array<{
    readonly layer: (typeof LANDOFILE_LAYER_POSITIONS)[number] & { readonly filePath: string };
    readonly content: string;
  }> = [];
  let hasOpaqueLayer = false;
  for (const position of LANDOFILE_LAYER_POSITIONS) {
    const tsPath = `${position.basename}.ts`;
    if (overlay.has(tsPath)) {
      hasOpaqueLayer = true;
      continue;
    }
    const tsDisk = yield* existingFiles(tsPath).pipe(Effect.result);
    if (Result.isFailure(tsDisk) || tsDisk.success !== undefined) {
      hasOpaqueLayer = true;
      continue;
    }
    const yamlPath = `${position.basename}.yml`;
    const planned = overlay.get(yamlPath);
    let bytes: Uint8Array | undefined;
    if (planned !== undefined) {
      bytes = planned.content;
    } else {
      const yamlDisk = yield* existingFiles(yamlPath).pipe(Effect.result);
      if (Result.isFailure(yamlDisk)) {
        hasOpaqueLayer = true;
        continue;
      }
      bytes = yamlDisk.success?.content;
    }
    if (bytes === undefined) continue;
    const decoded = yield* decodeCandidate(bytes).pipe(Effect.result);
    if (Result.isFailure(decoded)) {
      if (planned !== undefined) return yield* Effect.fail(decoded.failure);
      hasOpaqueLayer = true;
      continue;
    }
    const content = decoded.success;
    const directive = detectTemplateDirective(content);
    if (directive !== undefined && directive.engineId !== "none") {
      hasOpaqueLayer = true;
      continue;
    }
    candidates.push({ layer: { ...position, filePath: join(root, yamlPath) }, content });
  }
  return { candidates, hasOpaqueLayer };
});

const hasUnresolvedToolingIncludes = (value: unknown): boolean =>
  isPlainRecord(value) &&
  ((isPlainRecord(value.toolingIncludes) && Object.keys(value.toolingIncludes).length > 0) ||
    (Array.isArray(value.includes) && value.includes.length > 0));

/** The tasks the project's variants declare, or undefined when no variant touches tooling or events. */
const variantTaskNames = ({
  variants,
}: Readonly<Record<string, unknown>>): ReadonlySet<string> | undefined => {
  if (variants === undefined) return undefined;
  const configs = (Array.isArray(variants) ? variants : [variants]).map((variant) =>
    isPlainRecord(variant) && isPlainRecord(variant.config) ? variant.config : undefined,
  );
  const touched = configs.filter(
    (config) =>
      config === undefined ||
      ["tooling", "toolingDefaults", "events"].some((key) => Object.hasOwn(config, key)),
  );
  if (touched.length === 0) return undefined;
  return new Set(
    touched.flatMap((config) => (isPlainRecord(config?.tooling) ? Object.keys(config.tooling) : [])),
  );
};

/**
 * Compose the project's pre-run declarative YAML layers in `--add` mode.
 * Never evaluates TypeScript or template directives, never uses the network, and skips non-local includes.
 */
export const composeAddLandoBefore = Effect.fn("Template.composeAddLandoBefore")(function* (
  root: string,
  existingFiles: ExistingFileReader,
  ignoredMissingPaths?: ReadonlySet<string>,
) {
  const collected = yield* collectAddLayers(root, new Map(), existingFiles).pipe(Effect.result);
  if (Result.isFailure(collected)) return { status: "failed" as const, hasGap: true };
  const { candidates, hasOpaqueLayer } = collected.success;
  if (candidates.length === 0) return { status: "empty" as const, hasGap: hasOpaqueLayer };

  let skippedNonLocal = false;
  const composed = yield* composeProjectLandofileDocument(
    root,
    candidates,
    (sourceRoot, source) =>
      Effect.gen(function* () {
        const filePath = isAbsolute(source) ? source : resolve(sourceRoot, source);
        if (!isPathWithin(root, filePath))
          return yield* invalidManifest("The project Landofile includes a file outside the project.");
        const rel = relative(root, filePath).split(sep).join("/");
        const existing = yield* existingFiles(rel);
        if (existing === undefined) {
          if (ignoredMissingPaths?.has(rel)) {
            return emptyFragment(filePath);
          }
          return yield* invalidManifest(`Missing included Landofile ${rel}.`);
        }
        const content = yield* decodeCandidate(existing.content);
        return { content, digest: landofileSourceDigest(existing.content), filePath };
      }),
    () => {
      skippedNonLocal = true;
    },
  ).pipe(Effect.result);

  if (Result.isFailure(composed)) return { status: "failed" as const, hasGap: true };
  const document = composed.success;
  // Composition leaves variants unmerged, so host code they add or change stays out of sight.
  const variantTasks = variantTaskNames(document.value);
  return {
    status: "composed" as const,
    document,
    variantTasks: variantTasks ?? new Set<string>(),
    hasGap:
      hasOpaqueLayer ||
      skippedNonLocal ||
      variantTasks !== undefined ||
      hasUnresolvedToolingIncludes(document.value),
  };
});

/**
 * Compose the project's post-run declarative YAML layers in `--add` mode by overlaying planned outputs
 * on top of existing disk files.
 */
export const composeAddLandoAfter = Effect.fn("Template.composeAddLandoAfter")(function* (
  root: string,
  outputs: ReadonlyMap<string, Output>,
  existingFiles: ExistingFileReader,
) {
  const { candidates } = yield* collectAddLayers(root, outputs, existingFiles);
  if (candidates.length === 0) return undefined;
  return yield* composeProjectLandofileDocument(
    root,
    candidates,
    (sourceRoot, source) =>
      Effect.gen(function* () {
        const filePath = isAbsolute(source) ? source : resolve(sourceRoot, source);
        if (!isPathWithin(root, filePath))
          return yield* invalidManifest("The candidate Landofile includes a file outside the project.");
        const rel = relative(root, filePath).split(sep).join("/");
        const planned = outputs.get(rel);
        const bytes = planned !== undefined ? planned.content : (yield* existingFiles(rel))?.content;
        if (bytes === undefined)
          return yield* invalidManifest("The candidate Landofile includes a file outside the template plan.");
        const content = yield* decodeCandidate(bytes);
        return { content, digest: landofileSourceDigest(bytes), filePath };
      }),
    () => undefined,
  );
});

const isLiteralNonHostService = (value: unknown): boolean =>
  typeof value === "string" && value.length > 0 && value !== ":host" && !containsExpressionOpener(value);

/**
 * Whether a rendered fragment's execution surface is self-evidently service-only
 * (every tooling task and event command names a literal non-host service, no toolingDefaults,
 * no event step invokes a task, command, or script we cannot inspect, and no variant of the project
 * could move one of its tasks to the host).
 */
export const isFragmentSelfEvidentlyServiceOnly = (
  fragment: Record<string, unknown>,
  variantTasks: ReadonlySet<string>,
): boolean => {
  if (Object.hasOwn(fragment, "toolingDefaults") && fragment.toolingDefaults !== undefined) return false;
  if (Object.hasOwn(fragment, "tooling") && fragment.tooling !== undefined) {
    if (!isPlainRecord(fragment.tooling)) return false;
    for (const [name, task] of Object.entries(fragment.tooling)) {
      if (!isPlainRecord(task) || variantTasks.has(name)) return false;
      if (!isLiteralNonHostService(task.service)) return false;
      if (Array.isArray(task.cmds)) {
        for (const step of task.cmds) {
          if (isPlainRecord(step) && step.service !== undefined && !isLiteralNonHostService(step.service)) {
            return false;
          }
        }
      }
      if (isPlainRecord(task.vars)) {
        for (const variable of Object.values(task.vars)) {
          if (
            isPlainRecord(variable) &&
            typeof variable.sh === "string" &&
            variable.service !== undefined &&
            !isLiteralNonHostService(variable.service)
          ) {
            return false;
          }
        }
      }
    }
  }
  if (Object.hasOwn(fragment, "events") && fragment.events !== undefined) {
    if (!isPlainRecord(fragment.events)) return false;
    for (const steps of Object.values(fragment.events)) {
      if (!Array.isArray(steps)) return false;
      for (const step of steps) {
        if (!isPlainRecord(step)) return false;
        if (step.task !== undefined || step.command !== undefined) return false;
        if (
          (step.cmd !== undefined || typeof step.defer === "string") &&
          !isLiteralNonHostService(step.service)
        ) {
          return false;
        }
      }
    }
  }
  return true;
};

export const decodeCandidate = (content: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content),
    catch: () => invalidManifest("The candidate Landofile must be valid UTF-8."),
  });
