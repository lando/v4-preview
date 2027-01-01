import {
  LandofileImportRefMisuseError,
  LandofileLoadLimitError,
  type LandofileLoadOutsideRootError,
  type LandofileParseError,
  LandofileValidationError,
  NotImplementedError,
} from "@lando/sdk/errors";
import {
  type ExpressionCause,
  containsExpressionOpener,
  containsReservedBinding,
  evaluateTemplateEither,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import {
  inertLandofilePath,
  isLandofileOverride,
  isLandofileReset,
  landofilePolicyPath,
  override,
} from "@lando/sdk/landofile";
import { decideAuthoredValue, includeEntryPath } from "@lando/sdk/landofile/execution-sites";
import type { ParsedPendingSite } from "@lando/sdk/schema";
import { numberText } from "@lando/sdk/yaml";
import { Effect, Predicate, Result } from "effect";
import { authoredSiteId } from "./compiled-sites.ts";
import { readsEnvironment, recordExpressionEnvironment } from "./environment-dependencies.ts";
import { compileExtraHostParts } from "./extra-host-sites.ts";
import {
  LANDOFILE_LOAD_HELPER_NAMES,
  decodeImplicitFileRef,
  makeLandofileLoadHelperOverrides,
} from "./load-expression-decoders.ts";
import { normalizeLoadExpressionFailure } from "./load-expression-failure.ts";
import { LandofileFileSession } from "./load-expression-file.ts";
import { authoredValueRefusal, unsupportedFormRefusal } from "./load-expression-refusal.ts";
import {
  type ResolveLandofileLoadExpressionsOptions,
  assignmentAt,
  callDepth,
  containsContextPath,
  containsLoad,
  invalidAssignmentMapNameAt,
  invalidImportRefPath,
  templateExpression,
} from "./load-expression-shape.ts";
import { loadExpressionFailureKind } from "./load-failures.ts";
import type { LandofileReferencedFile } from "./provenance.ts";

export type { ResolveLandofileLoadExpressionsOptions } from "./load-expression-shape.ts";

export interface ResolvedLandofileLoadExpressions {
  readonly value: unknown;
  readonly pendingSites: readonly ParsedPendingSite[];
  readonly dependencies: ReadonlyArray<LandofileReferencedFile>;
  readonly relaxedReads: ReadonlyArray<{ readonly authoredPath: string; readonly absolutePath: string }>;
}

export type ResolveLandofileLoadExpressionError =
  | NotImplementedError
  | LandofileImportRefMisuseError
  | LandofileLoadLimitError
  | LandofileLoadOutsideRootError
  | LandofileParseError
  | LandofileValidationError;

const loadHelpers: ReadonlySet<string> = new Set(LANDOFILE_LOAD_HELPER_NAMES);
export const refusesOnlyLoadHelpers = (cause: ExpressionCause): boolean =>
  cause._tag === "HelperNotAdmitted" && cause.names.every((name) => loadHelpers.has(name));

// The whole-file renderer escapes every opener it outputs for the value pass to decode. Keys and
// inert values never reach the value parser, so they decode those escapes here.
const decodeRenderedOpeners = (text: string): string => text.replaceAll("{{{{", "{{").replaceAll("$${", "${");

export const resolveLandofileLoadExpressions = (
  options: ResolveLandofileLoadExpressionsOptions,
): Effect.Effect<ResolvedLandofileLoadExpressions, ResolveLandofileLoadExpressionError> =>
  Effect.try({
    try: () => {
      const session = new LandofileFileSession(options.source, options.policy, undefined, (path) =>
        options.recorder?.refusedReads.add(path),
      );
      const pendingSites: ParsedPendingSite[] = [];
      const valueContext = {
        filePath: options.source.sourcePath,
        loads: true,
        ...(options.pathPrefix === undefined ? { document: options.value } : { document: options.document }),
        ...(options.defaultServiceType === undefined
          ? {}
          : { defaultServiceType: options.defaultServiceType }),
      };
      const unsupported = (path: ReadonlyArray<string | number>, description: string): never => {
        throw unsupportedFormRefusal(options.source, path, description);
      };
      const visit = (
        value: unknown,
        path: ReadonlyArray<string | number>,
        authoredKey = path.at(-1),
      ): unknown => {
        try {
          return visitValue(value, path, authoredKey);
        } catch (cause) {
          if (options.recorder === undefined) throw cause;
          const source = { file: options.source.sourcePath, layer: options.source.layer, path };
          const failure = normalizeLoadExpressionFailure(cause, options.source, path);
          if (failure instanceof NotImplementedError) options.recorder.deferRefusal(failure, source);
          else options.recorder.record(failure, { kind: loadExpressionFailureKind(path), source });
          return value;
        }
      };
      const visitValue = (
        value: unknown,
        path: ReadonlyArray<string | number>,
        key: string | number | undefined,
      ): unknown => {
        if (path.length === 1 && path[0] === "variants") return value;
        if (includeEntryPath(path) && Predicate.isObject(value) && Object.hasOwn(value, "when")) return value;
        // An invalid map name has no value site. Validate the surviving key after composition.
        if (invalidAssignmentMapNameAt(path)) return value;
        if (typeof key === "string" && containsExpressionOpener(key)) {
          const parsed = parseLandofileValueEither(key, {
            filePath: options.source.sourcePath,
          });
          if (
            Result.isFailure(parsed) ||
            parsed.success.segments.some((segment) => segment.kind !== "LiteralSegment")
          )
            return unsupported(path, "Key expressions");
        }
        if (
          Predicate.isObject(value) &&
          "_tag" in value &&
          (value._tag === "SecretRef" || value._tag === "BoundText" || value._tag === "RouteText")
        )
          return unsupported(path, "Reserved binding objects");
        if (typeof value === "string" && options.wholeFileLando && inertLandofilePath(path))
          return decodeRenderedOpeners(value);
        if (typeof value === "string") {
          if (!containsExpressionOpener(value)) return value;
          const assignment = assignmentAt(value, path);
          // An unusable name has no value site. Composition diagnoses the original entry.
          if (assignment?.entry.kind === "invalid") return value;
          const decision = decideAuthoredValue(value, path, valueContext);
          if (decision._tag === "Literal") return value;
          session.beginExpression();
          const parsed = decision._tag === "Admitted" ? decision : decision.parsed;
          if (parsed !== undefined && options.environmentRecorder !== undefined)
            recordExpressionEnvironment(options.environmentRecorder, parsed.template);
          if (decision._tag === "Admitted") {
            const { text, template } = decision;
            if (
              template.segments.every(
                (segment) => segment.kind === "LiteralSegment" || segment.kind === "CommentSegment",
              )
            ) {
              const literal = evaluateTemplateEither(template, {});
              if (Result.isFailure(literal)) throw literal.failure;
              return text === value
                ? literal.success
                : `${value.slice(0, value.indexOf("=") + 1)}${String(literal.success)}`;
            }
            const source = { file: options.source.sourcePath, layer: options.source.layer, path };
            const site = {
              id: authoredSiteId(source),
              path,
              source,
              template:
                decision.extraHost === undefined
                  ? template
                  : compileExtraHostParts(template, text, decision.extraHost),
            };
            pendingSites.push(site);
            if (readsEnvironment(template)) options.environmentRecorder?.sites.push(site);
            return value;
          }
          const { refusal } = decision;
          if (
            options.deferUnkeyableAssignmentExpressions &&
            refusal.reason === "key-expression" &&
            assignment?.entry.kind === "bare"
          )
            return value;
          // A template refused only for load helpers still runs as one whole load or import of a literal path.
          const expression =
            refusal.reason === "expression" && parsed !== undefined
              ? templateExpression(parsed.template)
              : undefined;
          if (
            refusal.reason !== "expression" ||
            parsed === undefined ||
            !refusal.causes.every(refusesOnlyLoadHelpers) ||
            expression === undefined ||
            !containsLoad(expression) ||
            containsContextPath(expression)
          )
            throw authoredValueRefusal(options.source, path, refusal);
          const depth = callDepth(expression);
          if (depth > options.policy.maxRecursionDepth) {
            throw new LandofileLoadLimitError({
              message: `Landofile load/import calls are nested ${depth} deep, over the limit of ${options.policy.maxRecursionDepth}.`,
              kind: "recursion-depth",
              limit: options.policy.maxRecursionDepth,
              observed: depth,
              sourcePath: options.source.sourcePath,
              remediation: "Simplify the expression so its load/import calls nest less deeply.",
            });
          }
          const { text } = parsed;
          const evaluated = evaluateTemplateEither(
            parsed.template,
            {},
            {
              filePath: options.source.sourcePath,
              helperOverrides: makeLandofileLoadHelperOverrides(session),
            },
          );
          if (Result.isFailure(evaluated)) throw evaluated.failure;
          const result = decodeImplicitFileRef(session, evaluated.success);
          if (containsReservedBinding(result))
            return unsupported(path, "Reserved binding objects from load/import");
          if (
            text !== value &&
            typeof result !== "string" &&
            typeof result !== "number" &&
            typeof result !== "boolean"
          )
            return unsupported(path, "Non-scalar environment list results");
          const producedImportRefPath = invalidImportRefPath(result, path);
          if (producedImportRefPath !== undefined) {
            throw new LandofileImportRefMisuseError({
              message: `import() is not accepted at ${producedImportRefPath.join(".")}.`,
              sourcePath: options.source.sourcePath,
              configPath: producedImportRefPath.join("."),
              acceptingPath: `services.${String(landofilePolicyPath(path)[1] ?? "<name>")}.tls.ca.certs`,
              remediation:
                "Use load() for plain values, or move import() into the services.<name>.tls.ca.certs list.",
            });
          }
          return text === value
            ? result
            : `${value.slice(0, value.indexOf("=") + 1)}${typeof result === "number" ? numberText(result) : String(result)}`;
        }
        if (!Predicate.isObjectOrArray(value)) return value;
        if (isLandofileReset(value)) return value;
        if (isLandofileOverride(value)) {
          const resolved = visit(value.value, path, key);
          return resolved === value.value ? value : override(resolved);
        }
        if (assignmentAt(value, path)?.entry.kind === "invalid") return value;
        if (options.wholeFileLando && !Array.isArray(value)) {
          const keys = Object.keys(value);
          if (keys.some((key) => key.includes("{{{{") || key.includes("$${"))) {
            const decodedKeys = new Map<string, string>();
            for (const key of keys) {
              const decoded = decodeRenderedOpeners(key);
              if (decodedKeys.has(decoded)) {
                const source = options.source;
                const keyPath = [...path, decoded];
                const message = "Two mapping keys become the same key after template rendering.";
                const remediation = "Give those entries distinct names after rendering.";
                throw new LandofileValidationError({
                  file: source.sourcePath,
                  message,
                  remediation,
                  issues: [
                    {
                      path: keyPath,
                      message,
                      suggestion: remediation,
                      source: { file: source.sourcePath, layer: source.layer, path: keyPath },
                    },
                  ],
                });
              }
              decodedKeys.set(decoded, key);
            }
            return Object.fromEntries(
              [...decodedKeys].map(([decoded, key]) => [
                decoded,
                visit(Reflect.get(value, key), [...path, decoded], key),
              ]),
            );
          }
        }
        let resolved: object | undefined;
        for (const key of Object.keys(value)) {
          const entry = Reflect.get(value, key);
          const next = visit(entry, [...path, Array.isArray(value) ? Number(key) : key]);
          if (next === entry) continue;
          resolved ??= Array.isArray(value) ? [...value] : { ...value };
          Reflect.set(resolved, key, next);
        }
        return resolved ?? value;
      };
      const value = visit(options.value, options.pathPrefix ?? []);
      options.pendingSites?.push(...pendingSites);
      return {
        value,
        pendingSites,
        dependencies: session.dependencies,
        relaxedReads: session.relaxedReads,
      };
    },
    catch: (cause) => normalizeLoadExpressionFailure(cause, options.source),
  });
