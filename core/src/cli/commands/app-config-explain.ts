import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAtPath } from "@lando/engine/config-write/dot-path";
import { authoredMasking, selectConfigValue } from "@lando/engine/config-write/selector";
import { collectRecipeSites } from "@lando/engine/landofile/recipe-sites";
import {
  collectAuthoredRedactionTokens,
  registerLandofileRedaction,
  withEventCommandRedaction,
} from "@lando/engine/services/app-plan-redaction";
import { lando3Failure } from "@lando/landofile/legacy-load-failure";
import { parseLandofile } from "@lando/landofile/parser";
import { mapFailures } from "@lando/sdk/command-result";
import {
  type Lando3LandofileDetected,
  type LandofileNotFoundError,
  LandofileParseError,
} from "@lando/sdk/errors";
import { encodeLandofileSourceValue } from "@lando/sdk/landofile";
import { validateLandofileRecipeProvenance } from "@lando/sdk/recipes";
import type { LandofileRecipeProvenance, RecipeOptionValue, RecipeSnapshot } from "@lando/sdk/schema";
import { sameRecipeVersion } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { lookupRecipeSnapshot } from "../../recipes/builtin/snapshots.ts";
import { CliInvocation } from "../../runtime/invocation-context";
import type { AppConfigExplainResult, ExplainBlockedReason } from "./app-config-explain-output.ts";
import {
  CANONICAL_LANDOFILE,
  PROGRAMMATIC_LANDOFILE,
  discoverRecipeAnalysisRoot,
  generatedServiceNames,
  matchesRecipeExpression,
  provenanceWithoutServiceMap,
  recipePaths,
  renderForDocument,
} from "./app-config-recipe-analysis.ts";
import { maskNamedField, readMasked } from "./config-redaction.ts";

export {
  AppConfigExplainResultSchema,
  ExplainBlockedReason,
  renderAppConfigExplainResult,
} from "./app-config-explain-output.ts";

export const APP_CONFIG_EXPLAIN_MAX_BYTES = 1_048_576;
const EXPLAIN_MAX_SERVICES = 128;
const EXPLAIN_MAX_OPTIONS = 128;
const EXPLAIN_MAX_SITES_PER_OPTION = 128;

export type { AppConfigExplainResult } from "./app-config-explain-output.ts";

export interface AppConfigExplainOptions {
  readonly cwd?: string;
}

export type AppConfigExplainError = LandofileNotFoundError | LandofileParseError | Lando3LandofileDetected;

type ExplainComparison = AppConfigExplainResult["comparison"];
type ExplainReference = AppConfigExplainResult["options"][number]["references"][number];
type ExplainTakenOverSite = AppConfigExplainResult["options"][number]["takenOver"][number];

const REMEDIATION: Readonly<Record<ExplainBlockedReason, string>> = {
  "no-recipe": "Only a Landofile written by `lando init` from a recipe records provenance to explain.",
  "invalid-provenance": "Correct the recipe identity, version, options, and service map in the Landofile.",
  "programmatic-landofile":
    "Provenance comparison never executes a programmatic Landofile. Inspect the recipe values in that file directly.",
  "includes-present":
    "Comparison never follows includes. Inline the included values, or read the included files yourself.",
  "unknown-recipe": "Install the plugin that publishes this recipe, or check the recorded recipe id.",
  "identity-mismatch":
    "The installed recipe is a different version than the one recorded. Run `lando app:config:migrate` to move the file forward.",
  "render-failed": "The recipe snapshot could not be rendered with the recorded option values.",
  "invalid-service-map":
    "Every `recipe.services` key must name a service the recipe generated, and no two keys may map to the same name.",
};

const blocked = (reason: ExplainBlockedReason, detail: string): ExplainComparison => ({
  status: "blocked",
  reason,
  detail,
  remediation: REMEDIATION[reason],
});

const readOptions = (
  provenance: LandofileRecipeProvenance | undefined,
): ReadonlyMap<string, RecipeOptionValue> => {
  const options = new Map<string, RecipeOptionValue>();
  if (provenance === undefined) return options;
  for (const [name, value] of Object.entries(provenance.options)) options.set(name, value);
  return options;
};

const readDefaults = (snapshot: RecipeSnapshot | undefined): ReadonlyMap<string, RecipeOptionValue> => {
  const defaults = new Map<string, RecipeOptionValue>();
  if (snapshot === undefined) return defaults;
  for (const [name, value] of Object.entries(snapshot.defaults)) defaults.set(name, value);
  return defaults;
};

interface SemanticComparison {
  readonly comparison: ExplainComparison;
  /** Generated sites keyed by option name, empty unless the comparison matched. */
  readonly takenOver: ReadonlyMap<string, ReadonlyArray<ExplainTakenOverSite>>;
  readonly services: ReadonlyArray<{ readonly generated: string; readonly current: string }>;
}

/**
 * A generated site stays managed only while the current value parses to the
 * exact same expression tree. Equality of the resolved value proves nothing:
 * replacing `{{ recipe.php }}` with the same PHP version is still a takeover,
 * and keeping the option reference while changing a surrounding constant is too.
 */
const compareAgainstSnapshot = (
  provenance: LandofileRecipeProvenance,
  document: Record<string, unknown>,
  filePath: string,
): SemanticComparison => {
  const empty = new Map<string, ReadonlyArray<ExplainTakenOverSite>>();
  const snapshot = lookupRecipeSnapshot(provenance.id);
  if (snapshot === undefined) {
    return {
      comparison: blocked(
        "unknown-recipe",
        `No installed recipe publishes a snapshot for "${provenance.id}".`,
      ),
      takenOver: empty,
      services: [],
    };
  }
  if (!sameRecipeVersion(provenance.producer, snapshot.identity)) {
    return {
      comparison: blocked(
        "identity-mismatch",
        `The Landofile records ${provenance.producer.manifestVersion}, but the installed recipe publishes ${snapshot.identity.manifestVersion}.`,
      ),
      takenOver: empty,
      services: [],
    };
  }

  const rendered = renderForDocument(snapshot, provenance.options, document);
  if (Result.isFailure(rendered)) {
    return {
      comparison: blocked("render-failed", rendered.failure),
      takenOver: empty,
      services: [],
    };
  }

  const generated = generatedServiceNames(rendered.success);
  const mappings = Object.entries(provenance.services ?? {});
  const unknown = mappings.filter(([name]) => !generated.has(name)).map(([name]) => name);
  if (unknown.length > 0) {
    return {
      comparison: blocked(
        "invalid-service-map",
        `\`recipe.services\` names ${unknown.join(", ")}, which this recipe never generated.`,
      ),
      takenOver: empty,
      services: [],
    };
  }

  const serviceMap = new Map(mappings);
  const destinations = new Map<string, string>();
  for (const name of generated) {
    const current = serviceMap.get(name) ?? name;
    const previous = destinations.get(current);
    if (previous !== undefined) {
      return {
        comparison: blocked(
          "invalid-service-map",
          `\`recipe.services\` maps both ${previous} and ${name} onto "${current}".`,
        ),
        takenOver: empty,
        services: [],
      };
    }
    destinations.set(current, name);
  }

  const takenOver = new Map<string, ExplainTakenOverSite[]>();
  const paths = recipePaths(rendered.success, document, serviceMap);
  for (const site of collectRecipeSites(rendered.success, filePath).sites) {
    const path = paths.path(site.path);
    const current = path === undefined ? undefined : getAtPath(document, path);
    if (matchesRecipeExpression(current, site.template, serviceMap)) continue;
    const shown =
      path === undefined
        ? undefined
        : Result.getOrUndefined(
            selectConfigValue(document, path, filePath, (tree, at) => readMasked(tree, at, authoredMasking)),
          );
    for (const option of site.options) {
      const entries = takenOver.get(option) ?? [];
      entries.push({
        path: path ?? site.path,
        generatedExpression: site.source,
        ...(shown === undefined ? {} : { currentValue: encodeLandofileSourceValue(shown) }),
      });
      takenOver.set(option, entries);
    }
  }
  for (const entries of takenOver.values())
    entries.sort((left, right) => left.path.localeCompare(right.path));

  return {
    comparison: { status: "matched", snapshotVersion: snapshot.identity.manifestVersion },
    takenOver,
    services: mappings.map(([generatedName, current]) => ({ generated: generatedName, current })),
  };
};

const readProvenance = (
  raw: unknown,
  lando3: Lando3LandofileDetected | undefined,
): {
  readonly form: AppConfigExplainResult["form"];
  readonly recipe: AppConfigExplainResult["recipe"];
  readonly provenance?: LandofileRecipeProvenance;
  readonly blockedComparison?: ExplainComparison;
} => {
  if (raw === undefined) {
    return {
      form: "absent",
      recipe: undefined,
      blockedComparison: blocked("no-recipe", "This Landofile records no `recipe:` provenance."),
    };
  }
  const validated = validateLandofileRecipeProvenance(raw);
  if (Result.isFailure(validated)) {
    const reason: ExplainBlockedReason =
      validated.failure.reason === "service-map-not-injective" ? "invalid-service-map" : "invalid-provenance";
    const facts =
      validated.failure.reason === "service-map-not-injective" ? provenanceWithoutServiceMap(raw) : undefined;
    return {
      form: "declarative",
      recipe:
        facts !== undefined
          ? { id: facts.id, version: facts.version, producer: facts.producer }
          : typeof raw === "object" && raw !== null && typeof (raw as { id?: unknown }).id === "string"
            ? { id: (raw as { readonly id: string }).id }
            : undefined,
      ...(facts === undefined ? {} : { provenance: facts }),
      blockedComparison:
        lando3 === undefined
          ? blocked(reason, validated.failure.message)
          : { status: "blocked", reason, detail: lando3.message, remediation: lando3.remediation },
    };
  }
  const provenance = validated.success;
  return {
    form: "declarative",
    recipe: { id: provenance.id, version: provenance.version, producer: provenance.producer },
    provenance,
  };
};

/**
 * The canonical Landofile is parsed raw and alone: merging layers would resolve
 * `{{ recipe.<option> }}` into its value and destroy the very sites this report
 * exists to show, and following includes is forbidden outright. Nothing here
 * writes a file, builds a plan, contacts a provider, or executes app code.
 */
export const appConfigExplain = Effect.fn("AppConfigExplain.explain")(function* (
  options: AppConfigExplainOptions = {},
): Effect.fn.Return<AppConfigExplainResult, AppConfigExplainError, never> {
  const cwd = options.cwd ?? (yield* CliInvocation).cwd;
  const discovered = yield* discoverRecipeAnalysisRoot(cwd);
  const { appRoot, dualForm } = discovered;

  const programmaticPath = join(appRoot, PROGRAMMATIC_LANDOFILE);
  const landofilePath = join(appRoot, CANONICAL_LANDOFILE);
  const [programmaticFile, yamlExists] = yield* Effect.promise(() =>
    Promise.all([Bun.file(programmaticPath).exists(), Bun.file(landofilePath).exists()]),
  );
  const programmatic = dualForm || programmaticFile;
  if (programmatic && !yamlExists) {
    return {
      landofilePath: programmaticPath,
      form: "programmatic",
      comparison: blocked(
        "programmatic-landofile",
        "A programmatic Landofile is opaque to provenance comparison and is never executed for it.",
      ),
      bounds: { _tag: "complete" },
      services: [],
      options: [],
    } satisfies AppConfigExplainResult;
  }

  const bytes = yield* Effect.tryPromise({
    try: () =>
      Bun.file(landofilePath)
        .slice(0, APP_CONFIG_EXPLAIN_MAX_BYTES + 1)
        .bytes(),
    catch: (cause) =>
      new LandofileParseError({
        message: cause instanceof Error ? cause.message : `Failed to read ${landofilePath}.`,
        filePath: landofilePath,
        line: undefined,
        column: undefined,
        remediation: `Ensure ${landofilePath} exists and is readable.`,
        cause,
      }),
  });
  if (bytes.byteLength > APP_CONFIG_EXPLAIN_MAX_BYTES) {
    return yield* Effect.fail(
      new LandofileParseError({
        message: `Landofile exceeds the ${APP_CONFIG_EXPLAIN_MAX_BYTES}-byte explain limit.`,
        filePath: landofilePath,
        line: undefined,
        column: undefined,
        remediation: `Reduce ${landofilePath} below the explain size limit or split large includes out of the Landofile.`,
        cause: "input-budget",
      }),
    );
  }
  const content = new TextDecoder().decode(bytes);
  const lando3 = yield* lando3Failure(landofilePath, content);
  const parsed = yield* parseLandofile({ file: landofilePath, content, cwd: appRoot }).pipe(
    mapFailures((error) => lando3 ?? error),
  );
  const document = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<string, unknown>;

  yield* registerLandofileRedaction(
    yield* withEventCommandRedaction(collectAuthoredRedactionTokens(document, undefined), [document], {
      appRoot,
    }),
  );

  const { recipe: recipeField, ...authoring } = document;
  const { sites: currentSites } = collectRecipeSites(authoring, landofilePath);
  const read = readProvenance(recipeField, lando3);

  const includes = document.includes !== undefined;
  const skipSemantic = programmatic || includes || read.blockedComparison !== undefined;
  const semantic =
    skipSemantic || read.provenance === undefined
      ? undefined
      : compareAgainstSnapshot(read.provenance, document, landofilePath);

  const comparison: ExplainComparison = programmatic
    ? blocked(
        "programmatic-landofile",
        "A programmatic Landofile is opaque to provenance comparison and is never executed for it.",
      )
    : (read.blockedComparison ??
      (includes
        ? blocked(
            "includes-present",
            "This Landofile pulls in `includes:`, whose content is never followed for comparison.",
          )
        : (semantic?.comparison ?? blocked("no-recipe", "This Landofile records no `recipe:` provenance."))));

  const matched = comparison.status === "matched";
  const recordedOptions = readOptions(read.provenance);
  const defaults = readDefaults(matched ? lookupRecipeSnapshot(read.provenance?.id ?? "") : undefined);
  const takenOver = semantic?.takenOver ?? new Map<string, ReadonlyArray<ExplainTakenOverSite>>();

  const referencesByOption = new Map<string, ExplainReference[]>();
  for (const site of currentSites) {
    for (const name of site.options) {
      const entries = referencesByOption.get(name) ?? [];
      entries.push({ path: site.path, expression: site.source });
      referencesByOption.set(name, entries);
    }
  }

  const names = [...new Set([...recordedOptions.keys(), ...referencesByOption.keys()])].sort();
  const reported = names.map((name) => {
    const value = recordedOptions.get(name);
    const fallback = defaults.get(name);
    const declaredDefault = matched && fallback !== undefined ? fallback : undefined;
    const references = (referencesByOption.get(name) ?? []).toSorted((left, right) =>
      left.path.localeCompare(right.path),
    );
    return {
      name,
      ...(value === undefined ? {} : { value: maskNamedField(name, value) }),
      ...(declaredDefault === undefined ? {} : { default: maskNamedField(name, declaredDefault) }),
      ...(matched && value !== undefined
        ? {
            status: isDeepStrictEqual(value, declaredDefault)
              ? ("accepted-by-value" as const)
              : ("chosen-by-value" as const),
          }
        : {}),
      references: references.slice(0, EXPLAIN_MAX_SITES_PER_OPTION),
      takenOver: (takenOver.get(name) ?? []).slice(0, EXPLAIN_MAX_SITES_PER_OPTION),
    };
  });

  const services = semantic?.services ?? [];
  const omitted = {
    services: Math.max(0, services.length - EXPLAIN_MAX_SERVICES),
    options: Math.max(0, reported.length - EXPLAIN_MAX_OPTIONS),
    references: reported.reduce(
      (count, option) =>
        count + Math.max(0, (referencesByOption.get(option.name) ?? []).length - option.references.length),
      0,
    ),
    takenOver: reported.reduce(
      (count, option) =>
        count + Math.max(0, (takenOver.get(option.name) ?? []).length - option.takenOver.length),
      0,
    ),
  };
  const truncated = Object.values(omitted).some((count) => count > 0);

  return {
    landofilePath,
    form: read.form,
    ...(read.recipe === undefined ? {} : { recipe: read.recipe }),
    comparison,
    bounds: truncated ? { _tag: "truncated", omitted } : { _tag: "complete" },
    services: services.slice(0, EXPLAIN_MAX_SERVICES),
    options: reported.slice(0, EXPLAIN_MAX_OPTIONS),
  } satisfies AppConfigExplainResult;
});
