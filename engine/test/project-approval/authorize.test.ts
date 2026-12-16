import { expect, test } from "bun:test";
import { InteractionService } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import {
  ReserveProjectApprovalPrompt,
  confirmProjectHostApproval,
  requireProjectApproval,
} from "../../src/project-approval/authorize.ts";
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

test("a later phase reports unapproved access without opening another native prompt", async () => {
  const phaseTwo = { ...first, scope: "script", digest: coveredContentDigest("script", "other") };
  let asked = false;
  let confirmations = 0;
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeHostApprovalStore(makeTestStateStore().service);
      yield* requireProjectApproval(
        store,
        { ...first, verifyUnchanged: Effect.void },
        confirmProjectHostApproval,
      );
      const error = yield* Effect.flip(
        requireProjectApproval(
          store,
          { ...phaseTwo, verifyUnchanged: Effect.void },
          confirmProjectHostApproval,
        ),
      );
      expect(error._tag).toBe("HostApprovalRequiredError");
      expect(yield* store.has(first)).toBe(true);
      expect(yield* store.has(phaseTwo)).toBe(false);
    }).pipe(
      Effect.provideService(ReserveProjectApprovalPrompt, () => {
        if (asked) return false;
        asked = true;
        return true;
      }),
      Effect.provideService(InteractionService, {
        id: "test",
        isInteractive: Effect.succeed(true),
        prompt: () => Effect.die("unexpected prompt"),
        promptAll: () => Effect.die("unexpected prompt"),
        select: () => Effect.die("unexpected selection"),
        secret: () => Effect.die("unexpected credential prompt"),
        confirm: ({ default: defaultAnswer }) =>
          Effect.sync(() => {
            expect(defaultAnswer).toBe(false);
            confirmations++;
            return true;
          }),
      }),
    ),
  );
  expect(confirmations).toBe(1);
});
