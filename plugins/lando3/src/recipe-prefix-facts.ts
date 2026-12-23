import {
  evaluateTemplateEither,
  expressionTouchesOnlyScopes,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { isPlainRecord, landofileLayerRank, mergeLandofiles } from "@lando/sdk/landofile";
import type { LandofileLayer } from "@lando/sdk/schema";
import { establishedRecipe } from "./established-recipe.ts";
import { fragmentDelta } from "./layer-delta.ts";
import type { V4Wire } from "./lowering-contract.ts";
import type { EstablishedLayer, LoweredRecipes } from "./recipe-lowering.ts";

export interface RecipePrefixFacts {
  readonly services: ReadonlyMap<string, V4Wire>;
  readonly tools: ReadonlySet<string>;
  readonly nginxFrontends: ReadonlyMap<string, readonly string[]>;
  readonly hasEstablishedLayers: boolean;
  readonly hasRecipe: boolean;
  readonly primary: string | undefined;
}

const mapping = (value: unknown): V4Wire => (isPlainRecord(value) ? value : {});

const recipeValue = (value: unknown, options: V4Wire): unknown => {
  if (typeof value !== "string") return value;
  const parsed = parseLandofileValueEither(value, { filePath: "established recipe" });
  if (parsed._tag === "Failure" || !expressionTouchesOnlyScopes(parsed.success, ["recipe"])) return undefined;
  const result = evaluateTemplateEither(parsed.success, { recipe: options });
  return result._tag === "Success" ? result.success : undefined;
};

export const recipePrefixFacts = (
  layer: LandofileLayer,
  established: readonly EstablishedLayer[],
  lowered: LoweredRecipes,
): RecipePrefixFacts => {
  const rank = landofileLayerRank(layer);
  const recipe = lowered.prefixes.findLast(({ targetLayer }) => landofileLayerRank(targetLayer) <= rank);
  const recipeRank = recipe === undefined ? -1 : landofileLayerRank(recipe.targetLayer);
  const below: V4Wire[] = [];
  const above: V4Wire[] = [];
  for (const known of established) {
    const knownRank = landofileLayerRank(known.layer);
    if (knownRank <= recipeRank) below.push(known.fragment);
    else if (knownRank <= rank) above.push(known.fragment);
  }
  // Replay the recipe delta above the established layers, after their individual variants.
  const layers =
    recipe === undefined
      ? above
      : below.length > 0
        ? [...below, fragmentDelta(mergeLandofiles(below), recipe.fragment), ...above]
        : [recipe.fragment, ...above];
  const options = mapping(mapping(mergeLandofiles(layers).recipe).options);
  const selected: V4Wire[] = [];
  const possible: V4Wire[] = [];
  for (const { variants, ...base } of layers) {
    selected.push(base);
    if (!Array.isArray(variants)) continue;
    for (const entry of variants) {
      if (!isPlainRecord(entry) || !isPlainRecord(entry.config)) continue;
      const when = entry.when === undefined ? true : recipeValue(entry.when, options);
      if (when === true) selected.push(entry.config);
      else if (when !== false) possible.push(mergeLandofiles([entry.config]));
    }
  }
  const effective = mergeLandofiles(selected);
  // Unknown conditions can supply names but cannot prove a known service or task was removed.
  const services = new Map<string, V4Wire>();
  const tools = new Set<string>();
  for (const view of [...possible, effective]) {
    for (const [name, service] of Object.entries(mapping(view.services))) {
      if (isPlainRecord(service)) {
        const type = recipeValue(service.type, options);
        const port = recipeValue(service.port, options);
        services.set(name, {
          ...service,
          ...(typeof type === "string" ? { type } : {}),
          ...(typeof port === "number" ? { port } : {}),
        });
      }
    }
    for (const name of Object.keys(mapping(view.tooling))) tools.add(name);
  }
  const nginxFrontends = new Map<string, readonly string[]>();
  for (const name of Object.keys(mapping(effective.services))) {
    const service = services.get(name);
    if (
      typeof service?.type !== "string" ||
      service.type.split(":")[0] !== "nginx" ||
      typeof service.backend !== "string"
    )
      continue;
    nginxFrontends.set(service.backend, [...(nginxFrontends.get(service.backend) ?? []), name]);
  }
  return {
    services,
    tools,
    nginxFrontends,
    hasEstablishedLayers: below.length > 0 || above.length > 0,
    hasRecipe: establishedRecipe(effective) !== undefined,
    primary: typeof effective.primary === "string" ? effective.primary : undefined,
  };
};
