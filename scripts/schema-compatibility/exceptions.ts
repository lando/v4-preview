import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SchemaCompatibilityInputError, parseJson } from "../schema-compatibility-artifacts.ts";
import { FINGERPRINT_PATTERN } from "./fingerprint.ts";
import type {
  CompatibilityException,
  CompatibilityLocation,
  CompatibilityReview,
  CompatibilityReviewChange,
  CompatibilityReviewFile,
  JsonValue,
  PersistedStateDeclaration,
  PersistedStateRef,
} from "./model.ts";
import { isJsonObject, isPersistedStoreId } from "./model.ts";

/** Repo-relative directory holding one `<slug>.json` file per reviewed change. */
export const COMPATIBILITY_REVIEWS_DIR = "sdk/compatibility-exceptions";
export const REVIEW_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FIX_COMMAND = "Run bun run fix:compat-exceptions.";

const REVIEW_KEYS = new Set(["justification", "persistedState", "changes"]);
const CHANGE_KEYS = new Set(["fingerprint", "changeKind", "locations"]);

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

export const compareLocations = (left: CompatibilityLocation, right: CompatibilityLocation): number =>
  compareText(left.surface, right.surface) || compareText(left.path, right.path);

export const locationKey = (location: CompatibilityLocation): string =>
  `${location.surface}\0${location.path}`;

const parsePersistedState = (value: JsonValue, source: string): PersistedStateRef => {
  if (
    !isJsonObject(value) ||
    !isPersistedStoreId(value.store) ||
    typeof value.version !== "number" ||
    !Number.isInteger(value.version) ||
    value.version < 1
  ) {
    throw new SchemaCompatibilityInputError(
      `${source} has invalid persistedState; expected { store: registered persisted store id, version: positive integer }.`,
    );
  }
  return { store: value.store, version: value.version };
};

const parseLocations = (
  value: JsonValue | undefined,
  source: string,
): ReadonlyArray<CompatibilityLocation> => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new SchemaCompatibilityInputError(`${source} has a change without locations.`);
  }
  const seen = new Set<string>();
  return value.map((location) => {
    if (
      !isJsonObject(location) ||
      Object.keys(location).length !== 2 ||
      typeof location.surface !== "string" ||
      typeof location.path !== "string"
    ) {
      throw new SchemaCompatibilityInputError(
        `${source} has an invalid location; expected { surface, path }.`,
      );
    }
    const parsed = { surface: location.surface, path: location.path };
    if (seen.has(locationKey(parsed))) {
      throw new SchemaCompatibilityInputError(
        `${source} repeats location ${parsed.surface} ${parsed.path} in one change.`,
      );
    }
    seen.add(locationKey(parsed));
    return parsed;
  });
};

const parseChange = (value: JsonValue, source: string): CompatibilityReviewChange => {
  if (
    !isJsonObject(value) ||
    Object.keys(value).some((key) => !CHANGE_KEYS.has(key)) ||
    typeof value.fingerprint !== "string" ||
    !FINGERPRINT_PATTERN.test(value.fingerprint) ||
    typeof value.changeKind !== "string"
  ) {
    throw new SchemaCompatibilityInputError(
      `${source} contains an invalid change; expected { fingerprint, changeKind, locations } as printed by check:schema-compatibility.`,
    );
  }
  return {
    fingerprint: value.fingerprint,
    changeKind: value.changeKind,
    locations: parseLocations(value.locations, source),
  };
};

/** Parses one review file without requiring canonical order (the fix command uses this). */
export const parseCompatibilityReview = (text: string, source: string): CompatibilityReview => {
  const value = parseJson(text, source);
  if (
    !isJsonObject(value) ||
    Object.keys(value).some((key) => !REVIEW_KEYS.has(key)) ||
    typeof value.justification !== "string" ||
    !Array.isArray(value.changes)
  ) {
    throw new SchemaCompatibilityInputError(
      `${source} must contain { justification, persistedState?, changes: [{ fingerprint, changeKind, locations }] }.`,
    );
  }
  if (value.justification.trim().length === 0) {
    throw new SchemaCompatibilityInputError(
      `${source} has an empty justification; write why every listed change is safe.`,
    );
  }
  if (value.changes.length === 0) {
    throw new SchemaCompatibilityInputError(`${source} lists no changes; delete the file instead.`);
  }
  const changes = value.changes.map((change) => parseChange(change, source));
  const seen = new Set<string>();
  for (const { fingerprint } of changes) {
    if (seen.has(fingerprint)) {
      throw new SchemaCompatibilityInputError(
        `${source} lists change ${fingerprint} twice; merge its locations into one change.`,
      );
    }
    seen.add(fingerprint);
  }
  const persistedState: PersistedStateDeclaration | undefined =
    value.persistedState === undefined
      ? undefined
      : Array.isArray(value.persistedState)
        ? value.persistedState.map((ref) => parsePersistedState(ref, source))
        : parsePersistedState(value.persistedState, source);
  return {
    justification: value.justification,
    ...(persistedState === undefined ? {} : { persistedState }),
    changes,
  };
};

/** Canonical order: changes by fingerprint, locations by surface then path. */
export const normalizeCompatibilityReview = (review: CompatibilityReview): CompatibilityReview => ({
  ...review,
  changes: [...review.changes]
    .map((change) => ({ ...change, locations: [...change.locations].sort(compareLocations) }))
    .sort((left, right) => compareText(left.fingerprint, right.fingerprint)),
});

/** The exact bytes a review file holds. */
export const formatCompatibilityReview = (review: CompatibilityReview): string =>
  `${JSON.stringify(review, null, 2)}\n`;

/** Cross-file rules: slug file names, and each fingerprint reviewed in exactly one file. */
export const validateCompatibilityReviews = (
  files: ReadonlyArray<CompatibilityReviewFile>,
  directory: string,
): void => {
  const owners = new Map<string, string>();
  for (const { slug, review } of files) {
    if (!REVIEW_SLUG_PATTERN.test(slug)) {
      throw new SchemaCompatibilityInputError(
        `${join(directory, `${slug}.json`)} is not named <slug>.json with a lowercase kebab-case slug.`,
      );
    }
    for (const { fingerprint } of review.changes) {
      const owner = owners.get(fingerprint);
      if (owner !== undefined) {
        throw new SchemaCompatibilityInputError(
          `Change ${fingerprint} is reviewed in both ${join(directory, `${owner}.json`)} and ${join(directory, `${slug}.json`)}; keep it in one review.`,
        );
      }
      owners.set(fingerprint, slug);
    }
  }
};

const readReviewFiles = (directory: string): ReadonlyArray<CompatibilityReviewFile & { text: string }> =>
  (existsSync(directory) ? readdirSync(directory) : []).sort().map((name) => {
    const path = join(directory, name);
    if (!name.endsWith(".json")) {
      throw new SchemaCompatibilityInputError(
        `${path} does not belong in ${directory}; it holds only <slug>.json review files.`,
      );
    }
    const text = readFileSync(path, "utf8");
    return { slug: name.slice(0, -".json".length), review: parseCompatibilityReview(text, path), text };
  });

/** Loads and validates every review file, requiring the canonical bytes the fix command writes. */
export const loadCompatibilityReviews = (directory: string): ReadonlyArray<CompatibilityReviewFile> => {
  const files = readReviewFiles(directory);
  validateCompatibilityReviews(files, directory);
  for (const { slug, review, text } of files) {
    if (formatCompatibilityReview(normalizeCompatibilityReview(review)) !== text) {
      throw new SchemaCompatibilityInputError(
        `${join(directory, `${slug}.json`)} is not in canonical order and format (changes by fingerprint, locations by surface and path). ${FIX_COMMAND}`,
      );
    }
  }
  return files.map(({ slug, review }) => ({ slug, review }));
};

/** One entry per reviewed change, carrying its review's justification and persisted-state proof. */
export const flattenCompatibilityReviews = (
  files: ReadonlyArray<CompatibilityReviewFile>,
): ReadonlyArray<CompatibilityException> =>
  files.flatMap(({ review: { justification, persistedState, changes } }) =>
    changes.map((change) => ({
      ...change,
      justification,
      ...(persistedState === undefined ? {} : { persistedState }),
    })),
  );

const fixReviewFiles = async (): Promise<void> => {
  const files = readReviewFiles(COMPATIBILITY_REVIEWS_DIR);
  validateCompatibilityReviews(files, COMPATIBILITY_REVIEWS_DIR);
  for (const { slug, review, text } of files) {
    const canonical = formatCompatibilityReview(normalizeCompatibilityReview(review));
    if (canonical !== text) await Bun.write(join(COMPATIBILITY_REVIEWS_DIR, `${slug}.json`), canonical);
  }
};

if (import.meta.main) {
  try {
    await fixReviewFiles();
  } catch (error) {
    if (!(error instanceof SchemaCompatibilityInputError)) throw error;
    process.stderr.write(
      `[fix:compat-exceptions] ${error.message}${error.detail === undefined ? "" : ` ${error.detail}`}\n`,
    );
    process.exitCode = 1;
  }
}
