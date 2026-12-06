import {
  LandofileImportRefMisuseError,
  LandofileLoadLimitError,
  type LandofileLoadOutsideRootError,
  type LandofileParseError,
  LandofileValidationError,
  NotImplementedError,
} from "@lando/sdk/errors";
import {
  containsReservedBinding,
  evaluateTemplateEither,
  expressionInterpolationsTouchOnlyScopes,
  expressionScopeMembers,
  expressionScopeRoots,
  parseExpressionEither,
} from "@lando/sdk/expressions";
import { isLandofileOverride, isLandofileReset, override } from "@lando/sdk/landofile";
import {
  INVOCATION_SCOPES,
  executableExpressionPath,
  executionSiteAt,
  servicePortExpression,
} from "@lando/sdk/landofile/execution-sites";
import { PUBLIC_ROUTE_FACTS, type ParsedPendingSite } from "@lando/sdk/schema";
import { numberText } from "@lando/sdk/yaml";
import { Effect, Predicate, Result } from "effect";
import { authoredSiteId } from "./compiled-sites.ts";
import { recordExpressionEnvironment } from "./environment-dependencies.ts";
import { compileExtraHostParts, deferredExtraHostKey, extraHostListPath } from "./extra-host-sites.ts";
import { includeEntryPath } from "./include-condition-shape.ts";
import { decodeImplicitFileRef, makeLandofileLoadHelperOverrides } from "./load-expression-decoders.ts";
import { normalizeLoadExpressionFailure } from "./load-expression-failure.ts";
import { LandofileFileSession } from "./load-expression-file.ts";
import {
  type ResolveLandofileLoadExpressionsOptions,
  callDepth,
  containsContextPath,
  containsLoad,
  invalidImportRefPath,
  keyValueEntryHasExpression,
  keyValueEntryPath,
  templateExpression,
} from "./load-expression-shape.ts";
import { loadExpressionFailureKind } from "./load-failures.ts";
import type { LandofileReferencedFile } from "./provenance.ts";
import { LOAD_DEFERRED_EXPRESSION_SCOPES } from "./recipe-expressions.ts";
import { routeUrlSiteError } from "./route-url-expression.ts";
import { eligibleBindingPath, isLoweredSecretReferenceSite } from "./secret-reference.ts";
import { servicePortSiteError } from "./service-port-sites.ts";
import { deferredToolingScopeError } from "./tooling-deferred-scopes.ts";
import { loweredSecretRefusal } from "./tooling-shell-binding.ts";
import { unsupportedSecretReferenceError } from "./unsupported-secret-reference.ts";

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

/** Which shell, if any, reads a command written at `path`. */
const commandShell = (path: ReadonlyArray<string | number>): "host-or-service" | "service" | undefined => {
  const [root, name, field, index, leaf] = path;
  if (typeof name !== "string") return undefined;
  if (root === "tooling")
    return (field === "cmd" && index === undefined) ||
      (field === "cmds" && typeof index === "number" && (leaf === undefined || leaf === "cmd"))
      ? "host-or-service"
      : undefined;
  if (root === "events" && typeof field === "number")
    return index === undefined || index === "cmd" || index === "defer" ? "host-or-service" : undefined;
  if (root !== "services") return undefined;
  if ((field === "readiness" || field === "healthcheck") && index === "command" && leaf === undefined)
    return "host-or-service";
  return (field === "command" || field === "readiness" || field === "healthcheck") && index === undefined
    ? "service"
    : undefined;
};

const shellParameterSuggestion = (path: ReadonlyArray<string | number>, name: string): string => {
  switch (commandShell(path)) {
    case "host-or-service":
      return `Write $\${${name}} to pass it to a container shell, $${name} in a service: ":host" command, or {{ env.${name} }} for your host's value.`;
    case "service":
      return `Write $\${${name}} to pass it to the service's shell, or {{ env.${name} }} for your host's value.`;
    case undefined:
      return `Write {{ env.${name} }} for your host's value, or $\${${name}} to keep the text as written.`;
  }
};

export const resolveLandofileLoadExpressions = (
  options: ResolveLandofileLoadExpressionsOptions,
): Effect.Effect<ResolvedLandofileLoadExpressions, ResolveLandofileLoadExpressionError> =>
  Effect.try({
    try: () => {
      const session = new LandofileFileSession(options.source, options.policy);
      const pendingSites: ParsedPendingSite[] = [];
      const unsupported = (
        path: ReadonlyArray<string | number>,
        description: string,
        shell?: { readonly name: string; readonly operator: string },
        scopeRoots: readonly string[] = [],
      ): never => {
        const message =
          shell === undefined
            ? scopeRoots.length === 0
              ? `${description} are not supported at ${path.join(".")}.`
              : `The ${scopeRoots.map((root) => `\`${root}\``).join(", ")} ${scopeRoots.length === 1 ? "scope is" : "scopes are"} not available in Landofile values (${path.join(".")}).`
            : `\`\${${shell.name}${shell.operator === "plain" ? "" : "..."}}\` at ${path.join(".")} is shell syntax Lando does not expand.`;
        const suggestion =
          shell === undefined
            ? scopeRoots.some((root) => root === "info" || root === "service")
              ? `Read a public route fact with \`{{ services.<name>.<fact> }}\` (${PUBLIC_ROUTE_FACTS.join(", ")}) in a service's map-form environment, a tooling command, env value, or var, or an event step; \`{{ service.<fact> }}\` works only in a service's map-form environment.`
              : "Use {{ env.NAME }} for host values, $${NAME} for literal shell text, or a supported deferred scope."
            : shellParameterSuggestion(path, shell.name);
        throw new LandofileValidationError({
          file: options.source.sourcePath,
          message,
          remediation: suggestion,
          issues: [
            {
              path,
              message,
              rule: "unsupported-expression",
              suggestion,
              source: { file: options.source.sourcePath, layer: options.source.layer, path },
            },
          ],
        });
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
        if (typeof key === "string" && (key.includes("{{") || key.includes("${"))) {
          const parsed = parseExpressionEither(key, {
            filePath: options.source.sourcePath,
            bareShellParameters: "preserve",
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
        if (
          typeof value === "string" &&
          path[0] !== "recipe" &&
          (value.includes("{{") || value.includes("${"))
        ) {
          session.beginExpression();
          if (keyValueEntryHasExpression(value, path, options.source.sourcePath))
            return unsupported(path, "Key expressions");
          const text =
            typeof path.at(-1) === "number" && keyValueEntryPath(path) && value.includes("=")
              ? value.slice(value.indexOf("=") + 1)
              : value;
          const extraHost = extraHostListPath(path);
          let hostSeparator: number | undefined;
          const parsed = parseExpressionEither(text, {
            filePath: options.source.sourcePath,
            bareShellParameters: "preserve",
            ...(extraHost
              ? {
                  literalSeparator: {
                    characters: ":=",
                    onMatch: (offset: number) => {
                      hostSeparator = offset;
                    },
                  },
                }
              : {}),
          });
          if (Result.isFailure(parsed))
            throw new LandofileValidationError({
              file: options.source.sourcePath,
              message: parsed.failure.message,
              remediation: parsed.failure.remediation,
              issues: [
                {
                  path,
                  message: parsed.failure.message,
                  source: { file: options.source.sourcePath, layer: options.source.layer, path },
                },
              ],
            });
          if (extraHost && deferredExtraHostKey(parsed.success)) return unsupported(path, "Key expressions");
          const routeError = routeUrlSiteError(parsed.success, {
            file: options.source.sourcePath,
            layer: options.source.layer,
            path,
          });
          if (routeError !== undefined) throw routeError;
          if (options.environmentRecorder !== undefined)
            recordExpressionEnvironment(options.environmentRecorder, parsed.success);
          const deferred = deferredToolingScopeError(parsed.success, path, options.source.sourcePath);
          if (deferred !== undefined) throw deferred;
          const self = servicePortExpression(parsed.success, path);
          if (self === "unsupported-site" || self === "unsupported-member") {
            throw servicePortSiteError(
              { file: options.source.sourcePath, layer: options.source.layer, path },
              self,
            );
          }
          const references = parsed.success.segments.flatMap((segment) =>
            segment.kind === "SecretRefSegment" ? [segment.name] : [],
          );
          const bindable = eligibleBindingPath(path);
          const lowered =
            references.length > 0 && !bindable && isLoweredSecretReferenceSite(executionSiteAt(path), path);
          if (references.length > 0 && !bindable && !lowered)
            throw unsupportedSecretReferenceError({
              source: { file: options.source.sourcePath, layer: options.source.layer, path },
              references,
              value,
              ...(options.pathPrefix === undefined ? { document: options.value } : {}),
              ...(options.defaultServiceType === undefined
                ? {}
                : { defaultServiceType: options.defaultServiceType }),
            });
          if (
            lowered &&
            parsed.success.segments.every(
              (segment) =>
                segment.kind === "LiteralSegment" ||
                segment.kind === "CommentSegment" ||
                segment.kind === "SecretRefSegment",
            )
          ) {
            const refusal = loweredSecretRefusal(parsed.success);
            if (refusal !== undefined)
              throw unsupportedSecretReferenceError({
                source: { file: options.source.sourcePath, layer: options.source.layer, path },
                references,
                value,
                context: refusal.context,
              });
          }
          const shell = parsed.success.segments.find((segment) => segment.kind === "ShellParamSegment");
          if (shell !== undefined) return unsupported(path, "Configuration expressions", shell);
          const secretMembers = expressionScopeMembers(parsed.success, "secrets");
          const scopes =
            (bindable || lowered) && secretMembers.analyzable
              ? [...LOAD_DEFERRED_EXPRESSION_SCOPES, "secrets"]
              : LOAD_DEFERRED_EXPRESSION_SCOPES;
          const admittedScopes = [
            ...scopes,
            ...(executableExpressionPath(path) ? INVOCATION_SCOPES : []),
            ...(self === "supported" || self === "route-fact" ? ["service"] : []),
          ];
          if (expressionInterpolationsTouchOnlyScopes(parsed.success, admittedScopes)) {
            if (
              parsed.success.segments.every(
                (segment) => segment.kind === "LiteralSegment" || segment.kind === "CommentSegment",
              )
            ) {
              const literal = evaluateTemplateEither(parsed.success, {});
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
              template: extraHost
                ? compileExtraHostParts(parsed.success, text, hostSeparator)
                : parsed.success,
            });
            return value;
          }
          const expression = templateExpression(parsed.success);
          if (expression === undefined || !containsLoad(expression) || containsContextPath(expression)) {
            return unsupported(
              path,
              "Template expressions",
              undefined,
              [...expressionScopeRoots(parsed.success)].filter((root) => !admittedScopes.includes(root)),
            );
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
          const evaluated = evaluateTemplateEither(
            parsed.success,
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
          const resolved = visit(value.value, path);
          return resolved === value.value ? value : override(resolved);
        }
        if (options.wholeFileLando && !Array.isArray(value)) {
          const keys = Object.keys(value);
          if (keys.some((key) => key.includes("{{{{") || key.includes("$${"))) {
            const decodedKeys = new Map<string, string>();
            for (const key of keys) {
              const decoded = key.replaceAll("{{{{", "{{").replaceAll("$${", "${");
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
