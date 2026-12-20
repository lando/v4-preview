import { expect, test } from "bun:test";
import { type IncarnationSnapshot, compareIncarnations, confirmSameIncarnation } from "../src/incarnation.ts";

const snapshot = (overrides: Partial<IncarnationSnapshot> = {}): IncarnationSnapshot => ({
  containerId: "container",
  restartCount: 0,
  startedAtMillis: 1_000,
  ...overrides,
});

test.each([
  { label: "identical observation", before: snapshot(), after: snapshot(), expected: "same" },
  {
    label: "restart count jump with unchanged start time",
    before: snapshot(),
    after: snapshot({ restartCount: 1 }),
    expected: "restarted",
  },
  {
    label: "restart count jump without a start time on either side",
    before: { containerId: "container", restartCount: 0 },
    after: { containerId: "container", restartCount: 1 },
    expected: "restarted",
  },
  {
    label: "restart count jump with a start time on only one side",
    before: { containerId: "container", restartCount: 0, startedAtMillis: 1_000 },
    after: { containerId: "container", restartCount: 1 },
    expected: "restarted",
  },
  {
    label: "newer start time with the same restart count",
    before: snapshot(),
    after: snapshot({ startedAtMillis: 1_001 }),
    expected: "restarted",
  },
  {
    label: "newer start time and restart count",
    before: snapshot(),
    after: snapshot({ restartCount: 2, startedAtMillis: 2_000 }),
    expected: "restarted",
  },
  {
    label: "newer start time with a reset restart count",
    before: snapshot({ restartCount: 2 }),
    after: snapshot({ restartCount: 0, startedAtMillis: 2_000 }),
    expected: "restarted",
  },
  {
    label: "replaced container",
    before: snapshot(),
    after: snapshot({ containerId: "replacement" }),
    expected: "different",
  },
  {
    label: "missing container identity before",
    before: { restartCount: 0, startedAtMillis: 1_000 },
    after: snapshot(),
    expected: "different",
  },
  {
    label: "missing container identity after",
    before: snapshot(),
    after: { restartCount: 1, startedAtMillis: 2_000 },
    expected: "different",
  },
  {
    label: "one-sided container identity with a higher restart count",
    before: { restartCount: 0, startedAtMillis: 1_000 },
    after: snapshot({ restartCount: 1 }),
    expected: "different",
  },
  {
    label: "missing container identities on both sides with matching start time",
    before: { restartCount: 0, startedAtMillis: 1_000 },
    after: { restartCount: 1, startedAtMillis: 1_000 },
    expected: "same",
  },
  {
    label: "missing container identities on both sides with both start times absent",
    before: { restartCount: 0 },
    after: { restartCount: 1 },
    expected: "same",
  },
  {
    label: "missing container identities on both sides with a newer start time",
    before: { restartCount: 0, startedAtMillis: 1_000 },
    after: { restartCount: 1, startedAtMillis: 2_000 },
    expected: "different",
  },
  {
    label: "older start time",
    before: snapshot(),
    after: snapshot({ startedAtMillis: 900 }),
    expected: "different",
  },
  {
    label: "older start time with a higher restart count",
    before: snapshot(),
    after: snapshot({ restartCount: 1, startedAtMillis: 900 }),
    expected: "different",
  },
  {
    label: "reset restart count without a newer start time",
    before: snapshot({ restartCount: 2 }),
    after: snapshot({ restartCount: 0 }),
    expected: "different",
  },
  {
    label: "one start time missing with equal restart counts",
    before: { containerId: "container", restartCount: 0, startedAtMillis: 1_000 },
    after: { containerId: "container", restartCount: 0 },
    expected: "different",
  },
] as const)("classifies incarnation identity: $label", ({ before, after, expected }) => {
  expect(compareIncarnations(before, after)).toBe(expected);
});

const withoutRestartCount = (overrides: Partial<IncarnationSnapshot> = {}): IncarnationSnapshot => {
  const { restartCount: _restartCount, ...rest } = snapshot(overrides);
  return rest;
};

test.each([
  {
    label: "matching observations without restart counts",
    before: withoutRestartCount(),
    after: withoutRestartCount(),
    expected: true,
  },
  {
    label: "matching restart counts",
    before: snapshot({ restartCount: 1 }),
    after: snapshot({ restartCount: 1 }),
    expected: true,
  },
  {
    label: "restart count only on the terminal observation",
    before: withoutRestartCount(),
    after: snapshot({ restartCount: 1 }),
    expected: false,
  },
  {
    label: "restart count only on the current observation",
    before: snapshot({ restartCount: 1 }),
    after: withoutRestartCount(),
    expected: false,
  },
  {
    label: "different restart counts",
    before: snapshot({ restartCount: 1 }),
    after: snapshot({ restartCount: 2 }),
    expected: false,
  },
  {
    label: "different start times",
    before: snapshot({ startedAtMillis: 1_000 }),
    after: snapshot({ startedAtMillis: 2_000 }),
    expected: false,
  },
] as const)("confirms same diagnostic incarnation: $label", ({ before, after, expected }) => {
  expect(confirmSameIncarnation(before, after)).toBe(expected);
});
