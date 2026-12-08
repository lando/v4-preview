import { describe, expect, test } from "bun:test";
import { acceptCompatibilityExceptions } from "../../../scripts/schema-compatibility/classifier.ts";
import {
  liveExceptions,
  reviewedExceptions,
} from "../../../scripts/schema-compatibility/exception-liveness.ts";
import { assessExceptions } from "../../../scripts/schema-compatibility/exception-status.ts";
import {
  EXCEPTIONS_DIRECTORY,
  type ExceptionFile,
} from "../../../scripts/schema-compatibility/exceptions.ts";
import type { PersistedStoreId } from "../../../scripts/schema-compatibility/model.ts";
import {
  BASE_COMMIT,
  at,
  change,
  exceptionFile,
  finding,
  rewrite,
  writtenFile,
} from "./fixtures/exception-drafts.ts";

const unchangedPlan = { writes: [], deletes: [], draft: undefined };

describe("fix:compat-exceptions drafting", () => {
  test("drafts new fingerprints and new locations without carrying a justification", () => {
    const reviewed = exceptionFile("reviewed", "Reviewed once.", change("a", at("schema:A")));
    const findings = [
      finding("a", at("schema:A"), "Reviewed once."),
      finding("a", at("schema:B")),
      finding("b", at("schema:C")),
    ];

    const plan = rewrite({ files: [reviewed], findings });

    expect(plan.writes).toHaveLength(1);
    expect(plan.deletes).toEqual([]);
    expect(writtenFile(plan, plan.draft)).toMatchObject({
      justification: "",
      changes: [change("a", at("schema:B")), change("b", at("schema:C"))],
    });
  });

  test("leaves a justified file with an unused location untouched", () => {
    const reviewed = exceptionFile("reviewed", "Reviewed.", change("a", at("schema:A"), at("schema:B")));

    const plan = rewrite({ files: [reviewed], findings: [finding("a", at("schema:A"), "Reviewed.")] });

    expect(plan).toMatchObject(unchangedPlan);
  });

  test("writes the same draft bytes and name whatever order findings arrive in", () => {
    const findings = [
      finding("b", at("schema:B", "$.y")),
      finding("a", at("schema:B", "$.x")),
      finding("b", at("schema:A", "$.z")),
    ];

    const first = rewrite({ findings });
    const second = rewrite({ findings: [...findings].reverse() });

    expect(second.writes).toEqual(first.writes);
    expect(first.draft).toMatch(new RegExp(`^${EXCEPTIONS_DIRECTORY}/[0-9a-f]{12}\\.json$`));
    expect(writtenFile(first, first.draft).changes).toEqual([
      change("a", at("schema:B", "$.x")),
      change("b", at("schema:A", "$.z"), at("schema:B", "$.y")),
    ]);
  });
});

describe("fix:compat-exceptions on files unchanged since the base", () => {
  const base = exceptionFile("approved", "Merged earlier.", change("a", at("schema:A")));

  test("deletes a justified file identical to the base file at the same path", () => {
    const plan = rewrite({ files: [base], baseFiles: [base] });

    expect(plan.deletes.map(({ path, reason }) => [path, reason])).toEqual([
      [base.path, "unchanged-since-base"],
    ]);
    expect(plan.writes).toEqual([]);
  });

  test.each([
    ["with an edited justification", { ...base, justification: "Reworded." }],
    ["at a different path", { ...base, path: `${EXCEPTIONS_DIRECTORY}/moved.json` }],
    ["mixed with a new change", { ...base, changes: [...base.changes, change("b", at("schema:B"))] }],
  ] satisfies ReadonlyArray<readonly [string, ExceptionFile]>)(
    "leaves an inherited file %s alone and reports its inherited locations",
    (_label, working) => {
      const input = { files: [working], baseFiles: [base] };

      const plan = rewrite(input);

      expect(plan).toMatchObject(unchangedPlan);
      expect(
        assessExceptions({ baseCommit: BASE_COMMIT, findings: [], stores: {}, ...input }).partlyInherited,
      ).toEqual([{ file: working.path, inherited: 1 }]);
    },
  );
});

describe("fix:compat-exceptions on a pending finding the base already approves", () => {
  const baseFile = exceptionFile("approved-earlier", "Merged earlier.", change("a", at("schema:A")));

  test("is not blocked when only its fingerprint is inherited, at another location", () => {
    const plan = rewrite({ baseFiles: [baseFile], findings: [finding("a", at("schema:B"))] });

    expect(plan.blocked).toEqual([]);
    expect(writtenFile(plan, plan.draft).changes).toEqual([change("a", at("schema:B"))]);
  });

  test("identifies the blocked finding and drafts only the ordinary pending finding", () => {
    const blocked = finding("a", at("schema:A"));
    const plan = rewrite({
      baseFiles: [baseFile],
      findings: [blocked, finding("b", at("schema:B"))],
    });

    expect(plan.blocked).toEqual([{ finding: blocked, baseFile: baseFile.path }]);
    expect(plan.rejected).toEqual([]);
    expect(writtenFile(plan, plan.draft).changes).toEqual([change("b", at("schema:B"))]);
  });

  test("alone writes no draft and deletes a stale one", () => {
    const stale = exceptionFile("stale", "", change("f", at("schema:Old")));

    const plan = rewrite({ files: [stale], baseFiles: [baseFile], findings: [finding("a", at("schema:A"))] });

    expect(plan).toMatchObject({
      writes: [],
      deletes: [{ path: stale.path, reason: "stale-draft" }],
      draft: undefined,
    });
    expect(plan.blocked).toHaveLength(1);
  });
});

describe("fix:compat-exceptions on a rejected review", () => {
  const surface = "schema:HostAliasPlan";
  const stores = {
    persistedStoresBySurface: new Map<string, ReadonlySet<PersistedStoreId>>([
      [surface, new Set(["applied-state"])],
    ]),
    storeVersions: { "applied-state": 4 },
  };

  test.each([
    ["the store version has not advanced", 4, 4],
    ["persistedState names a wrong version", 3, 2],
  ])("neither drafts nor touches a review refused because %s", (_label, version, baseVersion) => {
    const versions = { ...stores, baseStoreVersions: { "applied-state": baseVersion } };
    const review = exceptionFile("review", "Migrates names.", {
      ...change("a", at(surface)),
      persistedState: { store: "applied-state", version },
    });
    const findings = acceptCompatibilityExceptions(
      surface,
      [finding("a", at(surface))],
      reviewedExceptions(liveExceptions([review], [])),
      versions,
    ).map((entry) => ({ ...entry, surface }));

    const plan = rewrite({ files: [review], findings, stores: versions });

    expect(findings).toEqual([expect.objectContaining({ accepted: false })]);
    expect(plan).toMatchObject(unchangedPlan);
    expect(plan.blocked).toEqual([]);
    expect(plan.rejected.map(({ finding: rejected, file }) => [rejected, file])).toEqual(
      findings.map((entry) => [entry, review.path]),
    );
  });
});

describe("fix:compat-exceptions draft files", () => {
  test("consolidates several drafts into the first", () => {
    const first = exceptionFile("first", "", change("e", at("schema:Old")));
    const second = exceptionFile("second", "", change("f", at("schema:Old")));

    const plan = rewrite({ files: [second, first], findings: [finding("b", at("schema:B"))] });

    expect(plan.draft).toBe(first.path);
    expect(plan.deletes.map(({ path, reason }) => [path, reason])).toEqual([[second.path, "stale-draft"]]);
  });

  test("names a new draft past a justified file at its hashed path, even one being deleted", () => {
    const findings = [finding("b", at("schema:B"))];
    const hashed = rewrite({ findings }).draft;
    if (hashed === undefined) throw new Error("expected a draft path");
    const occupant = { ...exceptionFile("x", "Merged earlier.", change("a", at("schema:A"))), path: hashed };

    const plan = rewrite({ files: [occupant], baseFiles: [occupant], findings });

    expect(plan.draft).toBe(hashed.replace(/\.json$/, "-2.json"));
    expect(plan.deletes.map(({ path }) => path)).toEqual([hashed]);
    expect(plan.writes.filter(({ path }) => plan.deletes.some((entry) => entry.path === path))).toEqual([]);
  });

  test("names a new draft by its base commit, and keeps an existing draft's path", () => {
    const findings = [finding("b", at("schema:B"))];
    const existing = exceptionFile("kept-name", "", change("f", at("schema:Old")));

    const first = rewrite({ findings, baseCommit: "1".repeat(40) }).draft;
    const again = rewrite({ findings, baseCommit: "1".repeat(40) }).draft;
    const otherBase = rewrite({ findings, baseCommit: "2".repeat(40) }).draft;
    const reused = rewrite({ files: [existing], findings, baseCommit: "2".repeat(40) }).draft;

    expect(again).toBe(first);
    expect(otherBase).not.toBe(first);
    expect(reused).toBe(existing.path);
  });
});
