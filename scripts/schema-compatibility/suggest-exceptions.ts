import { type AcceptCompatibilityOptions, findCompatibilityException } from "./accept-exceptions.ts";
import {
  COMPATIBILITY_REVIEWS_DIR,
  REVIEW_SLUG_PATTERN,
  flattenCompatibilityReviews,
  formatCompatibilityReview,
  locationKey,
  normalizeCompatibilityReview,
} from "./exceptions.ts";
import type {
  CompatibilityFinding,
  CompatibilityLocation,
  CompatibilityReview,
  CompatibilityReviewChange,
  CompatibilityReviewFile,
  PersistedStateRef,
  PersistedStoreId,
} from "./model.ts";

type LocatedFinding = CompatibilityFinding & { readonly surface: string };

/** New reviews require a justification before loading; updates replace the entire existing file. */
export interface CompatibilityReviewSuggestion {
  readonly kind: "new" | "update";
  readonly slug: string;
  readonly review: CompatibilityReview;
  readonly fingerprints: ReadonlyArray<string>;
}

const storesFor = (
  locations: ReadonlyArray<CompatibilityLocation>,
  options: AcceptCompatibilityOptions,
): ReadonlyArray<PersistedStoreId> =>
  [
    ...new Set(
      locations.flatMap((location) => [...(options.persistedStoresBySurface?.get(location.surface) ?? [])]),
    ),
  ].sort();

const persistedStateFor = (
  locations: ReadonlyArray<CompatibilityLocation>,
  options: AcceptCompatibilityOptions,
): ReadonlyArray<PersistedStateRef> | undefined => {
  const refs = storesFor(locations, options).flatMap((store) => {
    const version = options.storeVersions?.[store];
    return version === undefined ? [] : [{ store, version }];
  });
  return refs.length === 0 ? undefined : refs;
};

const allLocations = (changes: ReadonlyArray<CompatibilityReviewChange>) =>
  changes.flatMap((change) => change.locations);

/** A change that lost locations keeps its reviewed versions only for stores its remaining surfaces persist. */
const narrowedChange = (
  change: CompatibilityReviewChange,
  locations: ReadonlyArray<CompatibilityLocation>,
  options: AcceptCompatibilityOptions,
): CompatibilityReviewChange => {
  const { persistedState, ...rest } = change;
  if (persistedState === undefined) return { ...rest, locations };
  const stores = new Set(storesFor(locations, options));
  const refs = ("store" in persistedState ? [persistedState] : persistedState).filter((ref) =>
    stores.has(ref.store),
  );
  return refs.length === 0
    ? { ...rest, locations }
    : { ...rest, locations, persistedState: "store" in persistedState ? persistedState : refs };
};

/** A suggested change records the current version of every store its own locations persist. */
const suggestedChange = (
  fingerprint: string,
  changeKind: string,
  locations: ReadonlyArray<CompatibilityLocation>,
  reviewed: CompatibilityReviewChange | undefined,
  options: AcceptCompatibilityOptions,
): CompatibilityReviewChange => {
  const persistedState = persistedStateFor(locations, options) ?? reviewed?.persistedState;
  return { fingerprint, changeKind, locations, ...(persistedState === undefined ? {} : { persistedState }) };
};

const slugWords = (surface: string): string =>
  (surface.split(":").slice(1).join("-") || surface)
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const suggestSlug = (changes: ReadonlyArray<CompatibilityReviewChange>, taken: Set<string>): string => {
  const [first] = allLocations(changes).toSorted((left, right) =>
    locationKey(left) < locationKey(right) ? -1 : 1,
  );
  const [change] = changes;
  const words = `${first === undefined ? "" : slugWords(first.surface)}-${change?.changeKind ?? "change"}`;
  const base = words.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "reviewed-change";
  let slug = base;
  for (let suffix = 2; taken.has(slug) || !REVIEW_SLUG_PATTERN.test(slug); suffix++)
    slug = `${base}-${suffix}`;
  taken.add(slug);
  return slug;
};

/**
 * Review files to write for findings no reviewed change covers. A change goes
 * to the review that already lists its fingerprint, else to a review that
 * already covers one of its locations (a reviewed change replaced by a new
 * fingerprint, typically after a merge), where it takes over those locations
 * from changes that no longer occur there. Everything else lands in one new
 * review. Each change carries the persisted-state proof for its own locations.
 */
export const suggestCompatibilityReviews = (
  findings: ReadonlyArray<LocatedFinding>,
  reviews: ReadonlyArray<CompatibilityReviewFile>,
  options: AcceptCompatibilityOptions = {},
): ReadonlyArray<CompatibilityReviewSuggestion> => {
  const exceptions = flattenCompatibilityReviews(reviews);
  const pending = new Map<string, { changeKind: string; locations: CompatibilityLocation[] }>();
  const occurring = new Map<string, Set<string>>();
  for (const entry of findings) {
    const key = locationKey(entry);
    occurring.set(key, (occurring.get(key) ?? new Set()).add(entry.fingerprint));
    if (entry.accepted || entry.verdict === "compatible" || entry.persistedWidening === "version-only")
      continue;
    if (findCompatibilityException(exceptions, entry.surface, entry) !== undefined) continue;
    const group = pending.get(entry.fingerprint) ?? { changeKind: entry.changeKind, locations: [] };
    group.locations.push({ surface: entry.surface, path: entry.path });
    pending.set(entry.fingerprint, group);
  }

  const updates = new Map<string, { changes: CompatibilityReviewChange[]; fingerprints: string[] }>();
  const unplaced: CompatibilityReviewChange[] = [];
  for (const [fingerprint, group] of pending) {
    const keys = new Set(group.locations.map(locationKey));
    const target =
      reviews.find(({ review }) => review.changes.some((change) => change.fingerprint === fingerprint)) ??
      reviews.find(({ review }) =>
        allLocations(review.changes).some((location) => keys.has(locationKey(location))),
      );
    if (target === undefined) {
      unplaced.push(suggestedChange(fingerprint, group.changeKind, group.locations, undefined, options));
      continue;
    }
    const update = updates.get(target.slug) ?? { changes: [...target.review.changes], fingerprints: [] };
    const merged = update.changes.find((change) => change.fingerprint === fingerprint);
    const replaced = update.changes.flatMap((change) => {
      const locations = change.locations.filter(
        (location) =>
          !keys.has(locationKey(location)) || occurring.get(locationKey(location))?.has(change.fingerprint),
      );
      if (change === merged || locations.length === 0) return [];
      return [
        locations.length === change.locations.length ? change : narrowedChange(change, locations, options),
      ];
    });
    const locations = [...(merged?.locations ?? []), ...group.locations];
    update.changes = [
      ...replaced,
      suggestedChange(fingerprint, group.changeKind, locations, merged, options),
    ];
    update.fingerprints.push(fingerprint);
    updates.set(target.slug, update);
  }

  const suggestions: CompatibilityReviewSuggestion[] = reviews.flatMap(({ slug, review }) => {
    const update = updates.get(slug);
    return update === undefined
      ? []
      : [
          {
            kind: "update" as const,
            slug,
            review: normalizeCompatibilityReview({ ...review, changes: update.changes }),
            fingerprints: update.fingerprints.toSorted(),
          },
        ];
  });

  if (unplaced.length > 0) {
    const review = normalizeCompatibilityReview({ justification: "", changes: unplaced });
    suggestions.push({
      kind: "new",
      slug: suggestSlug(review.changes, new Set(reviews.map(({ slug }) => slug))),
      review,
      fingerprints: review.changes.map((change) => change.fingerprint),
    });
  }
  return suggestions;
};

const describeSuggestion = (suggestion: CompatibilityReviewSuggestion): string => {
  const path = `${COMPATIBILITY_REVIEWS_DIR}/${suggestion.slug}.json`;
  const count = `${suggestion.fingerprints.length} change(s)`;
  switch (suggestion.kind) {
    case "new":
      return `NEW REVIEW ${path} (${count}): create this file, write "justification", and rename the slug if it reads better (lowercase kebab-case).`;
    case "update":
      return `UPDATE REVIEW ${path} (${count} at locations or fingerprints this review already covers): replace the whole file with this content and check its justification still holds.`;
  }
};

export const formatReviewSuggestions = (
  suggestions: ReadonlyArray<CompatibilityReviewSuggestion>,
): string => {
  const total = suggestions.reduce((sum, suggestion) => sum + suggestion.fingerprints.length, 0);
  const files = suggestions.map(
    (suggestion) => `${describeSuggestion(suggestion)}\n${formatCompatibilityReview(suggestion.review)}`,
  );
  return `[schema-compatibility] ${total} unreviewed change(s). After review, write each file below:\n${files.join("")}`;
};
