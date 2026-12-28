import { recipeOptionScope } from "@lando/landofile/recipe-expressions";
import {
  containsExpressionOpener,
  evaluateTemplateEither,
  expressionTouchesOnlyScopes,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { compareKeyPaths, isPlainRecord } from "@lando/sdk/landofile";
import { SNAPSHOT_RENDER_BUDGET } from "@lando/sdk/recipes";
import {
  type ConfigTranslateDiagnostic,
  type ConfigTranslateExpectation,
  ServiceConfig,
} from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";
import { assessServiceHome } from "./home-assessment.ts";

const unresolved = (reason: string) => ({ kind: "unresolved", reason }) as const;

const resolveHomeSetting = (
  value: unknown,
  recipe: ReturnType<typeof recipeOptionScope>,
): Option.Option<unknown> => {
  if (typeof value !== "string" || !containsExpressionOpener(value)) return Option.some(value);
  const parsed = parseLandofileValueEither(value, { filePath: "<converted Landofile>" });
  if (
    Result.isFailure(parsed) ||
    !expressionTouchesOnlyScopes(parsed.success, recipe === undefined ? [] : ["recipe"])
  )
    return Option.none();
  const evaluated = evaluateTemplateEither(parsed.success, { recipe }, { budget: SNAPSHOT_RENDER_BUDGET });
  return Result.isSuccess(evaluated) ? Option.some(evaluated.success) : Option.none();
};

const homeFields = (
  raw: unknown,
  recipe: ReturnType<typeof recipeOptionScope>,
): Result.Result<ServiceConfig, string> | undefined => {
  if (!isPlainRecord(raw)) return Result.fail("the service is not in the converted Landofile");
  const fields: Record<string, unknown> = {};
  for (const key of ["home", "type", "image", "user", "build"] as const) {
    if (!Object.hasOwn(raw, key)) continue;
    const resolved = resolveHomeSetting(raw[key], recipe);
    if (Option.isNone(resolved))
      return Result.fail(`the service's ${key} setting could not be resolved during conversion`);
    const value = resolved.value;
    if (key === "home" && (value === false || (isPlainRecord(value) && value.path !== undefined)))
      return undefined;
    fields[key] = value;
  }
  const decoded = Schema.decodeUnknownResult(ServiceConfig)(fields);
  return Result.isSuccess(decoded)
    ? Result.succeed(decoded.success)
    : Result.fail("the converted service settings are incomplete or invalid");
};

export const orderTranslateDiagnostics = (
  diagnostics: readonly ConfigTranslateDiagnostic[],
  sources: readonly string[],
) =>
  diagnostics.toSorted(
    (a, b) =>
      sources.indexOf(a.sourceId) - sources.indexOf(b.sourceId) ||
      (a.span?.start.line ?? 0) - (b.span?.start.line ?? 0) ||
      (a.span?.start.column ?? 0) - (b.span?.start.column ?? 0) ||
      compareKeyPaths(a.keyPath, b.keyPath),
  );

export const assessTranslateExpectations = Effect.fn("ConfigTranslate.assessExpectations")(function* (
  expectations: readonly ConfigTranslateExpectation[] | undefined,
  context: Readonly<Record<string, unknown>>,
): Effect.fn.Return<readonly ConfigTranslateDiagnostic[]> {
  if (expectations === undefined || expectations.length === 0) return [];
  const registry = Option.getOrUndefined(yield* Effect.serviceOption(PluginRegistry));
  const recipe = recipeOptionScope(context);
  const services = isPlainRecord(context.services) ? context.services : {};
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const seen = new Set<string>();
  for (const { service, sourceId, keyPath } of expectations) {
    if (seen.has(service)) continue;
    seen.add(service);
    const authored = services[service];
    // A derived service shares its ordinary parent's home intent and store.
    const parent = isPlainRecord(authored) && typeof authored.from === "string" ? authored.from : undefined;
    const homeOwner = parent ?? service;
    const raw = services[homeOwner];
    const invalidParent = parent !== undefined && (!isPlainRecord(raw) || raw.from !== undefined);
    const decoded = invalidParent
      ? Result.fail("the derived service has no ordinary parent")
      : homeFields(raw, recipe);
    if (decoded === undefined) continue;
    const assessment =
      registry === undefined
        ? unresolved("the service catalog is unavailable")
        : Result.isFailure(decoded)
          ? unresolved(decoded.failure)
          : yield* assessServiceHome(registry, homeOwner, decoded.success);
    const location = {
      sourceId,
      keyPath,
      kind: "needs-review" as const,
    };
    const homeSetting = `services.${homeOwner}.home.path in the converted Landofile to the user's absolute home path`;
    const backup = "Back up any files you need from the Lando 3 home before switching.";
    switch (assessment.kind) {
      case "persisted":
        break;
      case "not-persisted": {
        const type = Result.isSuccess(decoded) ? (decoded.success.type ?? homeOwner) : homeOwner;
        const reason =
          assessment.reason === "custom-image"
            ? "it uses a custom image"
            : assessment.reason === "no-identity"
              ? `Lando doesn't know the home directory for service type ${type}`
              : `Lando doesn't know where ${assessment.user}'s home is for service type ${type}`;
        diagnostics.push({
          ...location,
          message: `Lando 4 won't automatically keep files in the ${service} service's home directory across rebuilds: ${reason}.`,
          remediation: `${backup} Set ${homeSetting}.`,
        });
        break;
      }
      case "unresolved":
        diagnostics.push({
          ...location,
          message: `Lando 4 may not automatically keep files in the ${service} service's home directory across rebuilds: ${assessment.reason}.`,
          remediation:
            raw === undefined || invalidParent
              ? backup
              : `${backup} After lando start, check the home row in lando info. If the home isn't kept, set ${homeSetting}.`,
        });
        break;
      default:
        assessment satisfies never;
    }
  }
  return diagnostics;
});
