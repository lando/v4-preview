import { mergeLandofiles } from "@lando/sdk/landofile";
import type { LegacyOccurrence, MergedLegacyValue } from "./contract.ts";
import type { RecipeView } from "./established-recipe.ts";
import { occurrencesAt } from "./legacy-merge.ts";
import type { V4Wire } from "./lowering-contract.ts";
import { mapping, recipeLayerChoices, recipeReads, recipeValue } from "./recipe-layer-choices.ts";

type RecipePhpCandidate = {
  readonly type: string;
  readonly readsPhpOption: boolean;
  readonly occurrence: LegacyOccurrence;
};
export type RecipePhpCandidates = ReadonlyMap<string, RecipePhpCandidate>;

const serviceChoices = (layers: readonly V4Wire[], options: V4Wire) =>
  layers.flatMap((layer) =>
    [...recipeLayerChoices(layer, options)].filter(
      ({ selected, fragment }) => selected && fragment.services !== undefined,
    ),
  );

const resolvedServices = (choices: ReturnType<typeof serviceChoices>) =>
  mapping(mergeLandofiles(choices.map(({ fragment }) => ({ services: fragment.services }))).services);

export const recipePhpCandidates = (input: {
  readonly finalLegacy: MergedLegacyValue | undefined;
  readonly generated: RecipeView;
  readonly selected: RecipeView;
  readonly established: RecipeView | undefined;
  readonly establishedLayers: readonly V4Wire[];
  readonly optionOccurrences: ReadonlyMap<string, LegacyOccurrence>;
}): RecipePhpCandidates => {
  const { finalLegacy, generated, selected, established, establishedLayers, optionOccurrences } = input;
  const options = generated.provenance.options;
  const previousOptions = established?.provenance.options;
  const recipe =
    established?.provenance.id !== generated.provenance.id
      ? occurrencesAt(finalLegacy, ["recipe"]).at(-1)
      : undefined;
  const php =
    optionOccurrences.has("php") && (recipe !== undefined || options.php !== previousOptions?.php)
      ? occurrencesAt(finalLegacy, ["config", "php"]).at(-1)
      : undefined;
  const previousServices =
    previousOptions === undefined ? {} : resolvedServices(serviceChoices(establishedLayers, previousOptions));
  const generatedChoices = serviceChoices([generated.fragment], options);
  // An established variant can continue owning a build after the bundled
  // recipe removes the service or changes it to a derived service.
  const establishedChoices =
    established?.provenance.id === generated.provenance.id ? serviceChoices(establishedLayers, options) : [];
  const currentServices = resolvedServices(establishedChoices);
  const selectedServices = {
    ...resolvedServices(serviceChoices([selected.fragment], options)),
    ...currentServices,
  };
  const result = new Map<string, RecipePhpCandidate>();
  for (const [name, settings] of Object.entries(selectedServices)) {
    const { type } = mapping(settings);
    if (typeof type !== "string" || mapping(settings).from !== undefined) continue;
    const effective = recipeValue(type, options);
    if (typeof effective !== "string" || !effective.startsWith("php:")) continue;
    const readsPhpOption = recipeReads(type)?.members.has("php") === true;
    let occurrence = recipe;
    if (readsPhpOption && php !== undefined) {
      const prior = recipeValue(type, { ...options, php: previousOptions?.php });
      if (recipe !== undefined || (typeof prior === "string" && prior !== effective)) occurrence = php;
    }
    if (occurrence === undefined && previousOptions !== undefined && !Object.hasOwn(previousServices, name)) {
      const choices = Object.hasOwn(currentServices, name) ? establishedChoices : generatedChoices;
      const defining = choices.findLast(
        ({ fragment }) => mapping(mapping(fragment.services)[name]).type !== undefined,
      );
      const when = defining?.when;
      if (recipeValue(when, previousOptions) === false) {
        const reads = recipeReads(when);
        if (reads?.analyzable === true) {
          const changed = [...reads.members].filter((option) => options[option] !== previousOptions[option]);
          const [option] = changed;
          if (changed.length === 1 && option !== undefined) occurrence = optionOccurrences.get(option);
        }
      }
    }
    if (occurrence !== undefined) result.set(name, { type: effective, readsPhpOption, occurrence });
  }
  return result;
};
