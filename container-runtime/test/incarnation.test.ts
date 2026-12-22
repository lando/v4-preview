import { expect, test } from "bun:test";
import { type IncarnationSnapshot, compareIncarnations, confirmSameIncarnation } from "../src/incarnation.ts";

const ids: ReadonlyArray<{ readonly key: string; readonly value: string | undefined }> = [
  { key: "absent", value: undefined },
  { key: "a", value: "container-a" },
  { key: "b", value: "container-b" },
];
const counts: ReadonlyArray<{ readonly key: string; readonly value: number | undefined }> = [
  { key: "absent", value: undefined },
  { key: "0", value: 0 },
  { key: "1", value: 1 },
  { key: "2", value: 2 },
];
const times: ReadonlyArray<{ readonly key: string; readonly value: number | undefined }> = [
  { key: "absent", value: undefined },
  { key: "t0", value: 1_000 },
  { key: "t1", value: 2_000 },
  { key: "t2", value: 3_000 },
];

interface SnapshotEntry {
  readonly label: string;
  readonly snapshot: IncarnationSnapshot;
}

const snapshots: ReadonlyArray<SnapshotEntry> = ids.flatMap((id) =>
  counts.flatMap((count) =>
    times.map((time) => ({
      label: `id=${id.key} count=${count.key} time=${time.key}`,
      snapshot: {
        ...(id.value === undefined ? {} : { containerId: id.value }),
        ...(count.value === undefined ? {} : { restartCount: count.value }),
        ...(time.value === undefined ? {} : { startedAtMillis: time.value }),
      },
    })),
  ),
);

const sameDefinedId = (before: IncarnationSnapshot, after: IncarnationSnapshot): boolean =>
  before.containerId !== undefined &&
  after.containerId !== undefined &&
  before.containerId === after.containerId;

const countEvidence = (
  before: IncarnationSnapshot,
  after: IncarnationSnapshot,
): "higher" | "lower" | "equal" | "missing" => {
  if (before.restartCount === undefined || after.restartCount === undefined) return "missing";
  if (after.restartCount > before.restartCount) return "higher";
  if (after.restartCount < before.restartCount) return "lower";
  return "equal";
};

/** Properties that must hold for every pair without restating the classification branches. */
const invariantViolations = (before: SnapshotEntry, after: SnapshotEntry): ReadonlyArray<string> => {
  const a = before.snapshot;
  const b = after.snapshot;
  const verdict = compareIncarnations(a, b);
  const reverse = compareIncarnations(b, a);
  const confirmed = confirmSameIncarnation(a, b);
  const reverseConfirmed = confirmSameIncarnation(b, a);
  const violations: string[] = [];
  const fail = (detail: string) => violations.push(`${before.label} -> ${after.label}: ${detail}`);

  if (verdict === "restarted" && !sameDefinedId(a, b))
    fail("restarted requires both container IDs defined and equal");
  if (
    a.containerId !== undefined &&
    b.containerId !== undefined &&
    a.containerId !== b.containerId &&
    verdict !== "different"
  )
    fail("different container IDs must compare different");
  if ((a.containerId === undefined) !== (b.containerId === undefined) && verdict !== "different")
    fail("one missing container ID must compare different");
  if (a.containerId === undefined && b.containerId === undefined) {
    if (verdict === "restarted") fail("missing container IDs on both sides can never prove a restart");
    const timesSame =
      (a.startedAtMillis === undefined && b.startedAtMillis === undefined) ||
      (a.startedAtMillis !== undefined &&
        b.startedAtMillis !== undefined &&
        a.startedAtMillis === b.startedAtMillis);
    if (timesSame && verdict !== "same") fail("missing IDs with matching start times compare same");
    if (!timesSame && verdict !== "different")
      fail("missing IDs with different start evidence compare different");
  }
  if (before.label === after.label && (verdict !== "same" || !confirmed))
    fail("an observation compared with itself is the same incarnation");

  if ((verdict === "same") !== (reverse === "same")) fail("same classification is symmetric");
  if (verdict === "restarted" && reverse === "restarted")
    fail("a pair cannot prove a restart in both directions");
  if (
    a.startedAtMillis !== undefined &&
    b.startedAtMillis !== undefined &&
    a.startedAtMillis > b.startedAtMillis &&
    verdict !== "different"
  )
    fail("an older start time can never be the same or a restart");

  if (sameDefinedId(a, b)) {
    const timeNewer =
      a.startedAtMillis !== undefined &&
      b.startedAtMillis !== undefined &&
      b.startedAtMillis > a.startedAtMillis;
    const timeSame =
      (a.startedAtMillis === undefined && b.startedAtMillis === undefined) ||
      (a.startedAtMillis !== undefined &&
        b.startedAtMillis !== undefined &&
        a.startedAtMillis === b.startedAtMillis);
    const timeMissing = (a.startedAtMillis === undefined) !== (b.startedAtMillis === undefined);
    if (timeNewer && verdict !== "restarted") fail("a newer start time must prove a restart");
    if (timeNewer && confirmSameIncarnation(a, b)) fail("a newer start time cannot confirm same");
    if (timeSame && countEvidence(a, b) === "higher" && verdict !== "restarted")
      fail("a higher restart count at the same start time must prove a restart");
    if (timeSame && countEvidence(a, b) === "lower" && verdict !== "different")
      fail("a lower restart count at the same start time cannot be the same");
    if (timeSame && countEvidence(a, b) === "equal" && verdict !== "same")
      fail("equal restart counts at the same start time must compare same");
    if (timeMissing) {
      const expected = countEvidence(a, b) === "higher" ? "restarted" : "different";
      if (verdict !== expected) fail(`one missing start time must compare ${expected}`);
    }
    if (
      a.startedAtMillis !== undefined &&
      b.startedAtMillis !== undefined &&
      a.startedAtMillis === b.startedAtMillis
    ) {
      // Count evidence cannot overturn equal start times when it is absent on one side.
      if (countEvidence(a, b) === "missing" && verdict !== "same")
        fail("an unproven count difference at an equal start time compares same");
    }
  }

  const countsConfirmable =
    (a.restartCount === undefined && b.restartCount === undefined) ||
    (a.restartCount !== undefined && b.restartCount !== undefined && a.restartCount === b.restartCount);
  if (confirmed !== (verdict === "same" && countsConfirmable))
    fail("confirmation requires compare=same and compatible restart-count evidence");
  if (confirmed && verdict !== "same") fail("confirmation implies compare=same");
  if (confirmed !== reverseConfirmed) fail("confirmation is symmetric");
  if (countEvidence(a, b) === "higher" || countEvidence(a, b) === "lower") {
    if (confirmed) fail("different restart counts cannot confirm the same incarnation");
  }
  return violations;
};

const pairs = snapshots.flatMap((before) =>
  snapshots.map((after) => ({ label: `${before.label} -> ${after.label}`, before, after })),
);

test.each(pairs)("holds incarnation invariants: $label", ({ before, after }) => {
  expect(invariantViolations(before, after)).toEqual([]);
});

test("enumerates the complete incarnation snapshot matrix", () => {
  expect(snapshots).toHaveLength(ids.length * counts.length * times.length);
  expect(pairs).toHaveLength(snapshots.length ** 2);
});
