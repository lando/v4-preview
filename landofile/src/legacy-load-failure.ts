import { join, relative } from "node:path";
import {
  Lando3LandofileDetected,
  LandofileDialectMixError,
  type LandofileParseError,
  type LandofileValidationError,
} from "@lando/sdk/errors";
import { Effect, Option } from "effect";

export interface LegacyFailureSource {
  readonly appRoot: string;
  readonly sourceFile: string;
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
    Option.map((document) => legacyLandofileSignals(document, "native-failure")),
  );
});

export const dialectMixError = (appRoot: string, canonicalFile: string, conflictingLayer: string) => {
  const layer = relative(appRoot, conflictingLayer);
  return new LandofileDialectMixError({
    appRoot,
    canonicalFile,
    conflictingLayer,
    message: `Lando 3 layer ${layer} conflicts with v4 canonical Landofile ${canonicalFile}.`,
    remediation: "Run `lando app:config:translate --from lando3 --write`.",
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
  if (!canonical && source.validCanonicalFile === undefined) return yield* Effect.fail(original);
  const inspected = yield* inspectLegacyFailure(source.sourceFile, content);
  if (Option.isNone(inspected)) return yield* Effect.fail(original);
  const legacy =
    inspected.value.signals.length > 0 ||
    (canonical &&
      (yield* Effect.tryPromise({
        try: () => Bun.file(join(source.appRoot, ".lando.recipe.yml")).exists(),
        // A failed hint lookup must not replace the original native error.
        catch: () => original,
      })));
  if (!legacy) return yield* Effect.fail(original);
  if (canonical)
    return yield* Effect.fail(
      new Lando3LandofileDetected({
        appRoot: source.appRoot,
        sourceFile: source.sourceFile,
        message: `Canonical Landofile ${source.sourceFile} contains Lando 3 configuration; native loading accepts only v4.`,
        remediation: "Run `lando app:config:translate --from lando3 --write`.",
      }),
    );
  if (source.validCanonicalFile !== undefined)
    return yield* Effect.fail(dialectMixError(source.appRoot, source.validCanonicalFile, source.sourceFile));
  return yield* Effect.fail(original);
});
