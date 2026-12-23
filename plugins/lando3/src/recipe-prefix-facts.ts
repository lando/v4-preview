import {
  evaluateTemplateEither,
  expressionTouchesOnlyScopes,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { isPlainRecord, landofileLayerRank, mergeLandofiles } from "@lando/sdk/landofile";
import { BuildBlock, type LandofileLayer } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { establishedRecipe } from "./established-recipe.ts";
import { fragmentDelta } from "./layer-delta.ts";
import type { V4Wire } from "./lowering-contract.ts";
import type { EstablishedLayer, LoweredRecipes } from "./recipe-lowering.ts";

export interface RecipePrefixFacts {
  readonly services: ReadonlyMap<string, V4Wire>;
  readonly tools: ReadonlySet<string>;
  readonly nginxFrontends: ReadonlyMap<string, readonly string[]>;
  readonly establishedServices: ReadonlySet<string>;
  readonly hasRecipe: boolean;
  readonly primary: string | undefined;
}

const mapping = (value: unknown): V4Wire => (isPlainRecord(value) ? value : {});

const decodeBuild = Schema.decodeUnknownResult(BuildBlock);
const definesService = (service: V4Wire): boolean => {
  if (service.type !== undefined || service.image !== undefined || service.from !== undefined) return true;
  if (service.build === undefined) return false;
  const build = decodeBuild(service.build);
  return Result.isSuccess(build) && build.success.context !== undefined;
};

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
  const layers = [
    ...below.map((fragment) => ({ fragment, established: true })),
    ...(recipe === undefined
      ? []
      : [
          {
            fragment:
              below.length === 0 ? recipe.fragment : fragmentDelta(mergeLandofiles(below), recipe.fragment),
            established: false,
          },
        ]),
    ...above.map((fragment) => ({ fragment, established: true })),
  ];
  const options = mapping(mapping(mergeLandofiles(layers.map(({ fragment }) => fragment)).recipe).options);
  const selected: V4Wire[] = [];
  const possible: V4Wire[] = [];
  const establishedSelected: V4Wire[] = [];
  const establishedPossible: V4Wire[] = [];
  for (const {
    fragment: { variants, ...base },
    established,
  } of layers) {
    selected.push(base);
    if (established) establishedSelected.push(base);
    if (!Array.isArray(variants)) continue;
    for (const entry of variants) {
      if (!isPlainRecord(entry) || !isPlainRecord(entry.config)) continue;
      const when = entry.when === undefined ? true : recipeValue(entry.when, options);
      if (when === true) {
        selected.push(entry.config);
        if (established) establishedSelected.push(entry.config);
      } else if (when !== false) {
        const candidate = mergeLandofiles([entry.config]);
        possible.push(candidate);
        if (established) establishedPossible.push(candidate);
      }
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
  // The recipe delta can supply facts but cannot turn a new service into an inherited one.
  const establishedServices = new Set<string>();
  for (const view of [...establishedPossible, mergeLandofiles(establishedSelected)])
    for (const [name, service] of Object.entries(mapping(view.services)))
      if (isPlainRecord(service) && definesService(service)) establishedServices.add(name);
  const nginxFrontends = new Map<string, readonly string[]>();
  for (const name of Object.keys(mapping(effective.services))) {
    const service = services.get(name);
    if (
      !establishedServices.has(name) ||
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
    establishedServices,
    hasRecipe: establishedRecipe(effective) !== undefined,
    primary: typeof effective.primary === "string" ? effective.primary : undefined,
  };
};
