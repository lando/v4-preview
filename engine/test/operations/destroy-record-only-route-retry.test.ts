import { expect, test } from "bun:test";
import { withRouteRetryFixture } from "./destroy-route-retry-fixture.ts";

test.each([
  ["user", "foreign inventory"],
  ["user", "foreign applied"],
  ["global", "foreign applied"],
  ["global", "foreign inventory"],
  ["user", "mixed inventory"],
  ["global", "mixed inventory"],
  ["user", "mixed orphan"],
  ["global", "mixed orphan"],
  ["user", "mixed applied"],
  ["global", "mixed applied"],
] as const)(
  "%s %s: failed withdrawal retains evidence for the same scoped destroy to retry",
  (kind, evidence) =>
    withRouteRetryFixture({ kind, evidence }, async ({ run, holdings, routing, original, replacement }) => {
      const mixed = evidence.startsWith("mixed");
      expect(await run()).toMatchObject({ _tag: "Failure", failure: routing.failure });
      expect(await holdings()).toEqual({
        applied:
          evidence === "foreign applied"
            ? original.fingerprint
            : evidence === "mixed applied"
              ? replacement.fingerprint
              : undefined,
        orphan: evidence === "mixed orphan",
        engines: mixed
          ? [original.fingerprint, replacement.fingerprint].sort()
          : evidence === "foreign applied"
            ? []
            : [original.fingerprint],
      });
      expect(routing.snapshot().published).toBe(true);

      routing.repair();
      expect(await run()).toMatchObject({ _tag: "Success", success: { dataVolumesRemoved: false } });
      expect(await holdings()).toEqual({ applied: undefined, orphan: false, engines: [] });
      expect(routing.snapshot()).toEqual({ published: false, attempts: 2, reconciliations: mixed ? 1 : 0 });
    }),
);
