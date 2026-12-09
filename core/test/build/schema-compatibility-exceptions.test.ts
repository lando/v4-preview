import { describe, expect, test } from "bun:test";

import { compareArtifactSets } from "../../../scripts/check-schema-compatibility.ts";
import {
  acceptCompatibilityExceptions,
  classifySchemaChange,
} from "../../../scripts/schema-compatibility/classifier.ts";
import {
  liveExceptions,
  reviewedExceptions,
  unusedExceptionLocations,
} from "../../../scripts/schema-compatibility/exception-liveness.ts";
import { assessExceptions } from "../../../scripts/schema-compatibility/exception-status.ts";
import { parseExceptionFile } from "../../../scripts/schema-compatibility/exceptions.ts";
import type { JsonSchema, PersistedStoreId } from "../../../scripts/schema-compatibility/model.ts";
import { SchemaCompatibilityInputError } from "../../../scripts/schema-compatibility-artifacts.ts";
import { BASE_COMMIT, at, change, exceptionFile, finding, fingerprint } from "./fixtures/exception-drafts.ts";

describe("exception file parsing", () => {
  const valid = {
    justification: "Reviewed.",
    changes: [{ fingerprint: fingerprint("a"), changeKind: "property-removed", locations: [at("schema:A")] }],
  };

  test.each([
    ["an unknown file key", { ...valid, note: "x" }],
    ["an unknown change key", { ...valid, changes: [{ ...valid.changes[0], justification: "x" }] }],
    ["a non-string justification", { ...valid, justification: 7 }],
    ["a missing justification", { changes: valid.changes }],
    ["empty changes", { ...valid, changes: [] }],
    ["empty locations", { ...valid, changes: [{ ...valid.changes[0], locations: [] }] }],
    [
      "a duplicated location",
      { ...valid, changes: [{ ...valid.changes[0], locations: [at("schema:A"), at("schema:A")] }] },
    ],
    ["a malformed fingerprint", { ...valid, changes: [{ ...valid.changes[0], fingerprint: "sha256:abc" }] }],
    ["a top-level array", [valid]],
  ])("rejects %s", (_label, value) => {
    expect(() => parseExceptionFile(JSON.stringify(value), "fixture.json")).toThrow(
      SchemaCompatibilityInputError,
    );
  });

  test.each([
    ["a draft", "  ", false],
    ["a justified file", "Reviewed.", true],
  ] as const)("parses %s and accepts only justified changes", (_label, justification, accepted) => {
    const findings = classifySchemaChange(
      { type: "object", properties: { port: { type: "number" } } },
      { type: "object", properties: {} },
      "output",
    );
    const [only] = findings;
    if (only === undefined) throw new Error("expected one finding");
    const text = JSON.stringify({
      justification,
      changes: [
        {
          fingerprint: only.fingerprint,
          changeKind: only.changeKind,
          locations: [at("schema:A", only.path)],
        },
      ],
    });
    const live = liveExceptions([parseExceptionFile(text, "file.json")], []);

    const result = acceptCompatibilityExceptions("schema:A", findings, reviewedExceptions(live));

    expect(result).toEqual([expect.objectContaining({ accepted })]);
  });

  test("rejects one live approval held by two justified files, naming both", () => {
    const first = exceptionFile("first", "One reason.", change("a", at("schema:A")));
    const second = exceptionFile("second", "Another reason.", change("a", at("schema:A")));

    const review = () => reviewedExceptions(liveExceptions([first, second], []));

    expect(review).toThrow(SchemaCompatibilityInputError);
    expect(review).toThrow(new RegExp(`${first.path}.*${second.path}`));
  });
});

describe("exception liveness relative to the base", () => {
  const inherited = change("a", at("schema:A"));
  const base = [exceptionFile("old", "Merged earlier.", inherited)];

  test.each([
    ["unchanged", [exceptionFile("old", "Merged earlier.", inherited)]],
    ["re-justified", [exceptionFile("old", "A new reason.", inherited)]],
    ["renamed", [exceptionFile("renamed", "Merged earlier.", inherited)]],
  ])("an inherited approval stays inert when its file is %s", (_label, working) => {
    expect(liveExceptions(working, base)).toEqual([]);
  });

  test("an inherited change moved next to a new change leaves only the new one live", () => {
    const fresh = change("b", at("schema:B"));
    const merged = exceptionFile("merged", "Both.", inherited, fresh);

    expect(liveExceptions([merged], base)).toEqual([
      { ...fresh, coverage: fresh.locations, justification: "Both.", file: merged.path },
    ]);
  });

  test("a new location for an inherited fingerprint is live on its own", () => {
    const widened = exceptionFile("old", "Merged earlier.", change("a", at("schema:A"), at("schema:C")));

    expect(liveExceptions([widened], base)).toEqual([
      {
        ...change("a", at("schema:C")),
        coverage: [at("schema:A"), at("schema:C")],
        justification: "Merged earlier.",
        file: widened.path,
      },
    ]);
  });

  test("a base draft neither expires a later review nor blocks a finding", () => {
    const baseDraft = exceptionFile("draft", "", change("a", at("schema:A")));
    const review = exceptionFile("review", "Reviewed now.", change("a", at("schema:A")));
    const pending = finding("a", at("schema:A"));

    const exceptions = reviewedExceptions(liveExceptions([review], [baseDraft]));

    expect(acceptCompatibilityExceptions("schema:A", [pending], exceptions)).toEqual([
      expect.objectContaining({ accepted: true }),
    ]);
    expect(
      assessExceptions({
        files: [],
        baseFiles: [baseDraft],
        baseCommit: BASE_COMMIT,
        findings: [pending],
        stores: {},
      }).blocked,
    ).toEqual([]);
  });

  test.each([
    ["has advanced past the base", 3, true],
    ["has not advanced past the base", 4, false],
  ] as const)(
    "persisted coverage counts an inherited location whose store version %s",
    (_label, appliedBase, accepted) => {
      const stores = {
        persistedStoresBySurface: new Map<string, ReadonlySet<PersistedStoreId>>([
          ["schema:A", new Set(["applied-state"])],
          ["schema:B", new Set(["tunnel-registry"])],
        ]),
        storeVersions: { "applied-state": 4, "tunnel-registry": 2 },
        baseStoreVersions: { "applied-state": appliedBase, "tunnel-registry": 1 },
      };
      const persistedState = [
        { store: "applied-state", version: 4 },
        { store: "tunnel-registry", version: 2 },
      ] as const;
      const baseFile = exceptionFile("both", "Migrated.", { ...change("a", at("schema:A")), persistedState });
      const working = exceptionFile("both", "Migrated.", {
        ...change("a", at("schema:A"), at("schema:B")),
        persistedState,
      });

      const result = acceptCompatibilityExceptions(
        "schema:B",
        [finding("a", at("schema:B"))],
        reviewedExceptions(liveExceptions([working], [baseFile])),
        stores,
      );

      expect(result).toEqual([expect.objectContaining({ accepted })]);
    },
  );

  test("a file absent at the base is fully live", () => {
    const added = exceptionFile("new", "New.", change("b", at("schema:B"), at("schema:C")));

    expect(liveExceptions([added], base)).toEqual([
      {
        ...change("b", at("schema:B"), at("schema:C")),
        coverage: [at("schema:B"), at("schema:C")],
        justification: "New.",
        file: added.path,
      },
    ]);
  });
});

describe("live exceptions in a comparison", () => {
  const surface = "schema:Config";
  const schema = (properties: Readonly<Record<string, JsonSchema>>): JsonSchema => ({
    type: "object",
    properties,
    additionalProperties: false,
  });
  const artifacts = (properties: Readonly<Record<string, JsonSchema>>) =>
    new Map([[surface, { surface, polarity: "output" as const, schema: schema(properties) }]]);
  const before = artifacts({ name: { type: "string" }, port: { type: "number" } });
  const after = artifacts({ name: { type: "string" } });
  const [removal] = compareArtifactSets(before, after, { exceptions: [] });
  if (removal === undefined) throw new Error("expected a finding");
  const approval = exceptionFile("port", "Nothing read port.", {
    fingerprint: removal.fingerprint,
    changeKind: removal.changeKind,
    locations: [at(surface, removal.path)],
  });

  test.each([
    ["added in this diff", [], true],
    ["already present at the base", [approval], false],
  ] as const)("checks acceptance for an exception %s", (_label, baseFiles, accepted) => {
    const exceptions = reviewedExceptions(liveExceptions([approval], baseFiles));

    const findings = compareArtifactSets(before, after, { exceptions });

    expect(findings).toEqual([expect.objectContaining({ verdict: "breaking", accepted })]);
  });

  test("reports an unused live location without failing the comparison", () => {
    const [extra] = approval.changes;
    if (extra === undefined) throw new Error("expected a change");
    const withSpare = {
      ...approval,
      changes: [{ ...extra, locations: [...extra.locations, at("schema:Other", removal.path)] }],
    };
    const exceptions = reviewedExceptions(liveExceptions([withSpare], []));

    const findings = compareArtifactSets(before, after, { exceptions });

    expect(findings).toEqual([expect.objectContaining({ verdict: "breaking", accepted: true })]);
    expect(unusedExceptionLocations(exceptions, findings)).toEqual([
      {
        file: approval.path,
        fingerprint: removal.fingerprint,
        changeKind: removal.changeKind,
        surface: "schema:Other",
        path: removal.path,
      },
    ]);
  });

  test("reports a stale draft without failing the comparison", () => {
    const stale = exceptionFile("stale", "", change("f", at("schema:Old")));
    const exceptions = reviewedExceptions(liveExceptions([approval, stale], []));

    const findings = compareArtifactSets(before, after, { exceptions });
    const assessment = assessExceptions({
      files: [approval, stale],
      baseFiles: [],
      baseCommit: BASE_COMMIT,
      findings,
      stores: {},
    });

    expect(findings).toEqual([expect.objectContaining({ verdict: "breaking", accepted: true })]);
    expect(assessment).toMatchObject({ draftable: [], drafts: [stale.path] });
  });
});
