import {
  containsExpressionOpener,
  expressionScopeMembers,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { isMergeDirective, isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import {
  type ConfigTranslateDiagnostic,
  LandofileRecipeProvenance,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import {
  isAppserverComposerTask,
  recipeComposerVersion,
  recipePhpVersion,
  withoutComposerTooling,
} from "./composer-version.ts";
import type { ComposerFacts, LegacyOccurrence } from "./contract.ts";
import { fragmentDelta } from "./layer-delta.ts";
import { equal } from "./layer-delta-values.ts";
import { incompatibleComposerPin } from "./lower-php.ts";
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
  readonly explicitComposer: boolean;
}) => {
  const skipped: string[] = [];
  const guard = (patch: unknown, path: Path): unknown => {
    const old = at(input.before, path);
    const next = at(input.after, path);
    const current = at(input.current, path);
    if (equal(current, next, path)) return undefined;
    if (equal(current, old, path)) return patch;
    if (
      input.explicitComposer &&
      path.length === 3 &&
      path[0] === "services" &&
      path[1] === "appserver" &&
      path[2] === "composer"
    ) {
      return patch;
    }
    if (isPlainRecord(patch) && !isMergeDirective(patch) && isPlainRecord(old) && isPlainRecord(current)) {
      const children = Object.entries(patch).flatMap(([key, child]) => {
        const value = guard(child, [...path, key]);
        return value === undefined ? [] : [[key, value]];
      });
      return children.length === 0 ? undefined : Object.fromEntries(children);
    }
    skipped.push(formatValidationIssuePath(path));
    return undefined;
  };
  const fragment = guard(fragmentDelta(input.before, input.after), []);
  return { fragment: isPlainRecord(fragment) ? fragment : {}, skipped };
};

const recipeReaders = (fragments: readonly V4Wire[], options: ReadonlySet<string>, shadowedBy?: V4Wire) => {
  const readers = new Map<string, Map<string, string>>();
  const visit = (value: unknown, path: Path): void => {
    if (shadowedBy !== undefined && path[0] === "variants") return;
    if (typeof value === "string" && containsExpressionOpener(value) && value !== at(shadowedBy, path)) {
      const parsed = parseLandofileValueEither(value, { filePath: "recipe conversion" });
      if (parsed._tag === "Failure") return;
      for (const option of expressionScopeMembers(parsed.success, "recipe").members) {
        if (options.has(option))
          readers.set(
            option,
            new Map([...(readers.get(option) ?? []), [formatValidationIssuePath(path), value]]),
          );
      }
    } else if (Array.isArray(value)) {
      for (const [index, child] of value.entries()) visit(child, [...path, index]);
    } else if (isPlainRecord(value)) {
      for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
    }
  };
  for (const fragment of fragments) visit(fragment, []);
  return readers;
};

export const reconcileEstablishedRecipe = (input: {
  readonly established: RecipeView;
  /** Each file selects its own variants, but folding the files keeps only the highest list. */
  readonly establishedVariants: readonly unknown[];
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
  const establishedComposer = recipeComposerVersion(established.fragment);
  const composerOverride =
    input.explicitComposer || optionOccurrences.get("composer")?.keyPath[0] === "services";
  const keepComposerOff = establishedComposer === false && !composerOverride;
  const wasComposerOff = establishedComposer === false || before.options.composer === false;
  const body = recipeBody(
    keepComposerOff ? withoutComposerTooling(input.after.fragment) : input.after.fragment,
  );
  const current = recipeBody(established.fragment);
  const { fragment: patch, skipped } = guardDelta({
    before: recipeBody(
      wasComposerOff ? withoutComposerTooling(input.before.fragment) : input.before.fragment,
    ),
    after: body,
    current,
    explicitComposer: input.explicitComposer,
  });
  const effective = mergeLandofiles([current, patch]);
  const oldOptions = Object.entries(established.provenance.options).filter(
    ([key]) => !Object.hasOwn(after.options, key),
  );
  const retainedReaders = switched
    ? recipeReaders(
        [
          { ...effective, variants: undefined },
          ...input.establishedVariants.map((variants) => ({ variants })),
        ],
        new Set(oldOptions.map(([key]) => key)),
      )
    : new Map<string, Map<string, string>>();
  const options = switched
    ? {
        ...Object.fromEntries(oldOptions.filter(([key]) => retainedReaders.has(key))),
        ...after.options,
      }
    : { ...established.provenance.options, ...Object.fromEntries(nextOptions) };
  const provenance = {
    ...(switched ? after : established.provenance),
    options,
    ...(established.provenance.services === undefined ? {} : { services: established.provenance.services }),
  };
  const fragment: V4Wire = { ...effective, recipe: provenance };
  const retained =
    input.composerOff && optionOccurrences.has("composer") && isPlainRecord(fragment.tooling)
      ? Object.entries(fragment.tooling)
          .filter(([, task]) => isAppserverComposerTask(task))
          .map(([key]) => `tooling.${key}`)
      : [];
  const kept = [...new Set([...skipped, ...retained])];
  const keptAt = optionOccurrences.get("composer") ?? optionOccurrences.values().next().value ?? occurrence;
  const keptMessage = `Conversion kept your changes to ${kept.join(", ")}, so the new recipe options don't apply there.`;
  const digestMessage =
    "A different version of this recipe generated the converted files. Conversion kept every value it couldn't match to the current version.";
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  if (switched) {
    // Reviews at the same legacy key are deduplicated, so keep the switch details together.
    const details = [
      `This layer switches the recipe from ${before.id} to ${after.id}. Conversion changed what the two recipes generate differently and kept the rest of the converted files.`,
      ...(digestMismatch ? [digestMessage] : []),
      ...(keptAt === occurrence && kept.length > 0 ? [keptMessage] : []),
      ...[...retainedReaders].map(
        ([option, readers]) =>
          `Conversion kept recipe.options.${option} because ${[...readers.keys()].join(", ")} still read it.`,
      ),
    ];
    diagnostics.push(
      review(
        occurrence,
        details.join(" "),
        retainedReaders.size > 0
          ? "Update those readers before removing the retained options. Check that the services and tooling you keep fit the new recipe."
          : "Check that the services and tooling you keep fit the new recipe.",
      ),
    );
  } else if (digestMismatch)
    diagnostics.push(
      review(
        occurrence,
        keptAt === occurrence && kept.length > 0 ? `${digestMessage} ${keptMessage}` : digestMessage,
        "Check that the changed options have the effect you want.",
      ),
    );
  if (kept.length > 0 && (keptAt !== occurrence || (!switched && !digestMismatch)))
    diagnostics.push(review(keptAt, keptMessage, "Check those values before you start the app."));
  for (const [option, readers] of recipeReaders([body], new Set(nextOptions.map(([key]) => key)), fragment)) {
    const authored = optionOccurrences.get(option);
    if (authored === undefined) continue;
    diagnostics.push(
      review(
        authored,
        `${authored.keyPath.join(".")} sets recipe.options.${option}, but the converted files don't use that option for ${[...readers.keys()].join(", ")}.`,
        `To follow the option, set ${[...readers].map(([path, value]) => `${path} to '${value}'`).join(", and ")}.`,
      ),
    );
  }
  const composer = recipeComposerVersion(fragment);
  const pin = composer === "{{ recipe.composer }}" ? options.composer : composer;
  const php = recipePhpVersion(fragment, options);
  const fallback =
    php !== recipePhpVersion(established.fragment, established.provenance.options) &&
    composer === establishedComposer &&
    (composer !== "{{ recipe.composer }}" || pin === established.provenance.options.composer)
      ? incompatibleComposerPin(pin, php, composerFacts)
      : undefined;
  if (fallback === undefined) return { fragment, diagnostics };
  const { value, diagnostic } = fallback;
  diagnostics.push(
    review(optionOccurrences.get("php") ?? occurrence, diagnostic.message, diagnostic.remediation),
  );
  const override =
    composer === "{{ recipe.composer }}"
      ? { recipe: { options: { composer: value } } }
      : { services: { appserver: { composer: { version: value } } } };
  return { fragment: mergeLandofiles([fragment, override]), diagnostics };
};
