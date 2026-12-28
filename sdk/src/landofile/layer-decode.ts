import { Effect, Schema } from "effect";
import { mapFailures } from "../command-result/failure.ts";
import { type LandofileParseError, LandofileValidationError } from "../errors/landofile.ts";
import { LandofileShape } from "../schema/landofile.ts";
import type { LandofileDecodedOverlay, LandofileOverlayValue } from "../schema/landofile-overlay.ts";
import { validationIssuesFromCause } from "../schema/validation-issue.ts";
import { type DirectivePath, directivePathProblem } from "./directive-paths.ts";
import { isLandofileOverride, isMergeDirective, override, reset } from "./merge-directives.ts";
import { isPlainRecord } from "./record.ts";

const REMEDIATION =
  "Apply !reset to the containing mapping key, or !override the containing value with a complete valid replacement.";
const ABSENT = Symbol("absent");

export const keyNameOnlyRemediation = (issues: LandofileValidationError["issues"]) =>
  issues.length > 0 && issues.every(({ kind }) => kind === "key-name")
    ? "Rename the invalid mapping keys as described in the listed issues."
    : undefined;

/** Strictly decodes the directive-free tree; callers may substitute their own diagnostics. */
export type LandofileLayerValidator<A = typeof LandofileShape.Type> = (
  plain: unknown,
) => Effect.Effect<A, LandofileValidationError | LandofileParseError>;

const strictValidator =
  (file: string): LandofileLayerValidator =>
  (plain) =>
    Schema.decodeUnknownEffect(LandofileShape)(plain, { onExcessProperty: "error", errors: "all" }).pipe(
      mapFailures((cause) => {
        const issues = validationIssuesFromCause(cause, { input: plain });
        return new LandofileValidationError({
          file,
          message: "Invalid Landofile layer.",
          remediation: keyNameOnlyRemediation(issues) ?? "Fix each listed value.",
          issues,
        });
      }),
    );

/** Validate one native layer, canonicalize field aliases, and retain legal merge operations. */
export function decodeLandofileLayer(
  file: string,
  input: unknown,
): Effect.Effect<LandofileDecodedOverlay, LandofileValidationError | LandofileParseError>;
export function decodeLandofileLayer<A>(
  file: string,
  input: unknown,
  validate: LandofileLayerValidator<A>,
): Effect.Effect<LandofileOverlayValue<A>, LandofileValidationError | LandofileParseError>;
export function decodeLandofileLayer(
  file: string,
  input: unknown,
  validate: LandofileLayerValidator<unknown> = strictValidator(file),
) {
  return decodeLayer(file, input, validate);
}

const decodeLayer = Effect.fnUntraced(function* <A>(
  file: string,
  input: unknown,
  validate: LandofileLayerValidator<A>,
): Effect.fn.Return<LandofileOverlayValue<A>, LandofileValidationError | LandofileParseError> {
  const directives: { readonly path: DirectivePath; readonly kind: "override" | "reset" }[] = [];
  const fail = (path: DirectivePath, reason: string): never => {
    throw new LandofileValidationError({
      file,
      message: `${reason} ${REMEDIATION}`,
      remediation: REMEDIATION,
      issues: [{ path, message: reason, suggestion: REMEDIATION }],
    });
  };
  const extract = (value: unknown, path: DirectivePath): unknown => {
    if (isMergeDirective(value)) {
      if (path.length === 0 || typeof path.at(-1) === "number")
        fail(path, "Directives require a mapping member.");
      const problem = directivePathProblem(input, path);
      if (problem !== undefined) fail(path, problem);
      const keys = Reflect.ownKeys(value);
      if (keys.length !== (isLandofileOverride(value) ? 2 : 1)) fail(path, "Malformed directive wrapper.");
      directives.push({
        path,
        kind: isLandofileOverride(value) ? "override" : "reset",
      });
      if (!isLandofileOverride(value)) return ABSENT;
      if (isMergeDirective(value.value)) fail(path, "A directive cannot wrap another directive.");
      return extract(value.value, path);
    }
    if (Array.isArray(value)) return value.map((entry, index) => extract(entry, [...path, index]));
    if (!isPlainRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, entry]) => {
        const result = extract(entry, [...path, key]);
        return result === ABSENT ? [] : [[key, result]];
      }),
    );
  };
  const stripped = yield* Effect.try({
    try: () => extract(input, []),
    catch: (cause) =>
      cause instanceof LandofileValidationError
        ? cause
        : new LandofileValidationError({
            file,
            message: `Invalid directive tree. ${REMEDIATION}`,
            remediation: REMEDIATION,
            issues: validationIssuesFromCause(cause),
          }),
  });
  // A directive may have stripped a required member, so failures name the containing-value remediation.
  const decoded = yield* validate(stripped).pipe(
    mapFailures((error) =>
      directives.length === 0 ||
      error._tag !== "LandofileValidationError" ||
      keyNameOnlyRemediation(error.issues) !== undefined
        ? error
        : new LandofileValidationError({
            file: error.file,
            issues: error.issues,
            message: `${error.message} ${REMEDIATION}`,
            remediation: REMEDIATION,
          }),
    ),
  );
  const reinsert = (value: unknown, path: DirectivePath, kind: "override" | "reset"): unknown => {
    const [head, ...tail] = path;
    if (head === undefined) return kind === "override" ? override(value) : reset();
    if (typeof head === "number") {
      if (!Array.isArray(value) || head >= value.length)
        return fail(path, "Directive path was reshaped during decoding.");
      return value.map((entry, index) => (index === head ? reinsert(entry, tail, kind) : entry));
    }
    if (!isPlainRecord(value)) return fail(path, "Directive parent was reshaped during decoding.");
    if (tail.length > 0 && !Object.hasOwn(value, head))
      fail(path, "Directive parent disappeared during decoding.");
    return { ...value, [head]: reinsert(value[head], tail, kind) };
  };
  return yield* Effect.try({
    try: () => {
      let result: unknown = decoded;
      for (const directive of [...directives].reverse())
        result = reinsert(result, directive.path, directive.kind);
      return result as LandofileOverlayValue<A>;
    },
    catch: (cause) =>
      cause instanceof LandofileValidationError
        ? cause
        : new LandofileValidationError({
            file,
            message: `Cannot restore directive paths. ${REMEDIATION}`,
            remediation: REMEDIATION,
            issues: validationIssuesFromCause(cause),
          }),
  });
});
