import {
  containsExpressionOpener,
  expressionScopeMembers,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { isLandofileReset, isMergeDirective, isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import {
  type ConfigTranslateDiagnostic,
  LandofileRecipeProvenance,
  type RecipeOptionValue,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import { isAppserverComposerTask, recipeComposerVersion } from "./composer-version.ts";
import type { ComposerFacts, LegacyOccurrence } from "./contract.ts";
import { fragmentDelta } from "./layer-delta.ts";
import { equal } from "./layer-delta-values.ts";
import type { V4Wire } from "./lowering-contract.ts";
import { spanOf } from "./service-diagnostics.ts";

export interface RecipeView {
  readonly provenance: LandofileRecipeProvenance;
  readonly fragment: V4Wire;
}

export const establishedRecipe = (fragment: V4Wire): RecipeView | undefined =>
  Schema.is(LandofileRecipeProvenance)(fragment.recipe)
    ? { provenance: fragment.recipe, fragment }
    : undefined;

type Path = ReadonlyArray<string | number>;

const entry = (value: unknown, key: string | number): unknown =>
  typeof key === "number" && Array.isArray(value)
    ? value[key]
    : isPlainRecord(value) && Object.hasOwn(value, key)
      ? value[key]
      : undefined;

const at = (root: unknown, path: Path): unknown => path.reduce(entry, root);

const review = (
  occurrence: LegacyOccurrence,
  message: string,
  remediation: string,
): ConfigTranslateDiagnostic => ({
  kind: "needs-review",
  sourceId: occurrence.sourceId,
  keyPath: occurrence.keyPath,
  ...spanOf(occurrence),
  message,
  remediation,
});

const recipeBody = (fragment: V4Wire): V4Wire => {
  const { recipe: _recipe, ...body } = mergeLandofiles([fragment]);
  return body;
};

const guardDelta = (input: {
  readonly before: V4Wire;
  readonly after: V4Wire;
  readonly current: V4Wire;
  readonly digestMismatch: boolean;
  readonly explicitComposer: boolean;
}) => {
  const skipped: string[] = [];
  const guard = (patch: unknown, path: Path): unknown => {
    const old = at(input.before, path);
    const next = at(input.after, path);
    const current = at(input.current, path);
    if (equal(current, next, path)) return undefined;
    if (
      input.explicitComposer &&
      !input.digestMismatch &&
      path.length === 3 &&
      path[0] === "services" &&
      path[1] === "appserver" &&
      path[2] === "composer" &&
      // A requested version can replace a pin without discarding global packages.
      (patch !== false || !isPlainRecord(current) || Object.keys(current).every((key) => key === "version"))
    ) {
      return patch;
    }
    const unchanged = equal(current, old, path);
    if (isPlainRecord(patch) && !isMergeDirective(patch) && isPlainRecord(old) && isPlainRecord(current)) {
      const children = Object.entries(patch).flatMap(([key, child]) => {
        const value = guard(child, [...path, key]);
        return value === undefined ? [] : [[key, value]];
      });
      return children.length === 0 ? undefined : Object.fromEntries(children);
    }
    // Replacing an edited collection can drop elements even when the patch contains no !reset.
    if (
      !unchanged &&
      (input.digestMismatch ||
        current === undefined ||
        old === undefined ||
        isLandofileReset(patch) ||
        Array.isArray(current) ||
        isPlainRecord(current) ||
        isPlainRecord(old))
    ) {
      skipped.push(path.join("."));
      return undefined;
    }
    return patch;
  };
  const fragment = guard(fragmentDelta(input.before, input.after), []);
  return { fragment: isPlainRecord(fragment) ? fragment : {}, skipped };
};

const shadowedReaders = (generated: V4Wire, effective: V4Wire, changed: ReadonlySet<string>) => {
  const shadowed = new Map<string, string[]>();
  const visit = (value: unknown, path: Path): void => {
    if (typeof value === "string" && containsExpressionOpener(value) && value !== at(effective, path)) {
      const parsed = parseLandofileValueEither(value, { filePath: "generated recipe" });
      if (parsed._tag === "Failure") return;
      for (const option of expressionScopeMembers(parsed.success, "recipe").members) {
        if (changed.has(option)) shadowed.set(option, [...(shadowed.get(option) ?? []), path.join(".")]);
      }
    } else if (Array.isArray(value)) {
      for (const [index, child] of value.entries()) visit(child, [...path, index]);
    } else if (isPlainRecord(value)) {
      for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
    }
  };
  visit(generated, []);
  return shadowed;
};

const effectivePhp = (fragment: V4Wire, options: Readonly<Record<string, RecipeOptionValue>>) => {
  const type = at(fragment, ["services", "appserver", "type"]);
  if (type === "php:{{ recipe.php }}") return options.php;
  return typeof type === "string" ? /^php:(\d+\.\d+)$/.exec(type)?.[1] : undefined;
};

export const reconcileEstablishedRecipe = (input: {
  readonly established: RecipeView;
  readonly before: RecipeView;
  readonly after: RecipeView;
  readonly occurrence: LegacyOccurrence;
  readonly optionOccurrences: ReadonlyMap<string, LegacyOccurrence>;
  readonly explicitComposer: boolean;
  readonly composerOff: boolean;
  readonly composerFacts: ComposerFacts | undefined;
}): { readonly fragment: V4Wire; readonly diagnostics: readonly ConfigTranslateDiagnostic[] } => {
  const { established, occurrence, optionOccurrences, composerFacts } = input;
  const before = input.before.provenance;
  const after = input.after.provenance;
  const switched = before.id !== after.id;
  const digestMismatch = established.provenance.producer.contentDigest !== before.producer.contentDigest;
  const nextOptions = Object.entries(after.options).filter(
    ([key, value]) =>
      !equal(before.options[key], value) ||
      (optionOccurrences.has(key) && !equal(established.provenance.options[key], value)),
  );
  const options = switched
    ? {
        ...Object.fromEntries(
          Object.entries(established.provenance.options).filter(
            ([key]) => !Object.hasOwn(before.options, key),
          ),
        ),
        ...after.options,
      }
    : { ...established.provenance.options, ...Object.fromEntries(nextOptions) };
  const provenance = switched
    ? {
        ...after,
        options,
        ...(established.provenance.services === undefined
          ? {}
          : { services: established.provenance.services }),
      }
    : { ...established.provenance, options };
  const body = recipeBody(input.after.fragment);
  const { fragment: patch, skipped } = guardDelta({
    before: recipeBody(input.before.fragment),
    after: body,
    current: recipeBody(established.fragment),
    digestMismatch,
    explicitComposer: input.explicitComposer,
  });
  const fragment: V4Wire = { ...mergeLandofiles([established.fragment, patch]), recipe: provenance };
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  if (switched)
    diagnostics.push(
      review(
        occurrence,
        `This layer switches recipes from ${before.id} to ${after.id}. Conversion applied the generated recipe differences over the established files.`,
        "Review the surviving services and tooling against the new recipe.",
      ),
    );
  if (digestMismatch)
    diagnostics.push(
      review(
        occurrence,
        "The established recipe was generated by a different recipe definition. Conversion compared both option sets using the bundled definition and kept values it could not identify as generated.",
        "Review the changed options against the established Landofiles.",
      ),
    );
  const tooling = fragment.tooling;
  const retained =
    input.composerOff && optionOccurrences.has("composer") && isPlainRecord(tooling)
      ? Object.keys(tooling)
          .filter((key) => isAppserverComposerTask(tooling[key]))
          .map((key) => `tooling.${key}`)
      : [];
  const kept = [...new Set([...skipped, ...retained])];
  if (kept.length > 0)
    diagnostics.push(
      review(
        optionOccurrences.get("composer") ?? optionOccurrences.values().next().value ?? occurrence,
        `Conversion left these edited or deleted values alone: ${kept.join(", ")}.`,
        "Review those values before running the app with the new recipe options.",
      ),
    );
  for (const [option, paths] of shadowedReaders(body, fragment, new Set(nextOptions.map(([key]) => key)))) {
    const authored = optionOccurrences.get(option);
    if (authored === undefined) continue;
    diagnostics.push(
      review(
        authored,
        `${authored.keyPath.join(".")} sets recipe.options.${option}, but ${paths.join(", ")} in the established Landofiles do not follow that option.`,
        "Remove the authored override to let the generated value follow the option. Restore the generated expression if it was deleted.",
      ),
    );
  }
  const composer = recipeComposerVersion(fragment);
  const pin = composer === "{{ recipe.composer }}" ? options.composer : composer;
  const php = effectivePhp(fragment, options);
  if (
    typeof pin === "string" &&
    /^\d+\.\d+\.\d+$/.test(pin) &&
    typeof php === "string" &&
    php !== effectivePhp(established.fragment, established.provenance.options) &&
    composerFacts !== undefined &&
    !composerFacts.exactVersionsFor(php).includes(pin) &&
    composer === recipeComposerVersion(established.fragment) &&
    (composer !== "{{ recipe.composer }}" || pin === established.provenance.options.composer)
  ) {
    diagnostics.push(
      review(
        optionOccurrences.get("php") ?? occurrence,
        `Conversion kept Composer ${pin}, which is not available for PHP ${php}.`,
        "Change the Composer pin to a version supported by the selected PHP.",
      ),
    );
  }
  return { fragment, diagnostics };
};
