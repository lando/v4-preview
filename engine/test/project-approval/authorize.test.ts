import { expect, test } from "bun:test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import { requireProjectApproval } from "../../src/project-approval/authorize.ts";
import { coveredContentDigest, makeHostApprovalStore } from "../../src/project-approval/store.ts";

const first = {
  canonicalRoot: "/example",
  scope: "typescript",
  digest: coveredContentDigest("typescript", "first"),
  items: [{ kind: "typescript", file: "/example/.lando.ts", path: [] }],
} as const;

test("a refusal lists locations and records no grant", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(makeTestStateStore().service);
      const error = yield* Effect.flip(
        requireProjectApproval(store, { ...first, verifyUnchanged: Effect.void }, () =>
          Effect.succeed(false),
        ),
      );
      expect(error._tag).toBe("HostApprovalRequiredError");
      if (error._tag === "HostApprovalRequiredError") expect(error.items).toEqual(first.items);
      expect(yield* store.has(first)).toBe(false);
    }),
  );
});

test("a stored grant still needs matching content and snapshot verification", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(makeTestStateStore().service);
      const changed = { ...first, digest: coveredContentDigest("typescript", "changed") };
      const rejected = yield* Effect.flip(
        requireProjectApproval(store, { ...first, verifyUnchanged: Effect.fail("stale") }, () =>
          Effect.succeed(true),
        ),
      );
      expect(rejected).toBe("stale");
      expect(yield* store.has(first)).toBe(false);
      yield* requireProjectApproval(store, { ...first, verifyUnchanged: Effect.void }, () =>
        Effect.succeed(true),
      );
      expect(yield* store.has(first)).toBe(true);
      const cached = yield* Effect.flip(
        requireProjectApproval(store, { ...first, verifyUnchanged: Effect.fail("stale again") }),
      );
      expect(cached).toBe("stale again");
      const newContent = yield* Effect.flip(
        requireProjectApproval(store, { ...changed, verifyUnchanged: Effect.void }),
      );
      expect(newContent._tag).toBe("HostApprovalRequiredError");
    }),
  );
});
