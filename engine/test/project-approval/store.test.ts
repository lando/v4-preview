import { expect, test } from "bun:test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import { coveredContentDigest, makeHostApprovalStore } from "../../src/project-approval/store.ts";

test("covered content identity includes its domain and selected dependency content", () => {
  const input = { layer: "root", dependencies: [["config.ts", "first"]] };
  const digest = coveredContentDigest("typescript", input);
  expect(coveredContentDigest("typescript", { dependencies: input.dependencies, layer: "root" })).toBe(
    digest,
  );
  expect(coveredContentDigest("runtime", input)).not.toBe(digest);
  expect(coveredContentDigest("typescript", { ...input, dependencies: [["config.ts", "second"]] })).not.toBe(
    digest,
  );
});

test("approval matches the canonical root and current digest, and revoke leaves other projects alone", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(makeTestStateStore().service);
      const first = {
        canonicalRoot: "/first",
        scope: "runtime",
        digest: coveredContentDigest("runtime", "first"),
      };
      const other = { ...first, canonicalRoot: "/other" };
      const source = { ...first, scope: "typescript" };
      const updated = { ...first, digest: coveredContentDigest("runtime", "updated") };
      expect(yield* store.has(first)).toBe(false);
      yield* store.approve(first);
      expect(yield* store.has(first)).toBe(true);
      expect(yield* store.has(other)).toBe(false);
      expect(yield* store.has(updated)).toBe(false);
      yield* store.approve(other);
      yield* store.approve(source);
      yield* store.approve(updated);
      expect(yield* store.has(first)).toBe(false);
      expect(yield* store.has(updated)).toBe(true);
      expect(yield* store.has(source)).toBe(true);
      yield* store.revoke(first.canonicalRoot);
      expect(yield* store.has(updated)).toBe(false);
      expect(yield* store.has(source)).toBe(false);
      expect(yield* store.has(other)).toBe(true);
    }),
  );
});
