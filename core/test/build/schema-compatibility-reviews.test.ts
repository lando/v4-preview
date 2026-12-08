import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { compareArtifactSets } from "../../../scripts/check-schema-compatibility.ts";
import {
  COMPATIBILITY_REVIEWS_DIR,
  REVIEW_SLUG_PATTERN,
  flattenCompatibilityReviews,
  formatCompatibilityReview,
  loadCompatibilityReviews,
  normalizeCompatibilityReview,
} from "../../../scripts/schema-compatibility/exceptions.ts";
import type {
  CompatibilityException,
  CompatibilityReview,
  JsonSchema,
  PersistedStoreId,
} from "../../../scripts/schema-compatibility/model.ts";
import {
  formatReviewSuggestions,
  suggestCompatibilityReviews,
} from "../../../scripts/schema-compatibility/suggest-exceptions.ts";

const SURFACES = ["schema:Alpha", "schema:Beta", "schema:Gamma"] as const;
const config = (port: JsonSchema, name: JsonSchema): JsonSchema => ({
  type: "object",
  properties: { port, name },
  required: [],
  additionalProperties: false,
});
const artifacts = (schema: JsonSchema) =>
  new Map(SURFACES.map((surface) => [surface, { surface, polarity: "strict" as const, schema }]));
const before = artifacts(config({ type: "number" }, { type: "string" }));
const after = artifacts(config({ type: "string" }, { type: "number" }));
const unreviewed = compareArtifactSets(before, after, { exceptions: [] });
const changeAt = (path: string) => {
  const found = unreviewed.find((entry) => entry.path === path);
  if (found === undefined) throw new Error(`expected a finding at ${path}`);
  return { fingerprint: found.fingerprint, changeKind: found.changeKind };
};
const listedSurfaces = ["schema:Alpha", "schema:Beta"];
const portAndName = (justification: string): CompatibilityReview => ({
  justification,
  changes: ["$.port", "$.name"].map((path) => ({
    ...changeAt(path),
    locations: listedSurfaces.map((surface) => ({ surface, path })),
  })),
});
const acceptedBySurface = (exceptions: ReadonlyArray<CompatibilityException>) =>
  compareArtifactSets(before, after, { exceptions }).map(({ surface, path, accepted }) => [
    surface,
    path,
    accepted,
  ]);

let root = "";
let reviewsDir = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-compat-reviews-"));
  reviewsDir = join(root, COMPATIBILITY_REVIEWS_DIR);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const writeReview = (name: string, text: string) => Bun.write(join(reviewsDir, name), text);
const writeCanonical = (slug: string, review: CompatibilityReview) =>
  writeReview(`${slug}.json`, formatCompatibilityReview(normalizeCompatibilityReview(review)));

describe("compatibility review files", () => {
  test("a grouped review accepts each change exactly where flat per-change entries would", async () => {
    // Given one review file listing two changes at two of the three surfaces.
    const review = portAndName("Both fields were never populated.");
    await writeCanonical("port-and-name", review);

    // When the gate loads and flattens the directory.
    const grouped = flattenCompatibilityReviews(loadCompatibilityReviews(reviewsDir));

    // Then acceptance matches one flat entry per change, and the unlisted surface still needs review.
    const flat = review.changes.map((change) => ({ ...change, justification: review.justification }));
    expect(acceptedBySurface(grouped)).toEqual(acceptedBySurface(flat));
    expect(acceptedBySurface(grouped)).toEqual([
      ["schema:Alpha", "$.name", true],
      ["schema:Alpha", "$.port", true],
      ["schema:Beta", "$.name", true],
      ["schema:Beta", "$.port", true],
      ["schema:Gamma", "$.name", false],
      ["schema:Gamma", "$.port", false],
    ]);
  });

  test("enforces each change's own persistedState", () => {
    // Given persisted surfaces whose store advanced from 4 to 5, one change proving 5 and one stale at 4.
    const reviewed = portAndName("Version 5 rewrites both fields.");
    const review = {
      ...reviewed,
      changes: reviewed.changes.map((change, index) => ({
        ...change,
        persistedState: [{ store: "applied-state" as const, version: index === 0 ? 5 : 4 }],
      })),
    };
    const persistedStoresBySurface = new Map(
      listedSurfaces.map((surface) => [surface, new Set(["applied-state"] as const)]),
    );

    // When the flattened review is applied.
    const findings = compareArtifactSets(before, after, {
      exceptions: flattenCompatibilityReviews([{ slug: "rewrite", review }]),
      persistedStoresBySurface,
      storeVersions: { "applied-state": 5 },
      baseStoreVersions: { "applied-state": 4 },
    });

    // Then only the change declaring the current version is accepted, at its listed surfaces.
    expect(
      findings
        .filter((entry) => listedSurfaces.includes(entry.surface))
        .map(({ surface, path, accepted }) => [surface, path, accepted]),
    ).toEqual([
      ["schema:Alpha", "$.name", false],
      ["schema:Alpha", "$.port", true],
      ["schema:Beta", "$.name", false],
      ["schema:Beta", "$.port", true],
    ]);
  });

  test("rejects a fingerprint reviewed in two files", async () => {
    const review = portAndName("Reviewed once.");
    await writeCanonical("first", review);
    await writeCanonical("second", { ...review, changes: review.changes.slice(0, 1) });

    expect(() => loadCompatibilityReviews(reviewsDir)).toThrow(
      /reviewed in both .*first\.json and .*second\.json/,
    );
  });

  test("rejects an out-of-order file naming the fix command, which writes byte-stable canonical files", async () => {
    // Given a review whose changes and locations are out of canonical order.
    const review = portAndName("Both fields were never populated.");
    const reversed = {
      ...review,
      changes: review.changes
        .toSorted((left, right) => (left.fingerprint < right.fingerprint ? 1 : -1))
        .map((change) => ({ ...change, locations: change.locations.toReversed() })),
    };
    await writeReview("port-and-name.json", JSON.stringify(reversed));
    expect(() => loadCompatibilityReviews(reviewsDir)).toThrow("bun run fix:compat-exceptions");

    // When the fix command runs twice.
    const script = resolve(import.meta.dir, "../../../scripts/schema-compatibility/exceptions.ts");
    for (let run = 0; run < 2; run++) {
      const result = Bun.spawnSync([process.execPath, script], { cwd: root });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
    }

    // Then the file holds the canonical bytes and loads.
    const canonical = formatCompatibilityReview(normalizeCompatibilityReview(review));
    expect(await Bun.file(join(reviewsDir, "port-and-name.json")).text()).toBe(canonical);
    expect(loadCompatibilityReviews(reviewsDir)).toEqual([
      { slug: "port-and-name", review: normalizeCompatibilityReview(review) },
    ]);
  });

  const valid = normalizeCompatibilityReview(portAndName("Reviewed."));
  const [firstChange] = valid.changes;
  test.each([
    ["a blank justification", "blank.json", { ...valid, justification: "  " }, "empty justification"],
    ["an unknown key", "extra.json", { ...valid, origin: "Config" }, "must contain"],
    ["no changes", "empty.json", { ...valid, changes: [] }, "lists no changes"],
    [
      "a file-level persistedState",
      "file-level.json",
      { ...valid, persistedState: [{ store: "applied-state", version: 1 }] },
      "must contain",
    ],
    ["a non-slug file name", "Port_Name.json", valid, "lowercase kebab-case"],
    ["a file that is not JSON", "notes.txt", valid, "only <slug>.json"],
    [
      "a repeated location",
      "repeat.json",
      {
        ...valid,
        changes: [
          { ...firstChange, locations: [...(firstChange?.locations ?? []), firstChange?.locations[0]] },
        ],
      },
      "repeats location",
    ],
  ])("rejects %s", async (_label, name, content, message) => {
    await writeReview(name, `${JSON.stringify(content, null, 2)}\n`);

    expect(() => loadCompatibilityReviews(reviewsDir)).toThrow(message);
  });
});

describe("compatibility review suggestions", () => {
  test("bundles unreviewed changes into one new review that loads once justified", async () => {
    // When the gate suggests reviews with none recorded.
    const suggestions = suggestCompatibilityReviews(unreviewed, []);

    // Then one new file lists both changes at every surface, with an empty justification.
    expect(suggestions).toHaveLength(1);
    const [suggestion] = suggestions;
    if (suggestion === undefined) throw new Error("expected a suggestion");
    expect(suggestion.kind).toBe("new");
    expect(suggestion.slug).toMatch(REVIEW_SLUG_PATTERN);
    expect(suggestion.review.justification).toBe("");
    expect(suggestion.review.changes.map((change) => change.locations.length)).toEqual([3, 3]);

    await writeReview(`${suggestion.slug}.json`, formatCompatibilityReview(suggestion.review));
    expect(() => loadCompatibilityReviews(reviewsDir)).toThrow("empty justification");
    await writeCanonical(suggestion.slug, { ...suggestion.review, justification: "Reviewed." });
    const exceptions = flattenCompatibilityReviews(loadCompatibilityReviews(reviewsDir));
    expect(compareArtifactSets(before, after, { exceptions }).every((entry) => entry.accepted)).toBe(true);
  });

  test("adds new locations to the review that already lists the fingerprint", () => {
    // Given a review covering Alpha and Beta, and the same changes on Gamma.
    const existing = {
      slug: "port-and-name",
      review: normalizeCompatibilityReview(portAndName("Reviewed.")),
    };
    const findings = compareArtifactSets(before, after, {
      exceptions: flattenCompatibilityReviews([existing]),
    });

    // When the gate suggests reviews.
    const suggestions = suggestCompatibilityReviews(findings, [existing]);

    // Then it updates that file in place instead of adding a parallel review.
    expect(suggestions).toEqual([
      {
        kind: "update",
        slug: "port-and-name",
        fingerprints: existing.review.changes.map((change) => change.fingerprint),
        review: normalizeCompatibilityReview({
          ...existing.review,
          changes: existing.review.changes.map((change) => ({
            ...change,
            locations: SURFACES.map((surface) => ({ surface, path: change.locations[0]?.path ?? "" })),
          })),
        }),
      },
    ]);
  });

  test("hands a replacement fingerprint to the review that covers its locations", () => {
    // Given a review of an earlier port change at every surface, which a merge replaced.
    const earlier = compareArtifactSets(before, artifacts(config({ type: "boolean" }, { type: "string" })), {
      exceptions: [],
    });
    const [stale] = earlier;
    if (stale === undefined) throw new Error("expected the earlier port change");
    const portOnly = compareArtifactSets(before, artifacts(config({ type: "string" }, { type: "string" })), {
      exceptions: [],
    });
    const [current] = portOnly;
    if (current === undefined) throw new Error("expected the current port change");
    const existing = {
      slug: "port-type",
      review: normalizeCompatibilityReview({
        justification: "Ports are opaque strings.",
        changes: [
          {
            fingerprint: stale.fingerprint,
            changeKind: stale.changeKind,
            locations: SURFACES.map((surface) => ({ surface, path: "$.port" })),
          },
        ],
      }),
    };

    // When the current port change has a different fingerprint at the same locations.
    const [suggestion, ...rest] = suggestCompatibilityReviews(portOnly, [existing]);

    // Then that review is updated with the new change, and the stale one is dropped.
    expect(rest).toEqual([]);
    expect(suggestion).toMatchObject({ kind: "update", slug: "port-type" });
    expect(suggestion?.review.justification).toBe("Ports are opaque strings.");
    expect(suggestion?.review.changes.map((change) => change.fingerprint)).toEqual([current.fingerprint]);
  });

  test("a fingerprint gaining a location on another store keeps its siblings' persistedState", () => {
    // Given a review of port and name on applied-state Alpha, and the port change also reaching tunnel-registry Beta.
    const surfaces = new Map([
      ["schema:Alpha", config({ type: "string" }, { type: "number" })],
      ["schema:Beta", config({ type: "string" }, { type: "string" })],
    ]);
    const original = new Map(
      [...surfaces.keys()].map((surface) => [
        surface,
        { surface, polarity: "strict" as const, schema: config({ type: "number" }, { type: "string" }) },
      ]),
    );
    const changed = new Map(
      [...surfaces].map(([surface, schema]) => [surface, { surface, polarity: "strict" as const, schema }]),
    );
    const policy = {
      persistedStoresBySurface: new Map<string, ReadonlySet<PersistedStoreId>>([
        ["schema:Alpha", new Set(["applied-state"])],
        ["schema:Beta", new Set(["tunnel-registry"])],
      ]),
      storeVersions: { "applied-state": 5, "tunnel-registry": 3 },
      baseStoreVersions: { "applied-state": 4, "tunnel-registry": 2 },
    };
    const appliedState = [{ store: "applied-state" as const, version: 5 }];
    const existing = {
      slug: "port-and-name",
      review: normalizeCompatibilityReview({
        justification: "Version 5 rewrites both fields.",
        changes: ["$.port", "$.name"].map((path) => ({
          ...changeAt(path),
          locations: [{ surface: "schema:Alpha", path }],
          persistedState: appliedState,
        })),
      }),
    };
    const findings = compareArtifactSets(original, changed, {
      ...policy,
      exceptions: flattenCompatibilityReviews([existing]),
    });

    // When the gate suggests reviews.
    const [suggestion, ...rest] = suggestCompatibilityReviews(findings, [existing], policy);
    if (suggestion === undefined) throw new Error("expected an update suggestion");

    // Then only the port change gains Beta and the tunnel-registry proof, and the next run accepts everything.
    expect(rest).toEqual([]);
    expect(suggestion.kind).toBe("update");
    const byPath = (path: string) =>
      suggestion.review.changes.find((change) => change.locations[0]?.path === path);
    expect(byPath("$.name")).toEqual(
      existing.review.changes.find((change) => change.locations[0]?.path === "$.name"),
    );
    expect(byPath("$.port")?.persistedState).toEqual([
      ...appliedState,
      { store: "tunnel-registry", version: 3 },
    ]);
    const next = compareArtifactSets(original, changed, {
      ...policy,
      exceptions: flattenCompatibilityReviews([{ slug: suggestion.slug, review: suggestion.review }]),
    });
    expect(next.map(({ surface, path, accepted }) => [surface, path, accepted])).toEqual([
      ["schema:Alpha", "$.name", true],
      ["schema:Alpha", "$.port", true],
      ["schema:Beta", "$.port", true],
    ]);
  });

  test("a change that loses a location keeps only the persistedState its remaining surfaces need", () => {
    // Given a port change reviewed on applied-state Alpha and tunnel-registry Beta, then replaced on Beta.
    const strict = (schema: JsonSchema) => ({ polarity: "strict" as const, schema });
    const original = new Map(
      ["schema:Alpha", "schema:Beta"].map((surface) => [
        surface,
        { surface, ...strict(config({ type: "number" }, { type: "string" })) },
      ]),
    );
    const changed = new Map([
      [
        "schema:Alpha",
        { surface: "schema:Alpha", ...strict(config({ type: "string" }, { type: "string" })) },
      ],
      ["schema:Beta", { surface: "schema:Beta", ...strict(config({ type: "boolean" }, { type: "string" })) }],
    ]);
    const policy = {
      persistedStoresBySurface: new Map<string, ReadonlySet<PersistedStoreId>>([
        ["schema:Alpha", new Set(["applied-state"])],
        ["schema:Beta", new Set(["tunnel-registry"])],
      ]),
      storeVersions: { "applied-state": 5, "tunnel-registry": 3 },
      baseStoreVersions: { "applied-state": 4, "tunnel-registry": 2 },
    };
    const existing = {
      slug: "port-type",
      review: normalizeCompatibilityReview({
        justification: "Ports change type in both stores.",
        changes: [
          {
            ...changeAt("$.port"),
            locations: ["schema:Alpha", "schema:Beta"].map((surface) => ({ surface, path: "$.port" })),
            persistedState: [
              { store: "applied-state" as const, version: 5 },
              { store: "tunnel-registry" as const, version: 3 },
            ],
          },
        ],
      }),
    };
    const findings = compareArtifactSets(original, changed, {
      ...policy,
      exceptions: flattenCompatibilityReviews([existing]),
    });

    // When the gate suggests reviews.
    const [suggestion] = suggestCompatibilityReviews(findings, [existing], policy);
    if (suggestion === undefined) throw new Error("expected an update suggestion");

    // Then the old change keeps Alpha with its applied-state proof, and the next run accepts both surfaces.
    expect(
      suggestion.review.changes.find((change) => change.fingerprint === changeAt("$.port").fingerprint),
    ).toEqual({
      ...changeAt("$.port"),
      locations: [{ surface: "schema:Alpha", path: "$.port" }],
      persistedState: [{ store: "applied-state", version: 5 }],
    });
    const next = compareArtifactSets(original, changed, {
      ...policy,
      exceptions: flattenCompatibilityReviews([{ slug: suggestion.slug, review: suggestion.review }]),
    });
    expect(next.map(({ surface, accepted }) => [surface, accepted])).toEqual([
      ["schema:Alpha", true],
      ["schema:Beta", true],
    ]);
  });

  test("prints each suggested file's repo path and exact content", () => {
    const suggestions = suggestCompatibilityReviews(unreviewed, []);

    const output = formatReviewSuggestions(suggestions);

    for (const { slug, review } of suggestions) {
      expect(output).toContain(`NEW REVIEW ${COMPATIBILITY_REVIEWS_DIR}/${slug}.json`);
      expect(output).toContain(formatCompatibilityReview(review));
    }
  });
});
