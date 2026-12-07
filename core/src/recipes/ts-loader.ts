/**
 * Programmatic `recipe.ts` loader.
 *
 * A `recipe.ts` is the TypeScript counterpart to `recipe.yml`: it
 * default-exports either a static `Recipe` value or a factory
 * `(ctx) => Recipe`. The module is loaded through Bun's native TS loader
 * (no `tsc` step), its top-level imports are sandbox-scanned (mirroring the
 * `.lando.ts` rule), and module evaluation is bounded by a timeout. The
 * resolved value is returned untyped; callers validate it against the
 * canonical `RecipeManifest` schema.
 */
import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { importAuthorModule, missingPackageRemediation } from "@lando/landofile/author-modules";
import { resolveTsModuleResult, sandboxScan } from "@lando/landofile/ts-loader";
import { mapFailures } from "@lando/sdk/command-result";
import { InteractionRequiredError, RecipeManifestParseError, causeMessage } from "@lando/sdk/errors";
import type { RecipeContext } from "@lando/sdk/schema";
import type { InteractionError } from "@lando/sdk/services";
import { Clock, Duration, Effect } from "effect";
import { recipePathEscapes } from "./source-support";

export const DEFAULT_RECIPE_TS_TIMEOUT_MS = 30_000;
export const RECIPE_TS_TIMEOUT_ENV = "LANDO_RECIPE_TS_TIMEOUT_MS";

export const resolveRecipeTimeoutMs = (): number => {
  const raw = process.env[RECIPE_TS_TIMEOUT_ENV];
  if (raw === undefined || raw === "") return DEFAULT_RECIPE_TS_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RECIPE_TS_TIMEOUT_MS;
  return parsed;
};

const parseError = (
  filePath: string,
  message: string,
  cause?: unknown,
  remediation?: string,
): RecipeManifestParseError =>
  new RecipeManifestParseError({
    message,
    source: filePath,
    line: undefined,
    column: undefined,
    remediation:
      remediation ??
      `Fix the TypeScript, imports, and default export in ${filePath} so the recipe module evaluates successfully.`,
    ...(cause === undefined ? {} : { cause }),
  });

const buildContext = (filePath: string): RecipeContext => ({
  cwd: dirname(filePath),
  env: process.env,
});

const unwrapDefault = async (filePath: string, module: unknown): Promise<unknown> => {
  if (module === null || typeof module !== "object") {
    throw parseError(
      filePath,
      `recipe.ts at ${filePath} did not export a module object.`,
      undefined,
      `Export a module object from ${filePath} with a default Recipe value or factory.`,
    );
  }
  const exported = (module as { default?: unknown }).default;
  if (exported === undefined) {
    throw parseError(
      filePath,
      `recipe.ts at ${filePath} is missing a default export.`,
      undefined,
      `Add a default export of a Recipe value or (ctx) => Recipe factory in ${filePath}.`,
    );
  }
  if (typeof exported === "function") {
    const ctx = buildContext(filePath);
    return await resolveTsModuleResult((exported as (ctx: RecipeContext) => unknown)(ctx));
  }
  return await resolveTsModuleResult(exported);
};

const evaluateImport = Effect.fnUntraced(function* (
  filePath: string,
): Effect.fn.Return<unknown, RecipeManifestParseError> {
  const timestamp = yield* Clock.currentTimeMillis;
  return yield* Effect.tryPromise({
    try: async () => {
      const module = await importAuthorModule(`${filePath}?t=${timestamp}`);
      return await unwrapDefault(filePath, module);
    },
    catch: (cause) =>
      cause instanceof RecipeManifestParseError
        ? cause
        : parseError(
            filePath,
            `Failed to load recipe.ts at ${filePath}: ${causeMessage(cause)}`,
            cause,
            missingPackageRemediation(causeMessage(cause)),
          ),
  });
});

export type RecipeTsAuthorization = (path: string) => Effect.Effect<boolean, InteractionError>;
export type RecipeTsError = RecipeManifestParseError | InteractionError;

/** Recipe option names cannot contain a dot, so this prompt name never collides with one. */
export const RECIPE_TS_TRUST_PROMPT = "recipe.ts";

const TRUST_FAILURES = {
  unauthorized: {
    message: "Loading a local recipe.ts requires permission to run its TypeScript on the host.",
    remediation:
      "Review the recipe and its imports, then pass --trust, or confirm at the prompt by running in a terminal without --yes, --no-interactive, or a machine --format.",
  },
  declined: {
    message: "Evaluation of the local recipe.ts was declined.",
    remediation:
      "Review the recipe and its imports, then confirm or pass --trust to evaluate it, or publish the recipe as recipe.yml.",
  },
  "host-terminal-only": {
    message:
      "A local recipe.ts can only be trusted from a host terminal; this caller cannot grant that permission.",
    remediation:
      "Review the recipe and its imports, then run the command with --trust in a host terminal, or publish the recipe as recipe.yml.",
  },
} as const;

/** The refusal for a recipe.ts that was not authorized, keyed by why permission is missing. */
export const recipeTsTrustError = (reason: keyof typeof TRUST_FAILURES): InteractionRequiredError =>
  new InteractionRequiredError({ ...TRUST_FAILURES[reason], promptName: RECIPE_TS_TRUST_PROMPT });

export interface LoadRecipeTsOptions {
  readonly filePath: string;
  readonly recipeRoot: string;
  readonly content: string;
  readonly timeoutMs?: number;
  readonly authorize?: RecipeTsAuthorization;
}

export const loadRecipeTs = Effect.fnUntraced(function* (
  options: LoadRecipeTsOptions,
): Effect.fn.Return<unknown, RecipeTsError> {
  const filePath = yield* Effect.tryPromise({
    try: async () => {
      const canonical = await realpath(options.filePath);
      if (recipePathEscapes(canonical, await realpath(options.recipeRoot)))
        throw new RangeError("Recipe path escaped its directory.");
      return canonical;
    },
    catch: () =>
      parseError(
        options.filePath,
        "Cannot resolve recipe.ts inside its declaring directory.",
        undefined,
        "Use a recipe.ts file stored inside the recipe directory.",
      ),
  });
  yield* sandboxScan(filePath, options.recipeRoot, options.content).pipe(
    mapFailures((cause) =>
      cause._tag === "LandofileParseError"
        ? parseError(
            options.filePath,
            `recipe.ts at ${options.filePath} could not be parsed as TypeScript: ${causeMessage(cause.cause)}`,
            cause,
            `Correct the TypeScript syntax in ${options.filePath}.`,
          )
        : parseError(
            options.filePath,
            `recipe.ts at ${options.filePath} has a disallowed import: ${cause.violation}. Programmatic recipes must not perform host shell-outs, remote module fetches, or filesystem access outside the recipe directory.`,
            cause,
            `Remove the disallowed import from ${options.filePath} and keep recipe code inside the recipe directory.`,
          ),
    ),
  );
  if (options.authorize === undefined) return yield* Effect.fail(recipeTsTrustError("unauthorized"));
  if (!(yield* options.authorize(filePath))) return yield* Effect.fail(recipeTsTrustError("declined"));
  yield* Effect.tryPromise({
    try: async () => {
      if ((await Bun.file(filePath).text()) !== options.content)
        throw new Error("Recipe content changed before evaluation.");
    },
    catch: () =>
      parseError(
        filePath,
        "Recipe content changed before evaluation.",
        undefined,
        "Review the current recipe source and retry.",
      ),
  });
  const timeoutMs = options.timeoutMs ?? resolveRecipeTimeoutMs();
  return yield* Effect.timeoutOrElse(evaluateImport(filePath), {
    duration: Duration.millis(timeoutMs),
    orElse: () =>
      Effect.fail(
        (() =>
          parseError(
            options.filePath,
            `recipe.ts at ${options.filePath} did not produce a value within ${timeoutMs}ms.`,
            undefined,
            `Simplify ${options.filePath} or raise LANDO_RECIPE_TS_TIMEOUT_MS so evaluation finishes in time.`,
          ))(),
      ),
  });
});
