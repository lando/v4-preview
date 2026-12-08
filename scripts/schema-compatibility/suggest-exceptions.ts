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

/**
 * A review file to write. `new` is a file that does not exist yet, with an empty
 * justification the loader rejects until a reviewer writes one; `update` is the
 * full replacement for an existing file whose fingerprint or locations the
 * unreviewed changes belong to. `fingerprints` names the changes it adds.
 */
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

/**
 * One review's persistedState must cover every store its persisted changes
 * touch, so changes on different store sets cannot share a review; changes on
 * no store fit anywhere.
 */
const storesCompatible = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === 0 || right.length === 0 || left.join("\0") === right.join("\0");

const allLocations = (changes: ReadonlyArray<CompatibilityReviewChange>) =>
  changes.flatMap((change) => change.locations);

const withChanges = (
  base: CompatibilityReview,
  changes: ReadonlyArray<CompatibilityReviewChange>,
  options: AcceptCompatibilityOptions,
): CompatibilityReview => {
  const persistedState = persistedStateFor(allLocations(changes), options) ?? base.persistedState;
  return normalizeCompatibilityReview({
    justification: base.justification,
    ...(persistedState === undefined ? {} : { persistedState }),
    changes,
  });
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
 * review per persisted store set.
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
    const stores = storesFor(group.locations, options);
    const target =
      reviews.find(({ review }) => review.changes.some((change) => change.fingerprint === fingerprint)) ??
      reviews.find(
        ({ review }) =>
          review.changes.some((change) =>
            change.locations.some((location) => keys.has(locationKey(location))),
          ) && storesCompatible(stores, storesFor(allLocations(review.changes), options)),
      );
    if (target === undefined) {
      unplaced.push({ fingerprint, changeKind: group.changeKind, locations: group.locations });
      continue;
    }
    const update = updates.get(target.slug) ?? { changes: [...target.review.changes], fingerprints: [] };
    const merged = update.changes.find((change) => change.fingerprint === fingerprint);
    const replaced = update.changes.flatMap((change) => {
      const locations = change.locations.filter(
        (location) =>
          !keys.has(locationKey(location)) || occurring.get(locationKey(location))?.has(change.fingerprint),
      );
      return change === merged || locations.length === 0 ? [] : [{ ...change, locations }];
    });
    const locations = [...(merged?.locations ?? []), ...group.locations];
    update.changes = [...replaced, { fingerprint, changeKind: group.changeKind, locations }];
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
            review: withChanges(review, update.changes, options),
            fingerprints: update.fingerprints.toSorted(),
          },
        ];
  });

  const bundles: { stores: ReadonlyArray<string>; changes: CompatibilityReviewChange[] }[] = [];
  for (const change of unplaced) {
    const stores = storesFor(change.locations, options);
    const bundle = bundles.find((candidate) => storesCompatible(stores, candidate.stores));
    if (bundle === undefined) bundles.push({ stores, changes: [change] });
    else {
      bundle.changes.push(change);
      if (bundle.stores.length === 0) bundle.stores = stores;
    }
  }
  const taken = new Set(reviews.map(({ slug }) => slug));
  for (const { changes } of bundles) {
    const review = withChanges({ justification: "", changes: [] }, changes, options);
    suggestions.push({
      kind: "new",
      slug: suggestSlug(review.changes, taken),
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

/** Exactly what to write where, one complete file per review. */
export const formatReviewSuggestions = (
  suggestions: ReadonlyArray<CompatibilityReviewSuggestion>,
): string => {
  const total = suggestions.reduce((sum, suggestion) => sum + suggestion.fingerprints.length, 0);
  const files = suggestions.map(
    (suggestion) => `${describeSuggestion(suggestion)}\n${formatCompatibilityReview(suggestion.review)}`,
  );
  return `[schema-compatibility] ${total} unreviewed change(s). After review, write each file below:\n${files.join("")}`;
};
