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
import { inertLandofilePath, isLandofileOverride, isLandofileReset, override } from "@lando/sdk/landofile";
import { decideAuthoredValue, includeEntryPath } from "@lando/sdk/landofile/execution-sites";
import type { ParsedPendingSite } from "@lando/sdk/schema";
import { numberText } from "@lando/sdk/yaml";
import { Effect, Predicate, Result } from "effect";
import { authoredSiteId } from "./compiled-sites.ts";
import { recordExpressionEnvironment } from "./environment-dependencies.ts";
import { compileExtraHostParts } from "./extra-host-sites.ts";
import {
  LANDOFILE_LOAD_HELPER_NAMES,
  decodeImplicitFileRef,
  makeLandofileLoadHelperOverrides,
} from "./load-expression-decoders.ts";
import { normalizeLoadExpressionFailure } from "./load-expression-failure.ts";
import { LandofileFileSession } from "./load-expression-file.ts";
import { expressionRefusal, siteRefusal, unsupportedFormRefusal } from "./load-expression-refusal.ts";
import {
  type ResolveLandofileLoadExpressionsOptions,
  callDepth,
  containsContextPath,
  containsLoad,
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
const refusesOnlyLoadHelpers = (cause: ExpressionCause): boolean =>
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
        ...(options.pathPrefix === undefined ? { document: options.value } : {}),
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
        if (includeEntryPath(path) && Predicate.isObject(value) && Object.hasOwn(value, "when")) return value;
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
            pendingSites.push({
              id: authoredSiteId(source),
              path,
              source,
              template:
                decision.extraHost === undefined
                  ? template
                  : compileExtraHostParts(template, text, decision.extraHost),
            });
            return value;
          }
          const { refusal } = decision;
          const source = { file: options.source.sourcePath, layer: options.source.layer, path };
          switch (refusal.reason) {
            case "parse":
              throw new LandofileValidationError({
                file: options.source.sourcePath,
                message: refusal.message,
                remediation: refusal.suggestion,
                issues: [{ path, message: refusal.message, source }],
              });
            case "key-expression":
            case "extra-host-key":
            case "route-read":
            case "service-port":
            case "secret-reference":
              throw siteRefusal(options.source, path, refusal);
            case "deferred-scope":
              throw new NotImplementedError({
                commandId: "landofile.parse",
                message: `${path.join(".")} in ${options.source.sourcePath}: ${refusal.message}`,
                remediation: refusal.suggestion,
              });
            case "expression":
              break;
            default:
              return refusal satisfies never;
          }
          // A template refused only for load helpers still runs as one whole load or import of a literal path.
          const expression = parsed === undefined ? undefined : templateExpression(parsed.template);
          if (
            parsed === undefined ||
            !refusal.causes.every(refusesOnlyLoadHelpers) ||
            expression === undefined ||
            !containsLoad(expression) ||
            containsContextPath(expression)
          ) {
            throw expressionRefusal(options.source, path, refusal);
          }
          const depth = callDepth(expression);
          if (depth > options.policy.maxRecursionDepth) {
            throw new LandofileLoadLimitError({
              message: `Landofile load/import recursion depth ${depth} exceeds the configured limit.`,
              kind: "recursion-depth",
              limit: options.policy.maxRecursionDepth,
              observed: depth,
              sourcePath: options.source.sourcePath,
              remediation: "Raise loadMaxRecursionDepth or simplify the expression.",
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
              acceptingPath: `services.${String(path[1] ?? "<name>")}.security.ca`,
              remediation: "Use load() for plain values or move import() under service security.ca.",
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
