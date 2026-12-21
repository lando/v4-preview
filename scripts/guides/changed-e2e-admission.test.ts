import { expect, test } from "bun:test";
import type { AffectedGuide, AffectedScenarioVariant } from "./affected-guides.ts";
import { planChangedE2eAdmission } from "./changed-e2e-admission.ts";

const generated = (path: string) => `test/scenarios/generated/guides/${path}.test.ts`;
const fast = generated("extra/a-fast");
const second = generated("extra/b-second");
const slow = generated("extra/c-slow");
const nightlyOnly = generated("bun-shell-scripts/smoke-published-url");

const variant = (generatedFile: string, timeoutMs: number): AffectedScenarioVariant => ({
  scenarioId: "scenario",
  label: "",
  layer: "e2e",
  smoke: false,
  timeoutMs,
  generatedFile,
});

const guide = (variants: readonly AffectedScenarioVariant[]): AffectedGuide => ({
  guide: "docs/guides/extra.mdx",
  guideId: "extra",
  reasons: ["changed"],
  variants,
});

test("PR CI defers timeout and count-cap scenarios as cap deferrals", () => {
  const input = [
    guide([
      variant(fast, 600_000),
      variant(second, 600_000),
      variant(slow, 900_000),
      variant(nightlyOnly, 60_000),
    ]),
  ];

  const admission = planChangedE2eAdmission(input);
  expect(admission.run.map(({ file }) => file)).toEqual([fast, second]);
  expect(admission.deferred.get(fast)).toBeUndefined();
  expect(admission.deferred.get(slow)?.kind).toBe("cap");
  expect(admission.deferred.get(nightlyOnly)?.kind).toBe("nightly-only");
  expect(planChangedE2eAdmission(input, { includeDeferred: false })).toEqual(admission);

  const capped = planChangedE2eAdmission(input, { maxChangedE2e: 1 });
  expect(capped.run).toEqual([]);
  expect(capped.deferred.get(fast)).toMatchObject({ kind: "cap" });
  expect(capped.deferred.get(second)).toMatchObject({ kind: "cap" });
  expect(capped.deferred.get(fast)?.reason).toContain("exceed the PR cap of 1");
  expect(capped.deferred.get(slow)?.kind).toBe("cap");
  expect(capped.deferred.get(nightlyOnly)?.kind).toBe("nightly-only");
});

test("includeDeferred admits timeout and count-cap deferrals but keeps nightly-only deferrals", () => {
  const timeoutOnly = planChangedE2eAdmission(
    [guide([variant(slow, 1_800_000), variant(nightlyOnly, 60_000)])],
    { includeDeferred: true },
  );
  expect(timeoutOnly.run.map(({ file }) => file)).toEqual([slow]);
  expect([...timeoutOnly.deferred]).toEqual([
    [nightlyOnly, expect.objectContaining({ kind: "nightly-only" })],
  ]);

  const countCapped = planChangedE2eAdmission(
    [
      guide([
        variant(fast, 600_000),
        variant(second, 600_000),
        variant(slow, 900_000),
        variant(nightlyOnly, 60_000),
      ]),
    ],
    { includeDeferred: true, maxChangedE2e: 1 },
  );
  expect(countCapped.run.map(({ file }) => file)).toEqual([fast, second, slow]);
  expect([...countCapped.deferred.keys()]).toEqual([nightlyOnly]);
  expect(countCapped.deferred.get(nightlyOnly)?.kind).toBe("nightly-only");
});
