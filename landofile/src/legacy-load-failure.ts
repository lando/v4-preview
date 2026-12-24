import { dirname, join, relative } from "node:path";
import {
  Lando3LandofileDetected,
  LandofileDialectMixError,
  LandofileParseError,
  LandofileValidationError,
} from "@lando/sdk/errors";
import { isPlainRecord } from "@lando/sdk/landofile";
import type { ConfigLintViolation } from "@lando/sdk/schema";
import { Effect, Option } from "effect";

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

/** A route as plain text, which both dialects take. `runtime: 4` leaves no doubt which one it is. */
const namesTextRoute = (root: unknown): boolean =>
  isPlainRecord(root) &&
  root.runtime !== 4 &&
  isPlainRecord(root.proxy) &&
  Object.values(root.proxy).some(
    (routes) => Array.isArray(routes) && routes.some((route) => typeof route === "string"),
  );

const LANDO3_HINT =
  "If this file is from Lando 3, convert it with `lando app:config:translate --from lando3`.";

/** Keep the error. Nothing in the file tells the dialects apart, so only say what to do if it is Lando 3. */
export const withLando3Hint = (error: LandofileParseError | LandofileValidationError) => {
  // Loading classifies a failure at each step it passes.
  if (error.remediation.endsWith(LANDO3_HINT)) return error;
  const remediation = `${error.remediation}\n${LANDO3_HINT}`;
  const { message, cause } = error;
  return error._tag === "LandofileParseError"
    ? new LandofileParseError({
        ...error,
        message,
        line: error.line,
        column: error.column,
        cause,
        remediation,
      })
    : new LandofileValidationError({ ...error, message, cause, remediation });
};

/** Lint lists the values of a refused file one by one, so the last of them carries the hint. */
export const hintedFindings = (
  findings: readonly ConfigLintViolation[],
  failure: { readonly _tag: string } | undefined,
): readonly ConfigLintViolation[] => {
  if (!(failure instanceof LandofileValidationError) || !failure.remediation.endsWith(LANDO3_HINT))
    return findings;
  const last = findings.findLast(
    ({ severity, source }) =>
      severity === "error" && source !== undefined && "file" in source && source.file === failure.file,
  );
  return findings.map((finding) =>
    finding === last
      ? { ...finding, suggestion: [finding.suggestion ?? [], LANDO3_HINT].flat().join("\n") }
      : finding,
  );
};

export const inspectLegacyFailure = Effect.fnUntraced(function* (file: string, content: string) {
  const { parseLegacyLandofile, legacyLandofileSignals, isMarkedLando4 } = yield* Effect.promise(
    () => import("@lando/sdk/landofile"),
  );
  const parsed = yield* parseLegacyLandofile({ mode: "legacy", file, content }).pipe(Effect.option);
  // A file that says it is Lando 4 has an error in it, and conversion would refuse it.
  return Option.filter(parsed, (document) => !isMarkedLando4(content, document.value)).pipe(
    Option.map((document) => ({
      ...legacyLandofileSignals(document),
      couldBeLando3: namesTextRoute(document.value),
    })),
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
  const legacy =
    inspected.value.signals.length > 0 ||
    (canonical &&
      (yield* Effect.tryPromise({
        try: () => Bun.file(join(source.appRoot, ".lando.recipe.yml")).exists(),
        // A failed hint lookup must not replace the original native error.
        catch: () => original,
      })));
  if (!legacy) return yield* Effect.fail(original);
  if (isWholeApp) return yield* Effect.fail(lando3Detected(source.appRoot, source.sourceFile));
  if (source.validCanonicalFile !== undefined)
    return yield* Effect.fail(dialectMixError(source.appRoot, source.validCanonicalFile, source.sourceFile));
  return yield* Effect.fail(original);
});
