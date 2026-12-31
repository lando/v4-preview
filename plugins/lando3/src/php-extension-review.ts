import { containsExpressionOpener } from "@lando/sdk/expressions";
import {
  isLandofileOverride,
  isLandofileReset,
  isMergeDirective,
  isPlainRecord,
  mergeLandofiles,
} from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import type { Lando3ServiceFacts, LegacyOccurrence, MergedLegacyValue } from "./contract.ts";
import { occurrencesAt } from "./legacy-merge.ts";
import type { V4Wire } from "./lowering-contract.ts";
import { LEGACY_PHP_EXTENSIONS, assessStockPhp } from "./php-extension-selection.ts";
import {
  mapping,
  recipeLayerChoices,
  recipeOptionsForLayers,
  recipeReads,
  recipeValue,
} from "./recipe-layer-choices.ts";
import type { RecipePhpCandidates } from "./recipe-php-candidates.ts";
import { spanOf } from "./service-diagnostics.ts";
import { formatPath } from "./source.ts";

const hasOpaqueRuntimeInclude = (raw: unknown, options: V4Wire): boolean => {
  if (raw === undefined || isLandofileReset(raw)) return false;
  const includes = isLandofileOverride(raw) ? raw.value : raw;
  return (
    !Array.isArray(includes) ||
    includes.some((entry: unknown) => {
      const { kind, when } = mapping(entry);
      return kind !== "tooling" && recipeValue(when, options) !== false;
    })
  );
};

const MAX_VARIANT_REPLAYS = 16;
const ownershipKeys = ["type", "from", "image", "build"] as const;
type StockPhpReview = NonNullable<ReturnType<typeof assessStockPhp>>;

const appendPath = (canonical: V4Wire | undefined, service: string): string | undefined => {
  if (canonical === undefined || !/^[a-z][a-z0-9_-]*$/u.test(service)) return undefined;
  if (canonical.includes !== undefined) return undefined;
  const services = mapping(canonical.services);
  if (isMergeDirective(services) || !Object.hasOwn(services, service)) return undefined;
  const entry = mapping(services[service]);
  if (isMergeDirective(entry) || !Object.hasOwn(entry, "type") || entry.from !== undefined) return undefined;
  const { extensions } = entry;
  if (
    extensions !== undefined &&
    (!Array.isArray(extensions) ||
      !extensions.every((name: unknown) => typeof name === "string" && !containsExpressionOpener(name)))
  )
    return undefined;
  // Extension lists add up across variants, except where one replaces the list or something around it.
  const variants = canonical.variants === undefined ? [] : canonical.variants;
  if (
    !Array.isArray(variants) ||
    variants.some((variant: unknown) => {
      const services = mapping(mapping(variant).config).services;
      const entry = mapping(services)[service];
      return [services, entry, mapping(entry).extensions].some(isMergeDirective);
    })
  )
    return undefined;
  return `services.${service}.extensions[+]`;
};

export type PhpExtensionReviewInput = {
  readonly phpExtensions: Lando3ServiceFacts["phpExtensions"];
  readonly merged: MergedLegacyValue | undefined;
  readonly layers: readonly V4Wire[];
  readonly authored: ReadonlyMap<string, V4Wire>;
  readonly recipeCandidates: RecipePhpCandidates;
  readonly legacyServices: V4Wire;
  readonly writableCanonical: V4Wire | undefined;
};

const sourceOfReview = (
  { authored, legacyServices, merged, recipeCandidates }: PhpExtensionReviewInput,
  {
    name,
    type,
    effectiveType,
  }: { readonly name: string; readonly type: string; readonly effectiveType: unknown },
): LegacyOccurrence | undefined => {
  const legacy = legacyServices[name];
  const converted = authored.get(name);
  // A blocked authored overlay can leave the recipe service behind. A disabled
  // override intentionally reveals it.
  if (legacy !== undefined && legacy !== null && legacy !== false && converted === undefined) return;
  if (mapping(legacy).type !== undefined) {
    if (converted?.type === type) return occurrencesAt(merged, ["services", name, "type"]).at(-1);
    return;
  }
  const recipe = recipeCandidates.get(name);
  if (recipe?.type !== type) return;
  if (recipe.readsPhpOption && !recipeReads(effectiveType)?.members.has("php")) return;
  return recipe.occurrence;
};

/** Sources to point at even when an unsafe service cannot produce an extension review. */
export const phpExtensionCandidates = ({
  authored,
  legacyServices,
  merged,
  recipeCandidates,
}: PhpExtensionReviewInput): ReadonlyMap<string, LegacyOccurrence> => {
  const result = new Map([...recipeCandidates].map(([name, candidate]) => [name, candidate.occurrence]));
  for (const [name, { type }] of authored) {
    if (typeof type !== "string" || !type.startsWith("php:")) continue;
    const source = occurrencesAt(merged, ["services", name, "type"]).at(-1);
    if (source !== undefined) result.set(name, source);
  }
  for (const [name, entry] of Object.entries(legacyServices)) {
    const { type } = mapping(entry);
    if (typeof type !== "string" || !/^php(?::|$)/u.test(type)) continue;
    const source = occurrencesAt(merged, ["services", name, "type"]).at(-1);
    if (source !== undefined) result.set(name, source);
  }
  return result;
};

type Compatibility = NonNullable<ConfigTranslateDiagnostic["compatibility"]>;

const remediationFor = ({
  service,
  missing,
  uncertain,
  unavailable,
  appendSelector,
}: Compatibility): string => {
  const steps: string[] = [];
  const path = ["services", service];
  if (missing.length > 0) {
    if (appendSelector === undefined && uncertain.length === 0)
      steps.push("Check the effective configuration with lando app:config before editing.");
    steps.push(
      `Under ${formatPath(path)}, keep existing entries and add only what you need from extensions: [${missing.join(", ")}].`,
    );
  }
  if (uncertain.length > 0)
    steps.push(
      `Check ${uncertain.join(", ")} with lando app:config in your environment. Add only missing names you need to ${formatPath([...path, "extensions"])}.`,
    );
  if (unavailable.length > 0)
    steps.push(
      `Not available through extensions: ${unavailable.join(", ")}. Use build.artifact if compatible.`,
    );
  return steps.join(" ");
};

export const phpExtensionReviews = (input: PhpExtensionReviewInput): readonly ConfigTranslateDiagnostic[] => {
  const { phpExtensions, layers, authored, recipeCandidates } = input;
  if (phpExtensions === undefined) return [];
  const candidates = new Set(recipeCandidates.keys());
  for (const [name, { type }] of authored)
    if (typeof type === "string" && type.startsWith("php:")) candidates.add(name);
  if (candidates.size === 0) return [];
  const options = recipeOptionsForLayers(layers);
  const choices = layers.flatMap((layer) => [...recipeLayerChoices(layer, options)]);
  const selected = choices.filter(({ selected }) => selected).map(({ fragment }) => fragment);
  // Includes apply before the including body. Only a whole-map or whole-service
  // directive at or after the last opaque include can erase every inherited setting.
  const lastOpaque = selected.findLastIndex(({ includes }) => hasOpaqueRuntimeInclude(includes, options));
  const afterOpaque = lastOpaque < 0 ? [] : selected.slice(lastOpaque);
  const services = mapping(mergeLandofiles(selected).services);
  const stock = new Map<string, { readonly review: StockPhpReview; readonly uncertain: Set<string> }>();
  for (const [name, raw] of Object.entries(services)) {
    if (!candidates.has(name)) continue;
    if (
      lastOpaque >= 0 &&
      !afterOpaque.some(
        ({ services }) => isMergeDirective(services) || isMergeDirective(mapping(services)[name]),
      )
    )
      continue;
    const review = assessStockPhp(raw, options, phpExtensions);
    if (review !== undefined) stock.set(name, { review, uncertain: new Set(review.uncertain) });
  }
  if (stock.size === 0) return [];
  // Replay each undecided service overlay in its original position: a higher
  // unconditional layer may supersede it, but an omitted (redundant) delta won't.
  let replays = 0;
  for (const [alternative, { selected, fragment }] of choices.entries()) {
    if (selected) continue;
    const branchServices = mapping(fragment.services);
    const wholeMap =
      fragment.services !== undefined &&
      (!isPlainRecord(fragment.services) || isMergeDirective(fragment.services));
    const touched = [...(wholeMap ? stock.keys() : Object.keys(branchServices))].flatMap((name) => {
      const entry = stock.get(name);
      if (entry === undefined) return [];
      const raw = branchServices[name];
      const service = mapping(raw);
      const ownership =
        wholeMap || isMergeDirective(raw) || ownershipKeys.some((key) => Object.hasOwn(service, key));
      return ownership || Object.hasOwn(service, "extensions") ? [{ name, entry, ownership }] : [];
    });
    if (touched.length === 0) continue;
    if (replays >= MAX_VARIANT_REPLAYS) {
      for (const { name, entry, ownership } of touched) {
        if (ownership) {
          stock.delete(name);
          continue;
        }
        const { review, uncertain } = entry;
        for (const extension of [...review.configured, ...review.missing]) uncertain.add(extension);
      }
      continue;
    }
    replays += 1;
    const possible = mapping(
      mergeLandofiles(
        choices.flatMap((choice, index) =>
          choice.selected || index === alternative ? [choice.fragment] : [],
        ),
      ).services,
    );
    for (const { name, entry } of touched) {
      const { review, uncertain } = entry;
      const branch = assessStockPhp(possible[name], options, phpExtensions);
      if (branch?.version !== review.version) {
        stock.delete(name);
        continue;
      }
      for (const extension of branch.uncertain) uncertain.add(extension);
      for (const extension of LEGACY_PHP_EXTENSIONS)
        if (
          review.missing.includes(extension) !== branch.missing.includes(extension) ||
          review.configured.includes(extension) !== branch.configured.includes(extension)
        )
          uncertain.add(extension);
    }
  }
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  for (const [name, { review, uncertain }] of stock) {
    const { version, unavailable } = review;
    const occurrence = sourceOfReview(input, {
      name,
      type: `php:${version}`,
      effectiveType: mapping(services[name]).type,
    });
    if (occurrence === undefined) continue;
    const missing = review.missing.filter((extension) => !uncertain.has(extension));
    const maybeSelected = LEGACY_PHP_EXTENSIONS.filter((extension) => uncertain.has(extension));
    if (missing.length === 0 && uncertain.size === 0 && unavailable.length === 0) continue;
    const appendSelector =
      missing.length > 0 && uncertain.size === 0 ? appendPath(input.writableCanonical, name) : undefined;
    const compatibility: Compatibility = {
      _tag: "PhpExtensions",
      service: name,
      phpVersion: version,
      configured: review.configured.filter((extension) => !uncertain.has(extension)),
      missing,
      uncertain: maybeSelected,
      unavailable,
      ...(appendSelector === undefined ? {} : { appendSelector }),
    };
    diagnostics.push({
      kind: "needs-review",
      sourceId: occurrence.sourceId,
      keyPath: occurrence.keyPath,
      ...spanOf(occurrence),
      message: `${name} (PHP ${version}): review PHP extensions after conversion.`,
      remediation: remediationFor(compatibility),
      compatibility,
    });
  }
  return diagnostics;
};
