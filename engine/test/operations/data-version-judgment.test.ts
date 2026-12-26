import { describe, expect, test } from "bun:test";
import type { DataVersionRead } from "@lando/container-runtime/data-version-records";
import { type DataVersionVerdict, judgeDataVersion } from "../../src/operations/data-version-judgment.ts";

/** The image about to open the data runs 8.4. */
const TO = "8.4";
/** The applied series, one per column below. */
const APPLIED = { older: "8.1", same: "8.4", newer: "9.1", unknown: undefined } as const;
type Expected = "current" | "too new" | "unsupported" | "from the data" | "from the plan" | "unverified";
type Row = readonly [older: Expected, same: Expected, newer: Expected, unknown: Expected];

const all = (expected: Expected): Row => [expected, expected, expected, expected];
/** The data proves nothing, so only an older applied series still says that this is an upgrade. */
const planOnly: Row = ["from the plan", "unverified", "unverified", "unverified"];

const READS: Readonly<Record<string, readonly [DataVersionRead, inPlace: Row, unsupported: Row]>> = {
  "verified older": [{ kind: "verified", version: "8.0.36" }, all("from the data"), all("unsupported")],
  "verified same": [{ kind: "verified", version: "8.4.13" }, all("current"), all("current")],
  "verified newer": [{ kind: "verified", version: "9.0.1" }, all("too new"), all("too new")],
  // A floor can prove that data is too new, or too old to open. It never proves a match or a version.
  "floor older": [{ kind: "floor", version: "8.0" }, planOnly, all("unsupported")],
  "floor same": [{ kind: "floor", version: "8.4" }, planOnly, all("unverified")],
  "floor newer": [{ kind: "floor", version: "9.0" }, all("too new"), all("too new")],
  empty: [{ kind: "empty" }, all("current"), all("current")],
  unavailable: [{ kind: "unavailable", reason: "it broke" }, planOnly, all("unverified")],
  incomparable: [{ kind: "verified", version: "8" }, planOnly, all("unverified")],
};

const REASON = {
  floor: "an interrupted upgrade left conflicting version records on disk",
  unavailable: "it broke",
  incomparable: "the recorded version could not be compared to the desired series",
};

const verdictFor = (expected: Expected, name: string, read: DataVersionRead): DataVersionVerdict => {
  const version = "version" in read ? read.version : "";
  const reason =
    name === "incomparable" ? REASON.incomparable : read.kind === "floor" ? REASON.floor : REASON.unavailable;
  const refuse = (direction: "downgrade" | "upgrade"): DataVersionVerdict => ({
    kind: "refuse",
    finding: { direction, evidence: "record", dataVersion: version, imageVersion: TO },
  });
  switch (expected) {
    case "current":
      return { kind: "current" };
    case "too new":
      return refuse("downgrade");
    case "unsupported":
      return refuse("upgrade");
    case "from the data":
      return { kind: "upgrade", from: version, to: TO, source: "record" };
    case "from the plan":
      return { kind: "upgrade", from: APPLIED.older, to: TO, source: "applied-plan", reason };
    case "unverified":
      return { kind: "unverified", reason };
    default:
      return expected satisfies never;
  }
};

describe("judging a database version", () => {
  const cases = Object.entries(READS).flatMap(([name, [read, inPlace, unsupported]]) =>
    (["in-place", "unsupported"] as const).flatMap((upgrade) =>
      (["older", "same", "newer", "unknown"] as const).map((applied, column) => {
        const expected = (upgrade === "in-place" ? inPlace : unsupported)[column] ?? "unverified";
        return { name, read, upgrade, applied, expected };
      }),
    ),
  );

  test.each(cases)(
    "$name data, $applied applied series, $upgrade upgrades: $expected",
    ({ name, read, upgrade, applied, expected }) => {
      const appliedSeries = APPLIED[applied];
      expect(
        judgeDataVersion({
          read,
          evidence: "record",
          appliedSeries,
          series: { image: TO, depth: 2, upgrade },
        }),
      ).toEqual(verdictFor(expected, name, read));
    },
  );

  test("what a running server vouches for is reported as its evidence", () => {
    const judge = (version: string) =>
      judgeDataVersion({
        read: { kind: "verified", version },
        evidence: "running-image",
        appliedSeries: version,
        series: { image: TO, depth: 2, upgrade: "in-place" },
      });
    expect(judge("8.0")).toEqual({ kind: "upgrade", from: "8.0", to: TO, source: "running-image" });
    expect(judge("9.0")).toMatchObject({ kind: "refuse", finding: { evidence: "running-image" } });
  });
});
