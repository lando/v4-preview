import { realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { withAppMutationLock } from "@lando/engine/operations/app-mutation-lock";
import { assertNoTemplateRun } from "@lando/engine/template-run/journal";
import { findAppRoot } from "@lando/landofile/discovery";
import { classify } from "@lando/landofile/include-source";
import {
  LANDOFILE_LAYER_POSITIONS,
  type PresentLandofileLayer,
  presentLandofileLayers,
} from "@lando/landofile/layers";
import { legacyLoadFailure } from "@lando/landofile/legacy-load-failure";
import { DEFAULT_LANDOFILE_LOAD_POLICY } from "@lando/landofile/load-expression-file";
import { prepareLandofileContent } from "@lando/landofile/source";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import { validationErrorFromCause } from "@lando/landofile/validation";
import { isPathWithin } from "@lando/paths";
import {
  type LandofileParseError,
  type LandofileValidationError,
  TemplateConflictError,
  TemplateTargetError,
} from "@lando/sdk/errors";
import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isLandofileOverride, isPlainRecord } from "@lando/sdk/landofile";
import { LandofileAuthoringFragmentNative } from "@lando/sdk/schema";
import { Effect, Option, Result, Schema } from "effect";
import { type DestinationTarget, admitDestination } from "./destination";
import {
  type ExistingProjectFile,
  type TrackedExistingFiles,
  createTrackedExistingFiles,
} from "./existing-file";
import { templateBatches } from "./files";

export interface AddProjectContext {
  readonly projectTarget: DestinationTarget;
  readonly layers: readonly PresentLandofileLayer[];
  readonly trackedFiles: TrackedExistingFiles;
  readonly existingAppName: string | undefined;
  readonly loadedConfigPaths: ReadonlySet<string>;
}

const unwrapOverride = (value: unknown): unknown => (isLandofileOverride(value) ? value.value : value);

const utf8Text = (file: ExistingProjectFile | undefined): string | undefined => {
  if (file === undefined) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.content);
  } catch {
    return undefined;
  }
};

const isTemplated = (text: string): boolean => {
  const directive = detectTemplateDirective(text);
  return directive !== undefined && directive.engineId !== "none";
};

/** `path` relative to the project with forward slashes, or nothing when it is outside. */
const projectPath = (appRoot: string, path: string): readonly string[] =>
  isPathWithin(appRoot, path) ? [relative(appRoot, path).split(sep).join("/")] : [];

const extractLiteralLocalIncludes = (
  appRoot: string,
  declaringFile: string,
  value: unknown,
): readonly string[] => {
  if (!isPlainRecord(value)) return [];
  const declaringDir = dirname(declaringFile);
  const found: string[] = [];
  const recordSource = (raw: unknown, bases: readonly string[]) => {
    const source = unwrapOverride(raw);
    if (typeof source !== "string" || containsExpressionOpener(source) || classify(source) !== "local") {
      return;
    }
    for (const base of bases) found.push(...projectPath(appRoot, resolve(base, source)));
  };
  const includes = unwrapOverride(value.includes);
  if (Array.isArray(includes)) {
    for (const entry of includes) {
      const item = unwrapOverride(entry);
      if (typeof item === "string") recordSource(item, [declaringDir]);
      else if (isPlainRecord(item)) recordSource(item.source, [declaringDir]);
    }
  }
  const composeIncludes = unwrapOverride(value.include);
  if (Array.isArray(composeIncludes)) {
    for (const entry of composeIncludes) recordSource(entry, [declaringDir]);
  }
  const toolingIncludes = unwrapOverride(value.toolingIncludes);
  if (isPlainRecord(toolingIncludes)) {
    const bases = declaringDir === appRoot ? [appRoot] : [appRoot, declaringDir];
    for (const entry of Object.values(toolingIncludes)) {
      const item = unwrapOverride(entry);
      if (typeof item === "string") recordSource(item, bases);
      else if (isPlainRecord(item)) recordSource(item.file, bases);
    }
  }
  return found;
};

/** Every configuration path a file names as text. A file Lando can't evaluate here may load any of them. */
const extractNamedConfigPaths = (appRoot: string, declaringFile: string, text: string): readonly string[] =>
  text
    .replace(/\\+/gu, "/")
    .split(/["'`,[\]{}()\r\n]/u)
    .flatMap((segment) => [
      // An unquoted YAML value can contain spaces, so try it whole as well as word by word.
      segment
        .replace(/^\s*(?:-\s+|[\w-]+:\s+)*/u, "")
        .replace(/\s+#.*$/u, "")
        .trim(),
      ...segment.split(/\s+/u),
    ])
    .filter((named) => /\.(?:ya?ml|[cm]?[jt]s)$/iu.test(named))
    .flatMap((named) =>
      [appRoot, dirname(declaringFile)].flatMap((base) => projectPath(appRoot, resolve(base, named))),
    );

/** Follow local includes from the Landofile layers to every project file the configuration can load. */
const collectLoadedConfigPaths = Effect.fnUntraced(function* (
  appRoot: string,
  layers: readonly PresentLandofileLayer[],
  existingFiles: TrackedExistingFiles["read"],
) {
  const reached = new Set(layers.map((layer) => relative(appRoot, layer.filePath)));
  // A Set iterates entries added during the loop, so this also visits what each file loads.
  for (const rel of reached) {
    const filePath = join(appRoot, rel);
    const linked = yield* Effect.promise(() => realpath(filePath).catch(() => filePath));
    for (const path of projectPath(appRoot, linked)) reached.add(path);
    const text = yield* existingFiles(rel).pipe(
      Effect.map(utf8Text),
      Effect.orElseSucceed(() => undefined),
    );
    if (text === undefined) continue;
    const prepared =
      /\.ya?ml$/iu.test(rel) && !isTemplated(text)
        ? yield* prepareLandofileContent(filePath, text, {
            appRoot,
            layer: "canonical",
            policy: { ...DEFAULT_LANDOFILE_LOAD_POLICY, allowFileAccess: false },
          }).pipe(Effect.option)
        : Option.none();
    const loaded = Option.isSome(prepared)
      ? extractLiteralLocalIncludes(appRoot, filePath, prepared.value.value.value)
      : extractNamedConfigPaths(appRoot, filePath, text);
    for (const path of loaded) reached.add(path);
  }
  return new Set([...reached].map((rel) => rel.toLowerCase()));
});

const propagateLegacyFailure = Effect.fnUntraced(function* (
  error: LandofileParseError | LandofileValidationError,
  content: string,
  source: { readonly appRoot: string; readonly sourceFile: string; readonly validCanonicalFile?: string },
) {
  const classified = yield* legacyLoadFailure(error, content, source).pipe(Effect.result);
  if (
    Result.isFailure(classified) &&
    (classified.failure._tag === "Lando3LandofileDetected" ||
      classified.failure._tag === "LandofileDialectMixError")
  ) {
    return yield* Effect.fail(classified.failure);
  }
});

const validateLayerForLegacy = Effect.fnUntraced(function* (
  appRoot: string,
  layer: PresentLandofileLayer,
  content: string,
  validCanonicalFile?: string,
) {
  const source = {
    appRoot,
    sourceFile: layer.filePath,
    ...(validCanonicalFile === undefined ? {} : { validCanonicalFile }),
  };
  const prepared = yield* prepareLandofileContent(layer.filePath, content, {
    appRoot,
    layer: layer.layer,
    policy: { ...DEFAULT_LANDOFILE_LOAD_POLICY, allowFileAccess: false },
  }).pipe(Effect.result);
  if (Result.isFailure(prepared)) {
    if (prepared.failure._tag === "LandofileParseError") {
      yield* propagateLegacyFailure(prepared.failure, content, source);
    }
    return { valid: false as const, value: undefined };
  }
  const value = prepared.success.value.value;
  const decoded = Schema.decodeUnknownResult(LandofileAuthoringFragmentNative)(value, {
    onExcessProperty: "error",
  });
  if (Result.isFailure(decoded)) {
    const validationError = validationErrorFromCause(layer.filePath, value, decoded.failure);
    yield* propagateLegacyFailure(validationError, content, source);
    return { valid: false as const, value };
  }
  return { valid: true as const, value };
});

export const resolveAddProjectRoot = Effect.fn("Template.resolveAddProjectRoot")(function* (input: {
  readonly cwd: string;
  readonly policy: DestinationTarget["policy"];
  readonly dryRun: boolean;
}) {
  const discovered = yield* findAppRoot(input.cwd);
  const requestedRoot = discovered ?? input.cwd;
  const projectTarget = yield* admitDestination(requestedRoot, input.policy);
  if (projectTarget.identity === undefined) {
    return yield* Effect.fail(
      new TemplateTargetError({
        destination: requestedRoot,
        message: "The project root must be an existing directory.",
        remediation: "Run `lando create --add` inside an existing project directory.",
      }),
    );
  }
  const projectRoot = projectTarget.root;
  yield* assertNoTemplateRun(projectRoot);
  const batches = yield* templateBatches();
  const journal = yield* batches.readJournal(projectRoot);
  if (journal?.state === "committing" && journal.root === projectRoot) {
    if (input.dryRun) {
      return yield* Effect.fail(
        new TemplateConflictError({
          path: projectRoot,
          message: "Lando recorded a pending file update for this project.",
          remediation: "Run the command without --dry-run to finish the pending update first.",
        }),
      );
    }
    yield* withAppMutationLock(
      { id: "template-run", kind: "user", root: projectRoot },
      Effect.scoped(batches.recover(projectRoot)).pipe(Effect.asVoid),
    );
  }

  const layers = yield* presentLandofileLayers(projectRoot);
  const trackedFiles = createTrackedExistingFiles(projectRoot);
  const existingFiles = trackedFiles.read;

  let hasUnevaluableLayer = false;
  // Probe all layer positions so absent layers are recorded in readConditions; unreadable/symlinked
  // layers are treated as opaque gaps rather than refusing the project.
  for (const position of LANDOFILE_LAYER_POSITIONS) {
    for (const rel of [`${position.basename}.yml`, `${position.basename}.ts`]) {
      const probe = yield* existingFiles(rel).pipe(Effect.result);
      if (Result.isFailure(probe)) hasUnevaluableLayer = true;
    }
  }

  let existingAppName: string | undefined;
  const parsedLayerContents = new Map<string, string>();

  for (const layer of layers) {
    if (layer.filePath.toLowerCase().endsWith(".ts")) {
      hasUnevaluableLayer = true;
      continue;
    }
    const rel = `${layer.basename}.yml`;
    const fileResult = yield* existingFiles(rel).pipe(Effect.result);
    if (Result.isFailure(fileResult)) {
      hasUnevaluableLayer = true;
      continue;
    }
    if (fileResult.success === undefined) continue;
    const text = utf8Text(fileResult.success);
    if (text === undefined || isTemplated(text)) {
      hasUnevaluableLayer = true;
      continue;
    }
    parsedLayerContents.set(layer.filePath, text);
  }

  const canonicalLayer = layers.find((layer) => layer.layer === "canonical");
  const canonicalContent =
    canonicalLayer !== undefined ? parsedLayerContents.get(canonicalLayer.filePath) : undefined;
  const canonicalResult =
    canonicalLayer !== undefined && canonicalContent !== undefined
      ? yield* validateLayerForLegacy(projectRoot, canonicalLayer, canonicalContent)
      : undefined;
  const canonicalValid = canonicalResult?.valid === true;

  const validCanonicalFile = canonicalValid ? join(projectRoot, ".lando.yml") : undefined;
  for (const layer of layers) {
    const content = parsedLayerContents.get(layer.filePath);
    if (content === undefined) continue;
    const result =
      layer.layer === "canonical" && canonicalResult !== undefined
        ? canonicalResult
        : yield* validateLayerForLegacy(projectRoot, layer, content, validCanonicalFile);
    if (hasUnevaluableLayer) continue;
    // A layer that could not be read may set the name, so a lower layer's name is not the app's.
    if (!result.valid && result.value === undefined) existingAppName = undefined;
    if (isPlainRecord(result.value) && Object.hasOwn(result.value, "name")) {
      const rawName = result.value.name;
      existingAppName =
        typeof rawName === "string" && !containsExpressionOpener(rawName) ? rawName : undefined;
    }
  }

  return {
    projectTarget,
    layers,
    trackedFiles,
    existingAppName,
    loadedConfigPaths: yield* collectLoadedConfigPaths(projectRoot, layers, existingFiles),
  } satisfies AddProjectContext;
});
