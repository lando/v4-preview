import type { BigIntStats } from "node:fs";
import { lstat, mkdir, readFile, readdir, rmdir } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { canonicalMissingAppRoot, withAppMutationLock } from "@lando/engine/operations/app-mutation-lock";
import { assertNoTemplateRun } from "@lando/engine/template-run/journal";
import { LANDOFILE_LAYER_POSITIONS } from "@lando/landofile/layers";
import { type BatchCheckpoint, type BatchRequest, makeManagedFileBatches } from "@lando/managed-file/batch";
import { isHomeRelativeSource, parseLocalSourceLocator } from "@lando/scaffold/local-source-locator";
import {
  type CompiledTemplateSource,
  compileLocalTemplateChild,
  compileTemplateDeclarations,
  invalidManifest,
  parseTemplateSource,
  templateStepId,
  validateStepIds,
  validateTemplateApplication,
} from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import { isErrnoCode } from "@lando/sdk/errors";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Exit, Result, Schema } from "effect";
import { isSafePathSegment } from "../../plugins/authoring-kit/path-segment";
import { CliInvocation } from "../../runtime/invocation-context";

export class TemplateSourceError extends Schema.TaggedError<TemplateSourceError>()("TemplateSourceError", {
  message: Schema.String,
  remediation: Schema.String,
  kind: Schema.String,
}) {}
export class TemplateConflictError extends Schema.TaggedError<TemplateConflictError>()(
  "TemplateConflictError",
  { message: Schema.String, remediation: Schema.String, path: Schema.String },
) {}
export class TemplateTargetError extends Schema.TaggedError<TemplateTargetError>()("TemplateTargetError", {
  destination: Schema.optionalKey(Schema.String),
  message: Schema.String,
  remediation: Schema.String,
}) {}
export class TemplatePolicyError extends Schema.TaggedError<TemplatePolicyError>()("TemplatePolicyError", {
  message: Schema.String,
  remediation: Schema.String,
}) {}
export const conflict = (path: string) =>
  new TemplateConflictError({
    path,
    message: `Template output conflicts with ${path}.`,
    remediation: "Choose another destination or change the template.",
  });
export const policy = (path: string) =>
  new TemplatePolicyError({
    message: `Refused unsafe template path ${path}.`,
    remediation: "Use ordinary files and relative paths without links or reserved names.",
  });
const sourceError = (kind: string) =>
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
const reservedFiles = new Set(
  LANDOFILE_LAYER_POSITIONS.flatMap(({ basename }) => [
    `${basename}.yml`,
    `${basename}.ts`,
    `${basename}.yaml`,
  ]),
);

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

/** The ordinary output policy also applies when a matching interrupted batch is being planned. */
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

export const checkOutput = Effect.fnUntraced(function* (root: string, path: string) {
  yield* checkOutputPath(root, path);
  const parts = path.split("/");
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const info = yield* stat(current);
    if (!info) return;
    if (info.isSymbolicLink()) return yield* Effect.fail(policy(path));
    if (i === parts.length - 1 || !info.isDirectory()) return yield* Effect.fail(conflict(path));
  }
});

const bundledTemplate = (id: string) =>
  Effect.promise(async () => {
    const { findBundledTemplate } = await import("@lando/scaffold/bundled-templates");
    const bundled = findBundledTemplate(id);
    return bundled && { kind: "bundled" as const, ...bundled };
  });

type BundledTemplate = NonNullable<Effect.Success<ReturnType<typeof bundledTemplate>>>;
type NestedStep = Extract<CompiledTemplateSource["steps"][number], { readonly template: string }>;
type NestedTemplate = { readonly step: NestedStep; readonly template: BundledTemplate };

export const loadTemplate = Effect.fn("Template.load")(function* (ref: string, cwd: string, home: string) {
  const locator = parseLocalSourceLocator(ref);
  if (locator?.kind === "bare") {
    const bundled = yield* bundledTemplate(locator.name);
    if (bundled === undefined)
      return yield* Effect.fail(
        new TemplateSourceError({
          kind: "locator",
          message: `No bundled template is named ${locator.name}.`,
          remediation:
            "Run lando templates to see bundled templates, or pass a local directory such as ./starter.",
        }),
      );
    return bundled;
  }
  if (locator?.kind !== "local") return yield* Effect.fail(sourceError("locator"));
  const root = isHomeRelativeSource(locator.path)
    ? resolve(home, locator.path.slice(2))
    : resolve(cwd, locator.path);
  const manifest = join(root, "template.yml");
  if (!(yield* stat(root))?.isDirectory() || !(yield* stat(manifest))?.isFile())
    return yield* Effect.fail(invalidManifest("Missing template.yml or invalid source directory."));
  const content = yield* io(() => readFile(manifest, "utf8"));
  const files = yield* stat(join(root, "files"));
  if (files && !files.isDirectory()) return yield* Effect.fail(policy("files"));
  const parsed = parseTemplateSource(content, "local");
  if (Result.isFailure(parsed)) return yield* Effect.fail(parsed.failure);
  const declaration = parsed.success;
  const parentId = declaration.extends;
  if (parentId === "plugin")
    return yield* Effect.fail(
      invalidManifest("The bundled plugin template includes a local authoring kit and cannot be extended."),
    );
  const parent = parentId === undefined ? undefined : yield* bundledTemplate(parentId);
  if (parentId !== undefined && parent === undefined)
    return yield* Effect.fail(
      invalidManifest(
        `No bundled parent template is named ${parentId}. Run lando templates to see the available IDs.`,
      ),
    );
  const compiled = parent
    ? compileLocalTemplateChild(declaration, parent.source, files !== undefined)
    : Result.map(compileTemplateDeclarations(declaration, files !== undefined), (source) => ({
        source,
        inheritedStepIndices: new Set<number>(),
      }));
  if (Result.isFailure(compiled)) return yield* Effect.fail(compiled.failure);
  const { source, inheritedStepIndices } = compiled.success;
  const children = new Map<string, NestedTemplate>();
  for (const step of source.steps) {
    if (!("template" in step)) continue;
    if (step.template === "plugin")
      return yield* invalidManifest(
        `Step ${step.id}: the bundled plugin template includes an authoring kit and must be created directly with lando create plugin.`,
      );
    const template = yield* bundledTemplate(step.template);
    if (template === undefined)
      return yield* invalidManifest(
        `Step ${step.id}: no bundled template is named ${step.template}. Run lando templates to see the available IDs.`,
      );
    const admission = validateTemplateApplication(step, template.source);
    if (Result.isFailure(admission)) return yield* admission.failure;
    children.set(step.id, { step, template });
  }
  if (children.size > 0) {
    const ids = source.steps.map((step, index) => templateStepId(step, index));
    for (const [id, { template }] of children)
      ids.push(...template.source.steps.map((step, index) => templateStepId(step, index, id)));
    const unique = validateStepIds(ids);
    if (Result.isFailure(unique)) return yield* unique.failure;
  }
  return { kind: "local" as const, root, source, parent, children, inheritedStepIndices };
});

export type LoadedTemplate = Effect.Success<ReturnType<typeof loadTemplate>>;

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

export const readBytes = (path: string) => io(() => readFile(path));
export interface Output {
  readonly path: string;
  readonly content: Uint8Array;
  readonly action: "copy" | "render" | "merge";
  readonly replaced?: boolean;
  readonly mode?: number;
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
    ...(checkpoint === undefined ? {} : { checkpoint }),
    ...(parallelCreateTail === undefined ? {} : { parallelCreateTail }),
  });
});

export const templateBatchRequest = (appRoot: string, outputs: readonly Output[]): BatchRequest => ({
  appRoot,
  operations: outputs.map(({ path, content, mode }) => ({
    kind: "create",
    path,
    content,
    ...(mode === undefined ? {} : { mode }),
  })),
});

/** Commit a plan inside the caller's template mutation lock. */
export const publishInPlace = Effect.fn("Template.publishInPlace")(function* (
  request: BatchRequest,
  existed: boolean,
  coordinator?: Effect.Success<ReturnType<typeof templateBatches>>,
  restartMissingCreate = false,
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
    // mutation lock, only discard our own empty leaf on a pre-commit failure;
    // retain any recovery journal, adopted root or independently added contents.
    // A failed restart may remove its own empty leaf without touching the older journal.
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && !prepared && created?.isDirectory() && created.ino !== 0n
        ? Effect.gen(function* () {
            if ((yield* canonicalMissingAppRoot(root)) !== root) return;
            if (restart === undefined && (yield* batches.readJournal(root)) !== null) return;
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
    mapFailures((error) => (error.reason === "conflict" ? conflict(error.path) : error)),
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
