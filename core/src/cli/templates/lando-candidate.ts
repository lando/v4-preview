import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { LANDOFILE_LAYER_POSITIONS } from "@lando/landofile/layers";
import { composeProjectLandofileDocument } from "@lando/landofile/root-compile";
import { landofileSourceDigest } from "@lando/landofile/source-file";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import { isPathWithin } from "@lando/paths";
import { invalidManifest } from "@lando/scaffold/template";
import { TemplateManifestError } from "@lando/sdk/errors";
import { isPlainRecord, landofilePolicyPath, resolveLayerMergeRule } from "@lando/sdk/landofile";
import { LandofileShape } from "@lando/sdk/schema";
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
  isPlainRecord(value) && Array.isArray(value.includes) && value.includes.length > 0;

const HOST_CODE_KEYS = ["tooling", "toolingDefaults", "events"];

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
    {
      offlineComparison: {
        onSkipNonLocalInclude: () => {
          skippedNonLocal = true;
        },
      },
    },
  ).pipe(Effect.result);

  if (Result.isFailure(composed)) return { status: "failed" as const, hasGap: true };
  const document = composed.success;
  // Composition merges only the variants that apply without an environment, so another run may add more.
  const { skippedTooling = [], skippedVariantKeys = [] } = document.provenance;
  return {
    status: "composed" as const,
    document,
    variantTasks: new Set(skippedTooling),
    hasGap:
      hasOpaqueLayer ||
      skippedNonLocal ||
      skippedVariantKeys.some((key) => HOST_CODE_KEYS.includes(key)) ||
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
    { offlineComparison: { onSkipNonLocalInclude: () => undefined } },
  );
});

export const invalidAddLandoCandidate = (
  root: string,
  error: Effect.Error<ReturnType<typeof composeAddLandoAfter>>,
) => {
  const failures = error._tag === "LandofileLoadError" ? error.failures : [error];
  for (const failure of failures) {
    if (failure._tag !== "LandofileValidationError") continue;
    for (const issue of failure.issues) {
      const isExpressionRefusal = issue.rule === "unsupported-expression";
      if (!isExpressionRefusal && issue.rule !== "landofile.validation") continue;
      if (!issue.source || !("file" in issue.source)) continue;
      const { file, path } = issue.source;
      const index = path.at(-1);
      if (typeof index !== "number" || !isPathWithin(root, file)) continue;
      const { descriptor } = resolveLayerMergeRule(LandofileShape, landofilePolicyPath(path.slice(0, -1)));
      if (descriptor.kind !== "assignments") continue;
      const field = descriptor.syntax === "args" ? "build.args" : descriptor.syntax;
      const location = relative(root, file) + (issue.line === undefined ? "" : `:${issue.line}`);
      const message = isExpressionRefusal
        ? `Unsupported expression in the ${field} list at ${JSON.stringify(location)} (index ${index}).`
        : `The template cannot merge the project ${field} list at ${JSON.stringify(location)} (index ${index}).`;
      const entries =
        descriptor.syntax === "labels" ? "label names or KEY=value entries" : "KEY=value entries";
      return new TemplateManifestError({
        message,
        issues: [{ path: [index], message }],
        remediation: isExpressionRefusal
          ? "Use a literal KEY=value entry. For a supported value expression, switch to a mapping (KEY: value) and keep the key literal."
          : `Use ${entries} with nonempty, nonreserved names, or use a mapping. Run lando app:config:lint for details.`,
      });
    }
  }
  return invalidManifest("The template produced an invalid Landofile configuration.");
};

export const decodeCandidate = (content: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content),
    catch: () => invalidManifest("The candidate Landofile must be valid UTF-8."),
  });
