import type { BigIntStats } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rmdir } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { canonicalMissingAppRoot, withAppMutationLock } from "@lando/engine/operations/app-mutation-lock";
import { assertNoTemplateRun } from "@lando/engine/template-run/journal";
import { LANDOFILE_LAYER_POSITIONS } from "@lando/landofile/layers";
import { type BatchCheckpoint, type BatchRequest, makeManagedFileBatches } from "@lando/managed-file/batch";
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
import { Effect, Exit, Result } from "effect";
import { isSafePathSegment } from "../../plugins/authoring-kit/path-segment";
import { CliInvocation } from "../../runtime/invocation-context";
import { recipeQuestions, resolveTemplateRecipe } from "./lando-recipe";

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
  const names = yield* Effect.tryPromise({
    try: () => readdir(directory),
    catch: () => conflict(directory),
  });
  const { dev, ino, birthtimeNs } = info;
  return {
    status: names.length > 0 ? ("occupied" as const) : ("empty" as const),
    identity: { dev, ino, birthtimeNs },
  };
});

export const inspectDestination = (directory: string) =>
  observeDestination(directory).pipe(Effect.map(({ status }) => status));

/** Creation only owns an absent or empty directory. Repeat this check under the mutation lock. */
export const checkDestination = Effect.fnUntraced(function* (directory: string) {
  const status = yield* inspectDestination(directory);
  if (status === "occupied") return yield* Effect.fail(conflict(directory));
  return status === "empty";
});

/** Check the output path policy independently of whether the destination exists. */
export const checkOutputPath = Effect.fnUntraced(function* (_root: string, path: string) {
  const parts = path.split("/");
  const normalized = path.toLowerCase().split("/");
  if (
    !parts.every(isSafePathSegment) ||
    reservedDirectory(normalized) ||
    reservedFiles.has(normalized.at(-1) ?? "")
  )
    return yield* Effect.fail(policy(path));
});

export const checkOutput = Effect.fnUntraced(function* (
  root: string,
  path: string,
  mode: "new" | "add" = "new",
) {
  yield* checkOutputPath(root, path);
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
  const questions = yield* recipeQuestions(recipe, part, template.source.questions);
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
  const questions =
    recipe === undefined || part === undefined ? prompts : yield* recipeQuestions(recipe, part, prompts);
  const recipeQuestionNames = questions.slice(prompts.length).map(({ name }) => name);
  const declaration =
    recipe === undefined
      ? parsed.success
      : {
          ...parsed.success,
          questions: [...authored.filter((question) => "drop" in question), ...questions],
        };
  return { root, declaration, recipe, recipeQuestionNames, hasDefaultFiles: files !== undefined };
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
  const { root, declaration, recipe, recipeQuestionNames, hasDefaultFiles } = yield* loadLocalDeclaration(
    requestedRoot,
    acquisitionRoot,
  );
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
      ...(recipe === undefined ? {} : { recipe, recipeQuestionNames }),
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
  return {
    kind: "local",
    root,
    source,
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
      : { recipe: compiledRecipe, recipeQuestionNames: compiledRecipeQuestions }),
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

export const withTemplateMutation = <A, E, R>(
  root: string,
  body: Effect.Effect<A, E, R>,
  verifyDestination: Effect.Effect<void, TemplateTargetError> = Effect.void,
) =>
  withAppMutationLock(
    { id: "template-run", kind: "user", root },
    Effect.gen(function* () {
      yield* verifyDestination;
      if ((yield* canonicalMissingAppRoot(root)) !== root) return yield* Effect.fail(policy(root));
      yield* assertNoTemplateRun(root);
      return yield* body;
    }),
  );

export const templateBatches = Effect.fnUntraced(function* (
  checkpoint?: (point: BatchCheckpoint, index: number) => Effect.Effect<void, unknown>,
  parallelCreateTail?: string,
) {
  const paths = yield* PathsService;
  const privateFileAccess = yield* PrivateFileAccessService;
  const { observeAuthoring } = yield* CliInvocation;
  return makeManagedFileBatches({
    ...(observeAuthoring === undefined
      ? {}
      : {
          observePhase: (phase, elapsedMs) =>
            observeAuthoring(
              elapsedMs === undefined ? { phase, kind: "start" } : { phase, kind: "elapsed", elapsedMs },
            ),
        }),
    journalRoot: () => paths.roots.userDataRoot,
    privateFileAccess,
    backupRetention: "transaction",
    ...(checkpoint === undefined ? {} : { checkpoint }),
    ...(parallelCreateTail === undefined ? {} : { parallelCreateTail }),
  });
});

export const templateBatchRequest = (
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

/** Commit a plan inside the caller's template mutation lock. */
export const publishInPlace = Effect.fn("Template.publishInPlace")(function* (
  request: BatchRequest,
  existed: boolean,
  coordinator?: Effect.Success<ReturnType<typeof templateBatches>>,
  restartMissingCreate = false,
  mode: "new" | "add" = "new",
) {
  const root = request.appRoot;
  // A recursive mkdir cannot distinguish a newly created leaf from an adopted one.
  const created = existed
    ? undefined
    : yield* Effect.tryPromise({
        try: async () => {
          await mkdir(dirname(root), { recursive: true });
          try {
            await mkdir(root);
          } catch (error) {
            if (isErrnoCode(error, "EEXIST")) return undefined;
            throw error;
          }
          return lstat(root, { bigint: true });
        },
        catch: () => conflict(root),
      });
  if (!existed && created === undefined) yield* checkDestination(root);
  if ((yield* canonicalMissingAppRoot(root)) !== root) return yield* Effect.fail(policy(root));
  const batches = coordinator ?? (yield* templateBatches());
  const restart = restartMissingCreate && created?.isDirectory() && created.ino !== 0n ? created : undefined;
  let prepared = false;
  const receipt = yield* Effect.scoped(
    Effect.gen(function* () {
      if (restart !== undefined) yield* Effect.scoped(batches.restartEmptyCreate(request, restart));
      const batch = yield* batches.prepare(request);
      prepared = true;
      return yield* batches.commit(batch);
    }),
  ).pipe(
    // The inner scope has cleaned its stages before this runs. Under the app
    // mutation lock, only discard our own empty leaf when no file landed;
    // retain any recovery journal, adopted root or independently added contents.
    // A failed restart may remove its own empty leaf without touching the older journal.
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && created?.isDirectory() && created.ino !== 0n
        ? Effect.gen(function* () {
            if ((yield* canonicalMissingAppRoot(root)) !== root) return;
            if ((restart === undefined || prepared) && (yield* batches.readJournal(root)) !== null) return;
            yield* Effect.tryPromise({
              try: async () => {
                const current = await lstat(root, { bigint: true });
                if (current.isDirectory() && current.dev === created.dev && current.ino === created.ino)
                  await rmdir(root);
              },
              catch: () => conflict(root),
            });
          }).pipe(Effect.ignore)
        : Effect.void,
    ),
    mapFailures((error) => (error.reason === "conflict" ? conflict(error.path, { mode }) : error)),
  );
  return receipt.backups;
});

export const publish = (
  root: string,
  outputs: readonly Output[],
  verifyDestination: Effect.Effect<void, TemplateTargetError> = Effect.void,
) =>
  withTemplateMutation(
    root,
    Effect.gen(function* () {
      return yield* publishInPlace(templateBatchRequest(root, outputs), yield* checkDestination(root));
    }),
    verifyDestination,
  );

export const publishAdd = (
  projectRoot: string,
  outputs: readonly Output[],
  verifyProject: Effect.Effect<void, TemplateTargetError>,
  readConditions?: BatchRequest["readConditions"],
) =>
  withTemplateMutation(
    projectRoot,
    outputs.length === 0
      ? Effect.succeed<readonly string[]>([])
      : publishInPlace(
          templateBatchRequest(projectRoot, outputs, readConditions),
          true,
          undefined,
          false,
          "add",
        ),
    verifyProject,
  );
