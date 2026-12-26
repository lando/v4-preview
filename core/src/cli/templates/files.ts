import type { BigIntStats } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { canonicalMissingAppRoot, withAppMutationLock } from "@lando/engine/operations/app-mutation-lock";
import { LANDOFILE_LAYER_POSITIONS } from "@lando/landofile/layers";
import { type BatchRequest, makeManagedFileBatches } from "@lando/managed-file/batch";
import { createStaged, inspectNewDestination, isCreateStageName } from "@lando/managed-file/staged-create";
import { isPathWithin } from "@lando/paths";
import { isHomeRelativeSource, parseLocalSourceLocator } from "@lando/scaffold/local-source-locator";
import {
  type CompiledTemplateSource,
  applyInheritedRuleUpdates,
  compileLocalTemplateChild,
  compileTemplateDeclarations,
  invalidManifest,
  parseTemplateSource,
  qualifyTemplateName,
  refuseSecretAnswers,
  requiredTemplateStepId,
  secretQuestionNames,
  templateStepId,
  validateStepIds,
  validateTemplateApplication,
} from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import {
  ManagedFileTransactionError,
  TemplateConflictError,
  type TemplateManifestError,
  TemplatePolicyError,
  TemplateSourceError,
  type TemplateTargetError,
  isErrnoCode,
} from "@lando/sdk/errors";
import type { TemplateProvenance, TemplateSource } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Result } from "effect";
import { isSafePathSegment } from "../../plugins/authoring-kit/path-segment";
import { initOptionPrompts } from "../commands/init-option-answers";
import { projectRecipeQuestions, recipeQuestions, resolveTemplateRecipe } from "./lando-recipe";

export const conflict = (
  path: string,
  options?: { readonly mode?: "new" | "add"; readonly fragment?: boolean },
) =>
  new TemplateConflictError({
    path,
    message: `Template output conflicts with ${path}.`,
    remediation: options?.fragment
      ? "Pass --name <instance> to choose a different fragment name, or move the existing file."
      : options?.mode === "add"
        ? "Move the existing file or choose another destination. If the template names this file after the instance, pass a different --name."
        : "Choose another destination or change the template.",
  });
export const policy = (path: string) =>
  new TemplatePolicyError({
    message: `Refused unsafe template path ${path}.`,
    remediation: "Use ordinary files and relative paths without links or reserved names.",
  });
const sourceError = (kind: TemplateSourceError["kind"]) =>
  new TemplateSourceError({
    kind,
    message: "Expected a readable local template directory.",
    remediation: "Use a local path such as ./starter with a template.yml file.",
  });
const io = <T>(read: () => Promise<T>) => Effect.tryPromise({ try: read, catch: () => sourceError("read") });
const statIfPresent = (path: string) =>
  lstat(path).catch((error: unknown) => {
    if (isErrnoCode(error, "ENOENT")) return undefined;
    throw error;
  });
const stat = (path: string) => io(() => statIfPresent(path));
/** The root Landofile a template can write. */
export const TEMPLATE_LANDOFILE = ".lando.yml";

const reservedFiles = new Set([
  ...LANDOFILE_LAYER_POSITIONS.flatMap(({ basename }) => [
    `${basename}.yml`,
    `${basename}.ts`,
    `${basename}.yaml`,
  ]),
  ".lando.lock.yml",
  ".lando.stop",
]);

const reservedDirectory = (parts: readonly string[]) =>
  parts.includes(".git") || parts.some((part, i) => part === ".lando" && parts[i + 1] === "scripts");

export type TemplateDirectoryIdentity = Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">;

export const sameDestination = (left: TemplateDirectoryIdentity, right: TemplateDirectoryIdentity) =>
  left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;

export const observeDestination = Effect.fnUntraced(function* (directory: string) {
  if (reservedDirectory(directory.toLowerCase().split(sep))) return yield* Effect.fail(policy(directory));
  const info = yield* Effect.tryPromise({
    try: () =>
      lstat(directory, { bigint: true }).catch((error: unknown) => {
        if (isErrnoCode(error, "ENOENT")) return undefined;
        throw error;
      }),
    catch: () => conflict(directory),
  });
  if (!info) return { status: "missing" as const, identity: undefined };
  if (info.isSymbolicLink()) return yield* Effect.fail(policy(directory));
  if (!info.isDirectory()) return yield* Effect.fail(conflict(directory));
  const { occupant } = yield* Effect.tryPromise({
    try: () => inspectNewDestination(directory),
    catch: () => conflict(directory),
  });
  const { dev, ino, birthtimeNs } = info;
  return {
    status: occupant === undefined ? ("empty" as const) : ("occupied" as const),
    identity: { dev, ino, birthtimeNs },
  };
});

/** Check the output path policy independently of whether the destination exists. */
export const checkOutputPath = Effect.fnUntraced(function* (path: string) {
  const parts = path.split("/");
  const normalized = path.toLowerCase().split("/");
  if (
    !parts.every(isSafePathSegment) ||
    reservedDirectory(normalized) ||
    // A folder that holds nothing else would count as empty, and the next create there would delete it.
    parts.some(isCreateStageName) ||
    reservedFiles.has(normalized.at(-1) ?? "")
  )
    return yield* Effect.fail(policy(path));
});

/** Also refuse an existing file at the path. Only an existing project has any while planning. */
export const checkOutput = Effect.fnUntraced(function* (root: string, path: string, mode: "new" | "add") {
  yield* checkOutputPath(path);
  if (mode === "new") return;
  const parts = path.split("/");
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const info = yield* stat(current);
    if (!info) return;
    if (info.isSymbolicLink()) return yield* Effect.fail(policy(path));
    if (i === parts.length - 1 || !info.isDirectory()) return yield* Effect.fail(conflict(path, { mode }));
  }
});

export const bundledTemplate = Effect.fnUntraced(function* (id: string) {
  const template = yield* Effect.promise(async () => {
    const { findBundledTemplate } = await import("@lando/scaffold/bundled-templates");
    return findBundledTemplate(id);
  });
  if (template === undefined) return undefined;
  const part = template.source.lando;
  if (part?.recipe === undefined) return { kind: "bundled" as const, ...template };
  if (typeof part.recipe !== "string" || parseLocalSourceLocator(part.recipe)?.kind !== "bare")
    return yield* invalidManifest("A bundled template recipe must name a bundled recipe ID.");
  const recipe = yield* resolveTemplateRecipe(part.recipe, ".");
  const {
    questions,
    recipeConstraints,
    recipeInitialResolved,
    recipeHiddenOptions,
    expressionMappedDependents,
  } = yield* recipeQuestions(recipe, part, template.source.questions);
  const rules = template.source.rules.map(({ mode, ...rule }) => ({
    ...rule,
    ...(mode === undefined ? {} : { mode: mode.toString(8).padStart(4, "0") }),
  }));
  const source = compileTemplateDeclarations({ ...template.source, questions, rules }, false, "bundled");
  if (Result.isFailure(source)) return yield* source.failure;
  return {
    kind: "bundled" as const,
    ...template,
    source: source.success,
    recipe,
    recipeQuestionNames: questions.slice(template.source.questions.length).map(({ name }) => name),
    recipeConstraints,
    recipeInitialResolved,
    recipeHiddenOptions,
    expressionMappedDependents,
  };
});

type BundledTemplate = NonNullable<Effect.Success<ReturnType<typeof bundledTemplate>>>;
type NestedStep = Extract<CompiledTemplateSource["steps"][number], { readonly template: string }>;
type NestedTemplate = { readonly step: NestedStep; readonly template: LoadedTemplate };

type LocalTemplate = {
  readonly kind: "local";
  readonly root: string;
  readonly source: CompiledTemplateSource;
  readonly parent: TemplateSourceOrigin | undefined;
  readonly recipe?: Effect.Success<ReturnType<typeof resolveTemplateRecipe>>;
  readonly recipeQuestionNames?: readonly string[];
  readonly recipeConstraints?: Effect.Success<ReturnType<typeof recipeQuestions>>["recipeConstraints"];
  readonly recipeInitialResolved?: Effect.Success<
    ReturnType<typeof recipeQuestions>
  >["recipeInitialResolved"];
  readonly recipeHiddenOptions?: Effect.Success<ReturnType<typeof recipeQuestions>>["recipeHiddenOptions"];
  readonly expressionMappedDependents?: Effect.Success<
    ReturnType<typeof recipeQuestions>
  >["expressionMappedDependents"];
  readonly inheritedAssets?: ReadonlyMap<number, InheritedAssets>;
  readonly requirementsRoot?: string;
  readonly conflictsRoot?: string;
};

type InheritedAssets = {
  readonly source: TemplateSourceOrigin;
  readonly rules: CompiledTemplateSource["rules"];
};

type TemplateSourceOrigin = BundledTemplate | LocalTemplate;

/** One file a Git or reviewed-index template admitted: its output path is fixed and its read is hardened. */
export interface AdmittedFile {
  readonly path: string;
  readonly rendered: boolean;
  readonly read: Effect.Effect<Uint8Array, TemplatePolicyError>;
}

/** A Git or reviewed-index template, reduced at admission to literal questions and a static file list. */
export interface RemoteTemplate {
  readonly kind: "remote";
  readonly provenance: Extract<TemplateProvenance, { readonly kind: "git" | "index" }>;
  readonly source: CompiledTemplateSource;
  readonly files: readonly AdmittedFile[];
  readonly renderError: (error: TemplateManifestError) => TemplateManifestError;
  readonly runnableDigest: string;
}

export type LoadedTemplate =
  | BundledTemplate
  | (LocalTemplate & {
      readonly children: ReadonlyMap<string, NestedTemplate>;
      readonly conflicts?: ReadonlyMap<string, TemplateSourceOrigin>;
    })
  | RemoteTemplate;

const loadLocalDeclaration = Effect.fn("Template.loadDeclaration")(function* (
  requestedRoot: string,
  acquisitionRoot?: string,
) {
  if (!(yield* stat(requestedRoot))?.isDirectory())
    return yield* invalidManifest("Missing template.yml or invalid source directory.");
  const root = yield* io(() => realpath(requestedRoot));
  if (acquisitionRoot !== undefined && !isPathWithin(acquisitionRoot, root))
    return yield* invalidManifest("A nested template locator must stay inside its acquisition root.");
  const manifest = join(root, "template.yml");
  if (!(yield* stat(manifest))?.isFile())
    return yield* Effect.fail(invalidManifest("Missing template.yml or invalid source directory."));
  const content = yield* io(() => readFile(manifest, "utf8"));
  const files = yield* stat(join(root, "files"));
  if (files && !files.isDirectory()) return yield* Effect.fail(policy("files"));
  const parsed = parseTemplateSource(content, "local");
  if (Result.isFailure(parsed)) return yield* Effect.fail(parsed.failure);
  const part = parsed.success.lando;
  const recipe = part?.recipe === undefined ? undefined : yield* resolveTemplateRecipe(part.recipe, root);
  const authored = parsed.success.questions ?? [];
  const prompts = authored.filter((question) => "type" in question);
  const recipeResult =
    recipe === undefined || part === undefined ? undefined : yield* recipeQuestions(recipe, part, prompts);
  const questions = recipeResult === undefined ? prompts : recipeResult.questions;
  const recipeQuestionNames = questions.slice(prompts.length).map(({ name }) => name);
  const declaration =
    recipe === undefined
      ? parsed.success
      : {
          ...parsed.success,
          questions: [...authored.filter((question) => "drop" in question), ...questions],
        };
  return {
    root,
    declaration,
    recipe,
    recipeQuestionNames,
    ...(recipeResult === undefined
      ? {}
      : {
          recipeConstraints: recipeResult.recipeConstraints,
          recipeInitialResolved: recipeResult.recipeInitialResolved,
          recipeHiddenOptions: recipeResult.recipeHiddenOptions,
          expressionMappedDependents: recipeResult.expressionMappedDependents,
        }),
    hasDefaultFiles: files !== undefined,
  };
});

type TemplateLoadError = Effect.Error<ReturnType<typeof loadLocalDeclaration>> | TemplateManifestError;

const loadTemplateSource = Effect.fn("Template.loadSource")(function* (
  ref: string,
  cwd: string,
  home: string,
  acquisitionRoot?: string,
  inheritance: readonly string[] = [],
): Effect.fn.Return<TemplateSourceOrigin, TemplateLoadError> {
  const locator = parseLocalSourceLocator(ref);
  if (locator?.kind === "bare") {
    const bundled = yield* bundledTemplate(locator.name);
    if (bundled === undefined)
      return yield* new TemplateSourceError({
        kind: "unknown-template",
        message: `No bundled template is named "${locator.name}".`,
        remediation: "Run lando templates to see bundled IDs or pass a local template directory.",
      });
    return bundled;
  }
  if (locator?.kind !== "local") return yield* sourceError("invalid-locator");
  const requestedRoot = isHomeRelativeSource(locator.path)
    ? resolve(home, locator.path.slice(2))
    : resolve(cwd, locator.path);
  const {
    root,
    declaration,
    recipe,
    recipeQuestionNames,
    recipeConstraints,
    recipeInitialResolved,
    recipeHiddenOptions,
    expressionMappedDependents,
    hasDefaultFiles,
  } = yield* loadLocalDeclaration(requestedRoot, acquisitionRoot);
  if (inheritance.includes(root)) return yield* invalidManifest("Template inheritance cannot form a cycle.");
  const parentRef = declaration.extends;
  if (parentRef === undefined) {
    // Without extends, the local reader uses the ordinary authored declaration schema.
    const compiled = compileTemplateDeclarations(declaration as TemplateSource, hasDefaultFiles);
    if (Result.isFailure(compiled)) return yield* compiled.failure;
    return {
      kind: "local",
      root,
      source: compiled.success,
      parent: undefined,
      ...(recipe === undefined
        ? {}
        : {
            recipe,
            recipeQuestionNames,
            ...(recipeConstraints === undefined ? {} : { recipeConstraints }),
            ...(recipeInitialResolved === undefined ? {} : { recipeInitialResolved }),
            ...(recipeHiddenOptions === undefined ? {} : { recipeHiddenOptions }),
            ...(expressionMappedDependents === undefined ? {} : { expressionMappedDependents }),
          }),
    };
  }
  if (inheritance.length >= 3)
    return yield* invalidManifest("Template inheritance is limited to three parents.");
  if (parentRef === "plugin")
    return yield* invalidManifest(
      "The bundled plugin template includes a local authoring kit and cannot be extended.",
    );
  const parent = yield* loadTemplateSource(parentRef, root, home, acquisitionRoot ?? root, [
    ...inheritance,
    root,
  ]).pipe(
    mapFailures((error) =>
      error._tag === "TemplateSourceError"
        ? invalidManifest(`No parent template is named ${parentRef}.`)
        : error,
    ),
  );
  const inheritedRecipeQuestions = "recipeQuestionNames" in parent ? (parent.recipeQuestionNames ?? []) : [];
  const replacesLandoPart = declaration.lando !== undefined;
  const parentSource =
    replacesLandoPart && inheritedRecipeQuestions.length > 0
      ? {
          ...parent.source,
          questions: parent.source.questions.filter(({ name }) => !inheritedRecipeQuestions.includes(name)),
        }
      : parent.source;
  const childQuestions = declaration.questions ?? [];
  const collision = replacesLandoPart
    ? recipeQuestionNames.find(
        (name) =>
          parentSource.questions.some((question) => question.name === name) &&
          !childQuestions.some((question) => question.name === name && "drop" in question),
      )
    : inheritedRecipeQuestions.find((name) =>
        childQuestions.some((question) => question.name === name && "type" in question),
      );
  if (collision !== undefined)
    return yield* invalidManifest(
      `Template question ${collision} conflicts with a recipe option. Map that recipe option explicitly.`,
    );
  const composed = compileLocalTemplateChild(declaration, parentSource, hasDefaultFiles);
  if (Result.isFailure(composed)) return yield* composed.failure;
  const { source, parentStepIndices, ruleUpdates } = composed.success;
  const secrets = secretQuestionNames(source.questions);
  const inheritedAssets = new Map<number, InheritedAssets>();
  for (const [index, parentIndex] of parentStepIndices) {
    const inherited = parent.kind === "local" ? parent.inheritedAssets?.get(parentIndex) : undefined;
    const rules = applyInheritedRuleUpdates(inherited?.rules ?? parent.source.rules, ruleUpdates);
    // Inherited rules run in this template's scope, whose question can now be secret.
    for (const { when } of rules) {
      if (when === undefined) continue;
      const allowed = refuseSecretAnswers(when, secrets);
      if (Result.isFailure(allowed)) return yield* allowed.failure;
    }
    inheritedAssets.set(index, { source: inherited?.source ?? parent, rules });
  }
  const compiledRecipe = !replacesLandoPart && "recipe" in parent ? parent.recipe : recipe;
  const compiledRecipeQuestions = replacesLandoPart
    ? recipeQuestionNames
    : inheritedRecipeQuestions.filter(
        (name) => !declaration.questions?.some((question) => question.name === name),
      );
  const droppedRecipeNames =
    compiledRecipe !== undefined && !replacesLandoPart
      ? (() => {
          const mappedKeys = new Set(Object.keys(source.lando?.options ?? {}));
          const survivingSet = new Set(compiledRecipeQuestions);
          return new Set(
            initOptionPrompts(compiledRecipe.manifest)
              .map(({ name }) => name)
              .filter((name) => !mappedKeys.has(name) && !survivingSet.has(name)),
          );
        })()
      : new Set<string>();
  const projectedInherited =
    compiledRecipe !== undefined && !replacesLandoPart && droppedRecipeNames.size > 0
      ? yield* projectRecipeQuestions(compiledRecipe, source.lando?.options, droppedRecipeNames)
      : undefined;
  const effectiveSource =
    projectedInherited === undefined
      ? source
      : {
          ...source,
          questions: source.questions.map(
            (question) => projectedInherited.questionByName.get(question.name) ?? question,
          ),
        };
  const compiledRecipeConstraints =
    projectedInherited !== undefined
      ? projectedInherited.recipeConstraints
      : !replacesLandoPart && "recipeConstraints" in parent
        ? parent.recipeConstraints
        : recipeConstraints;
  const compiledRecipeInitialResolved =
    projectedInherited !== undefined
      ? projectedInherited.recipeInitialResolved
      : !replacesLandoPart && "recipeInitialResolved" in parent
        ? parent.recipeInitialResolved
        : recipeInitialResolved;
  const compiledRecipeHiddenOptions =
    projectedInherited !== undefined
      ? projectedInherited.recipeHiddenOptions
      : !replacesLandoPart && "recipeHiddenOptions" in parent
        ? parent.recipeHiddenOptions
        : recipeHiddenOptions;
  const compiledExpressionDependents =
    projectedInherited !== undefined
      ? projectedInherited.expressionMappedDependents
      : !replacesLandoPart && "expressionMappedDependents" in parent
        ? parent.expressionMappedDependents
        : expressionMappedDependents;
  return {
    kind: "local",
    root,
    source: effectiveSource,
    parent,
    inheritedAssets,
    ...(parent.kind === "local" && declaration.requires?.templates === undefined
      ? { requirementsRoot: parent.requirementsRoot ?? parent.root }
      : {}),
    ...(parent.kind === "local" && declaration.conflicts === undefined
      ? { conflictsRoot: parent.conflictsRoot ?? parent.root }
      : {}),
    ...(compiledRecipe === undefined
      ? {}
      : {
          recipe: compiledRecipe,
          recipeQuestionNames: compiledRecipeQuestions,
          ...(compiledRecipeConstraints === undefined
            ? {}
            : { recipeConstraints: compiledRecipeConstraints }),
          ...(compiledRecipeInitialResolved === undefined
            ? {}
            : { recipeInitialResolved: compiledRecipeInitialResolved }),
          ...(compiledRecipeHiddenOptions === undefined
            ? {}
            : { recipeHiddenOptions: compiledRecipeHiddenOptions }),
          ...(compiledExpressionDependents === undefined
            ? {}
            : { expressionMappedDependents: compiledExpressionDependents }),
        }),
  };
});

const bindTemplateApplications = Effect.fnUntraced(function* (
  loaded: Effect.Success<ReturnType<typeof loadTemplateSource>>,
  home: string,
  acquisitionRoot: string,
  ancestors: readonly string[],
): Effect.fn.Return<LoadedTemplate, TemplateLoadError> {
  if (loaded.kind === "bundled") return loaded;
  if (ancestors.includes(loaded.root))
    return yield* invalidManifest("Template applications cannot form a cycle.");
  if (ancestors.length > 15) return yield* invalidManifest("Template applications are nested too deeply.");
  const children = new Map<string, NestedTemplate>();
  for (const [index, step] of loaded.source.steps.entries()) {
    if (!("template" in step)) continue;
    const id = templateStepId(step, index);
    const owner = loaded.inheritedAssets?.get(index)?.source;
    const dependency =
      index < (loaded.source.requires?.templates?.length ?? 0) &&
      id === requiredTemplateStepId(step.template, index);
    const sourceDirectory =
      owner?.kind === "local"
        ? owner.root
        : dependency
          ? (loaded.requirementsRoot ?? loaded.root)
          : loaded.root;
    if (step.template === "plugin")
      return yield* invalidManifest(
        `Step ${step.id}: the bundled plugin template includes an authoring kit and must be created directly with lando create plugin.`,
      );
    const child = yield* loadTemplateSource(step.template, sourceDirectory, home, acquisitionRoot).pipe(
      mapFailures((error) =>
        error._tag === "TemplateSourceError"
          ? invalidManifest(`Step ${id}: no bundled template or local directory is named ${step.template}.`)
          : error,
      ),
    );
    const admission = validateTemplateApplication(step, child.source);
    if (Result.isFailure(admission)) return yield* admission.failure;
    const template = yield* bindTemplateApplications(child, home, acquisitionRoot, [
      ...ancestors,
      loaded.root,
    ]);
    children.set(id, { step, template });
  }
  const conflicts = new Map<string, TemplateSourceOrigin>();
  for (const locator of loaded.source.conflicts ?? []) {
    const other = yield* loadTemplateSource(
      locator,
      loaded.conflictsRoot ?? loaded.root,
      home,
      acquisitionRoot,
    ).pipe(
      mapFailures((error) =>
        error._tag === "TemplateSourceError"
          ? invalidManifest(`No template is named ${locator} in conflicts.`)
          : error,
      ),
    );
    conflicts.set(locator, other);
  }
  return { ...loaded, children, conflicts };
});

function* applicationStepIds(template: LoadedTemplate, prefix?: string): Generator<string> {
  for (const [index, step] of template.source.steps.entries()) yield templateStepId(step, index, prefix);
  if (template.kind === "local") {
    for (const [id, child] of template.children)
      yield* applicationStepIds(child.template, qualifyTemplateName(id, prefix));
  }
}

export const loadTemplate = Effect.fn("Template.load")(function* (
  ref: string,
  cwd: string,
  home: string,
): Effect.fn.Return<LoadedTemplate, TemplateLoadError> {
  const loaded = yield* loadTemplateSource(ref, cwd, home);
  if (loaded.kind === "bundled") return loaded;
  const composed = yield* bindTemplateApplications(loaded, home, loaded.root, []);
  const unique = validateStepIds([...applicationStepIds(composed)]);
  if (Result.isFailure(unique)) return yield* unique.failure;
  return composed;
});

export const inventory = Effect.fn("Template.inventory")(function* (
  root: string,
  directory: string,
  mergeOnly: boolean,
) {
  let base = root;
  for (const part of directory.split("/")) {
    if (!isSafePathSegment(part)) return yield* Effect.fail(policy(directory));
    base = join(base, part);
    const info = yield* stat(base);
    if (!info && directory === "files" && mergeOnly) return [];
    if (!info?.isDirectory()) return yield* Effect.fail(policy(directory));
  }
  const paths: string[] = [];
  const folders = [""];
  for (const folder of folders) {
    const names = yield* io(() => readdir(join(base, folder)));
    for (const name of names.sort()) {
      const path = folder + name;
      const info = yield* stat(join(base, path));
      if (info?.isDirectory()) folders.push(`${path}/`);
      else if (info?.isFile()) paths.push(path);
      else return yield* Effect.fail(policy(path));
    }
  }
  return paths;
});

const readBytes = (path: string) => io(() => readFile(path));

type StepAssets =
  | {
      readonly kind: "authored";
      readonly paths: readonly string[];
      readonly read: (file: string) => Effect.Effect<Uint8Array, TemplateSourceError | TemplatePolicyError>;
    }
  | {
      readonly kind: "admitted";
      readonly files: readonly AdmittedFile[];
      readonly renderError: RemoteTemplate["renderError"];
    };

/** The files a step reads: an authored directory, or the list a remote template admitted. */
export const templateAssets = Effect.fnUntraced(function* (
  owner: TemplateSourceOrigin | RemoteTemplate,
  directory: string,
  mergeOnly: boolean,
): Effect.fn.Return<StepAssets, TemplateSourceError | TemplatePolicyError> {
  switch (owner.kind) {
    case "local": {
      const base = join(owner.root, directory);
      return {
        kind: "authored",
        paths: yield* inventory(owner.root, directory, mergeOnly),
        read: (file) => readBytes(join(base, file)),
      };
    }
    case "bundled": {
      const entries = owner.directories.get(directory);
      if (entries === undefined) return yield* policy(directory);
      return {
        kind: "authored",
        paths: [...entries.keys()],
        read: (file) => {
          const stored = entries.get(file);
          return stored === undefined
            ? Effect.fail(policy(file))
            : Effect.succeed(Buffer.from(stored, "base64"));
        },
      };
    }
    case "remote":
      return { kind: "admitted", files: owner.files, renderError: owner.renderError };
    default:
      return owner satisfies never;
  }
});

export interface OccupiedFile {
  readonly digest: string;
  readonly mode: number;
}

export interface Output {
  readonly path: string;
  readonly content: Uint8Array;
  readonly action: "copy" | "render" | "merge";
  readonly replaced?: boolean;
  readonly mode?: number;
  /** The bytes can hold secret answers: publish them owner-only and never report a digest or size. */
  readonly secret?: true;
  readonly landoOrigin?: "minimal" | "recipe" | "fragment";
  readonly expectedBeforeDigest?: string;
  /** The existing file at the path of a planned create. The plan settles it before publication. */
  readonly occupied?: OccupiedFile;
  /** Lines this run adds, for a file that existed before the run and for the Landofile and its fragment. */
  readonly added?: readonly string[];
}

const withTemplateMutation = <A, E, R>(
  root: string,
  body: Effect.Effect<A, E, R>,
  verifyDestination: Effect.Effect<void, TemplateTargetError> = Effect.void,
) =>
  withAppMutationLock(
    { id: "template-run", kind: "user", root },
    Effect.gen(function* () {
      yield* verifyDestination;
      if ((yield* canonicalMissingAppRoot(root)) !== root) return yield* Effect.fail(policy(root));
      return yield* body;
    }),
  );

export const templateBatches = Effect.fnUntraced(function* () {
  const paths = yield* PathsService;
  const privateFileAccess = yield* PrivateFileAccessService;
  return makeManagedFileBatches({
    journalRoot: () => paths.roots.userDataRoot,
    privateFileAccess,
    backupRetention: "transaction",
  });
});

const templateBatchRequest = (
  appRoot: string,
  outputs: readonly Output[],
  readConditions?: BatchRequest["readConditions"],
): BatchRequest => ({
  appRoot,
  ...(readConditions === undefined || readConditions.length === 0 ? {} : { readConditions }),
  operations: outputs.map(({ path, content, mode, expectedBeforeDigest, secret }) =>
    expectedBeforeDigest !== undefined
      ? {
          kind: "write" as const,
          path,
          content,
          ...(mode === undefined ? {} : { mode }),
          expectedBefore: { present: true as const, digest: expectedBeforeDigest },
        }
      : {
          kind: "create" as const,
          path,
          content,
          ...(mode === undefined ? {} : { mode }),
          ...(secret === undefined ? {} : { secret }),
        },
  ),
});

/** Publish a new project. The destination stays as it was unless the whole project lands. */
export const publish = <E = never, R = never>(
  root: string,
  outputs: readonly Output[],
  options: {
    readonly verifyDestination?: Effect.Effect<void, TemplateTargetError>;
    /** Adds files to the folder the project is built in, once `outputs` are written there. */
    readonly fill?: (stage: string) => Effect.Effect<void, E, R>;
  } = {},
) =>
  withTemplateMutation(
    root,
    Effect.gen(function* () {
      const paths = yield* PathsService;
      yield* createStaged({
        root,
        files: outputs,
        last: TEMPLATE_LANDOFILE,
        fill: options.fill,
        journalRoot: paths.roots.userDataRoot,
        privateFileAccess: yield* PrivateFileAccessService,
      });
    }),
    options.verifyDestination,
  ).pipe(
    mapFailures((error) =>
      error instanceof ManagedFileTransactionError && error.reason === "conflict"
        ? conflict(error.path)
        : error,
    ),
  );

export const publishAdd = (
  projectRoot: string,
  outputs: readonly Output[],
  verifyProject: Effect.Effect<void, TemplateTargetError>,
  readConditions?: BatchRequest["readConditions"],
) =>
  withTemplateMutation(
    projectRoot,
    Effect.gen(function* () {
      if (outputs.length === 0) return;
      const batches = yield* templateBatches();
      yield* batches
        .run(templateBatchRequest(projectRoot, outputs, readConditions))
        .pipe(
          mapFailures((error) =>
            error.reason === "conflict" ? conflict(error.path, { mode: "add" }) : error,
          ),
        );
    }),
    verifyProject,
  );
