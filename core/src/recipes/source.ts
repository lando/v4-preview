import { realpath } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { resolveHostHome } from "@lando/paths";
import { BUNDLED_RECIPES } from "@lando/scaffold/bundled-recipes";
import { isHomeRelativeSource, parseLocalSourceLocator } from "@lando/scaffold/local-source-locator";
import {
  NotImplementedError,
  type RecipeExtendsError,
  RecipeManifestNotFoundError,
  RecipeManifestParseError,
  RecipeManifestValidationError,
  type RecipeSourceError,
  causeMessage,
} from "@lando/sdk/errors";
import type { RecipeSource } from "@lando/sdk/schema";
import { validationIssue } from "@lando/sdk/schema";
import { Effect } from "effect";
import { parseRecipeYaml } from "./manifest/parser";
import type { RecipeTransportEvidence } from "./resolved-source-types";
import { validateRecipeSourceObject } from "./source-parse";
import type { RecipeTsConsent } from "./ts-consent";
import { type RecipeTsError, loadRecipeTs } from "./ts-loader";

export interface ResolvedRecipe {
  readonly id: string;
  readonly source: string;
  readonly manifestYaml: string;
  readonly root: string | undefined;
  readonly authoredSource?: RecipeSource;
  readonly sourceContent?: string;
  readonly evaluation?: "declarative" | "typescript";
  readonly transport?: RecipeTransportEvidence;
  readonly commitSha?: string;
  readonly sha256?: string;
  readonly acquisitionRoot?: string;
}

export interface ResolveRecipeOptions {
  readonly cwd: string;
  readonly recipeTsConsent: RecipeTsConsent;
}

export type RecipeRefScheme = "builtin" | "local" | "git" | "github" | "npm" | "registry" | "unknown";

const detectScheme = (ref: string): RecipeRefScheme => {
  if (ref.startsWith("github:")) return "github";
  if (ref.startsWith("git+") || ref.startsWith("git@") || ref.startsWith("git://")) return "git";
  if (ref.startsWith("npm:")) return "npm";
  if (ref.startsWith("registry:")) return "registry";
  const locator = parseLocalSourceLocator(ref);
  return locator?.kind === "bare" ? "builtin" : (locator?.kind ?? "unknown");
};

const notImplemented = (scheme: string, ref: string): NotImplementedError =>
  new NotImplementedError({
    message: `Recipe source scheme "${scheme}" (ref "${ref}") is not supported.`,
    commandId: "recipe.source.resolve",
    remediation:
      "Use a bundled recipe id or a local path. For a remote recipe, run `lando init --source=git --url=<url>`, `--source=npm --package=<name>`, or `--source=registry --id=<recipe-id>`.",
  });

const resolveBuiltin = (ref: string): Effect.Effect<ResolvedRecipe, RecipeManifestNotFoundError> => {
  const entry = BUNDLED_RECIPES.find((recipe) => recipe.id === ref);
  if (entry === undefined) {
    return Effect.fail(
      new RecipeManifestNotFoundError({
        message:
          `Unknown built-in recipe "${ref}". ` +
          `Known built-in recipes: ${BUNDLED_RECIPES.map((recipe) => recipe.id).join(", ") || "(none)"}.`,
        source: ref,
      }),
    );
  }
  return Effect.succeed({
    id: entry.id,
    source: entry.source,
    manifestYaml: entry.manifestYaml,
    authoredSource: entry.authoredSource,
    root: undefined,
  });
};

const expandLocalPath = (ref: string, options: ResolveRecipeOptions): string => {
  if (isHomeRelativeSource(ref)) return resolve(options.cwd, resolveHostHome(), ref.slice(2));
  if (isAbsolute(ref)) return ref;
  return resolve(options.cwd, ref);
};

const idMismatchError = (
  declaredId: string,
  dirBasename: string,
  manifestPath: string,
): RecipeManifestValidationError =>
  new RecipeManifestValidationError({
    message:
      `Recipe id "${declaredId}" must match the directory basename "${dirBasename}" ` +
      `(recipe at ${manifestPath}).`,
    source: manifestPath,
    issues: [validationIssue(["id"], `"${declaredId}" must equal directory basename "${dirBasename}"`)],
  });

const unreadableManifestError = (
  file: "recipe.yml" | "recipe.ts",
  path: string,
  cause: unknown,
): RecipeManifestParseError =>
  new RecipeManifestParseError({
    message: `Could not read ${file} at ${path}: ${causeMessage(cause)}.`,
    source: path,
    line: undefined,
    column: undefined,
    remediation: "Check that you can read the recipe manifest, then try again.",
    cause,
  });

const resolveLocalTs = Effect.fnUntraced(function* (
  ref: string,
  expanded: string,
  tsPath: string,
  consent: RecipeTsConsent,
): Effect.fn.Return<
  ResolvedRecipe,
  RecipeExtendsError | RecipeManifestValidationError | RecipeTsError | RecipeSourceError | NotImplementedError
> {
  const content = yield* Effect.tryPromise({
    try: () => Bun.file(tsPath).text(),
    catch: (cause) => unreadableManifestError("recipe.ts", tsPath, cause),
  });
  const parsed = yield* loadRecipeTs({
    filePath: tsPath,
    recipeRoot: expanded,
    content,
    consent,
  });
  const authoredSource = yield* validateRecipeSourceObject(tsPath, parsed);
  const dirBasename = basename(expanded);
  if (authoredSource.id !== dirBasename) {
    return yield* Effect.fail(idMismatchError(authoredSource.id, dirBasename, tsPath));
  }
  return {
    id: ref,
    source: tsPath,
    manifestYaml: "",
    root: expanded,
    authoredSource,
    sourceContent: content,
    evaluation: "typescript",
  };
});

const resolveLocal = Effect.fnUntraced(function* (
  ref: string,
  options: ResolveRecipeOptions,
): Effect.fn.Return<
  ResolvedRecipe,
  | RecipeExtendsError
  | RecipeManifestNotFoundError
  | RecipeManifestValidationError
  | RecipeTsError
  | RecipeSourceError
  | NotImplementedError
> {
  const expanded = yield* Effect.tryPromise({
    try: () => realpath(expandLocalPath(ref, options)),
    catch: (cause) =>
      new RecipeManifestNotFoundError({
        source: ref,
        message: `Could not resolve recipe directory: ${causeMessage(cause)}`,
      }),
  });
  const manifestPath = resolve(expanded, "recipe.yml");
  const tsPath = resolve(expanded, "recipe.ts");
  const [yamlExists, tsExists] = yield* Effect.tryPromise({
    try: () => Promise.all([Bun.file(manifestPath).exists(), Bun.file(tsPath).exists()]),
    catch: (cause) =>
      new RecipeManifestNotFoundError({
        message: `Could not stat recipe manifest at ${expanded}: ${causeMessage(cause)}.`,
        source: expanded,
      }),
  });

  if (yamlExists && tsExists) {
    return yield* Effect.fail(
      new RecipeManifestValidationError({
        message: `Both recipe.yml and recipe.ts are present in ${expanded}. A recipe ships one or the other, never both.`,
        source: expanded,
        issues: [
          validationIssue([], "recipe.yml and recipe.ts are mutually exclusive in a recipe directory"),
        ],
      }),
    );
  }

  if (tsExists) return yield* resolveLocalTs(ref, expanded, tsPath, options.recipeTsConsent);

  if (!yamlExists) {
    return yield* Effect.fail(
      new RecipeManifestNotFoundError({
        message: `Neither recipe.yml nor recipe.ts found in ${expanded}.`,
        source: manifestPath,
      }),
    );
  }

  const manifestYaml = yield* Effect.tryPromise({
    try: () => Bun.file(manifestPath).text(),
    catch: (cause) => unreadableManifestError("recipe.yml", manifestPath, cause),
  });
  const dirBasename = basename(expanded);
  const parsed = yield* parseRecipeYaml({ source: manifestPath, content: manifestYaml });
  const declaredId =
    typeof parsed === "object" && parsed !== null && "id" in parsed && typeof parsed.id === "string"
      ? parsed.id
      : undefined;
  if (declaredId !== undefined && declaredId !== dirBasename) {
    return yield* Effect.fail(idMismatchError(declaredId, dirBasename, manifestPath));
  }
  return {
    id: ref,
    source: manifestPath,
    manifestYaml,
    root: expanded,
  };
});

export const resolveRecipeRef = (
  ref: string,
  options: ResolveRecipeOptions,
): Effect.Effect<
  ResolvedRecipe,
  | RecipeExtendsError
  | RecipeManifestNotFoundError
  | RecipeManifestValidationError
  | RecipeTsError
  | RecipeSourceError
  | NotImplementedError
> => {
  const scheme = detectScheme(ref);
  switch (scheme) {
    case "builtin":
      return resolveBuiltin(ref);
    case "local":
      return resolveLocal(ref, options);
    case "github":
    case "git":
    case "npm":
    case "registry":
      return Effect.fail(notImplemented(scheme, ref));
    case "unknown":
      return Effect.fail(notImplemented("unknown", ref));
  }
};
