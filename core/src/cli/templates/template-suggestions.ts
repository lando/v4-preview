import { closestKeys } from "@lando/sdk/schema";
import { Effect } from "effect";
import { getRecipeCatalog } from "../../recipes/catalog";

const LIST = "`lando templates` to list templates.";

const didYouMean = (ids: readonly string[]) => {
  const choices = ids.length < 2 ? ids.join("") : `${ids.slice(0, -1).join(", ")} or ${ids.at(-1)}`;
  return `Did you mean ${choices}? Run ${LIST}`;
};

/** The remediation for a template name that matched nothing, naming only IDs that work. */
export const suggestTemplates = Effect.fnUntraced(function* (name: string, reviewedNames: readonly string[]) {
  const { listBundledTemplates } = yield* Effect.promise(() => import("@lando/scaffold/bundled-templates"));
  const candidates = [
    ...listBundledTemplates().map(({ id }) => ({ name: id, id })),
    ...reviewedNames.map((reviewed) => ({ name: reviewed, id: `index:${reviewed}` })),
  ];
  const idsNamed = (wanted: string) =>
    candidates.filter((candidate) => candidate.name === wanted).map(({ id }) => id);
  const typed = name.toLowerCase();
  const exact = idsNamed(typed);
  if (exact.length > 0) return didYouMean(exact);
  const recipe = getRecipeCatalog().find(({ id }) => id === typed);
  if (recipe !== undefined)
    return `${recipe.id} is a recipe. Run \`lando init --recipe=${recipe.id}\` to use it, or ${LIST}`;
  const names = [...new Set(candidates.map((candidate) => candidate.name))];
  const close = closestKeys(typed, names).flatMap(idsNamed);
  return close.length > 0 ? didYouMean(close) : `Run ${LIST}`;
});
