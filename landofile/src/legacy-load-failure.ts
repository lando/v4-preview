import { dirname, join, relative } from "node:path";
import {
  Lando3LandofileDetected,
  LandofileDialectMixError,
  type LandofileParseError,
  type LandofileValidationError,
} from "@lando/sdk/errors";
import { Effect, Option, Result } from "effect";

export interface LegacyFailureSource {
  readonly appRoot: string;
  readonly sourceFile: string;
  /** The app has no canonical Landofile that is Lando 4, so all of it needs converting. */
  readonly needsWholeApp?: true;
  /** Present only after the actual canonical layer passed native validation. */
  readonly validCanonicalFile?: string;
}

export const isDuplicateKeyFailure = (error: LandofileParseError | LandofileValidationError): boolean =>
  error._tag === "LandofileParseError" && error.duplicateKey !== undefined;

export const inspectLegacyFailure = Effect.fnUntraced(function* (file: string, content: string) {
  const { parseLegacyLandofile, legacyLandofileSignals, isMarkedLando4 } = yield* Effect.promise(
    () => import("@lando/sdk/landofile"),
  );
  const parsed = yield* parseLegacyLandofile({ mode: "legacy", file, content }).pipe(Effect.option);
  // A file that says it is Lando 4 has an error in it, and conversion would refuse it.
  return Option.filter(parsed, (document) => !isMarkedLando4(content, document.value)).pipe(
    Option.map((document) => ({ ...legacyLandofileSignals(document), root: document.value })),
  );
});

const REMEDIATION =
  "Run `lando app:config:translate --from lando3 --write`. Leave out --write to preview the result first.";

/** The error a load gives for the app's main file when it is written for Lando 3. */
const lando3Detected = (appRoot: string, sourceFile: string) =>
  new Lando3LandofileDetected({
    appRoot,
    sourceFile,
    message: `${sourceFile} is written for Lando 3. Convert it before using this app with Lando 4.`,
    remediation: REMEDIATION,
  });

/** That error, for commands that read the main file on their own instead of loading the app. */
export const lando3Failure = Effect.fnUntraced(function* (sourceFile: string, content: string) {
  const inspected = yield* inspectLegacyFailure(sourceFile, content);
  return Option.isSome(inspected) && inspected.value.signals.length > 0
    ? lando3Detected(dirname(sourceFile), sourceFile)
    : undefined;
});

export const dialectMixError = (appRoot: string, canonicalFile: string, conflictingLayer: string) => {
  const layer = relative(appRoot, conflictingLayer);
  return new LandofileDialectMixError({
    appRoot,
    canonicalFile,
    conflictingLayer,
    message: `${layer} is written for Lando 3, but ${canonicalFile} is already Lando 4. Convert ${layer} before using this app.`,
    remediation: REMEDIATION,
  });
};

/** Called only for native parse/schema failures, after transaction recovery. */
export const legacyLoadFailure = Effect.fnUntraced(function* (
  original: LandofileParseError | LandofileValidationError,
  content: string,
  source: LegacyFailureSource,
): Effect.fn.Return<
  never,
  LandofileParseError | LandofileValidationError | Lando3LandofileDetected | LandofileDialectMixError
> {
  if (isDuplicateKeyFailure(original)) return yield* Effect.fail(original);
  const canonical = source.sourceFile === join(source.appRoot, ".lando.yml");
  const isWholeApp = canonical || source.needsWholeApp === true;
  if (!isWholeApp && source.validCanonicalFile === undefined) return yield* Effect.fail(original);
  const inspected = yield* inspectLegacyFailure(source.sourceFile, content);
  if (Option.isNone(inspected)) return yield* Effect.fail(original);
  if (inspected.value.signals.length === 0) {
    const hasRecipeLayer =
      canonical &&
      (yield* Effect.tryPromise({
        try: () => Bun.file(join(source.appRoot, ".lando.recipe.yml")).exists(),
        // A failed hint lookup must not replace the original native error.
        catch: () => original,
      }));
    if (!hasRecipeLayer) return yield* Effect.fail(original);
    if (original._tag === "LandofileValidationError") {
      const { isOlderLando4ServiceApi, readLandofileFragment } = yield* Effect.promise(
        () => import("@lando/sdk/landofile"),
      );
      const fragment = yield* readLandofileFragment({
        file: source.sourceFile,
        content,
        cwd: ".",
      }).pipe(Effect.result);
      if (
        Result.isFailure(fragment) &&
        fragment.failure._tag === "LandofileValidationError" &&
        isOlderLando4ServiceApi(inspected.value.root, fragment.failure.issues)
      )
        return yield* Effect.fail(original);
    }
  }
  if (isWholeApp) return yield* Effect.fail(lando3Detected(source.appRoot, source.sourceFile));
  if (source.validCanonicalFile !== undefined)
    return yield* Effect.fail(dialectMixError(source.appRoot, source.validCanonicalFile, source.sourceFile));
  return yield* Effect.fail(original);
});
