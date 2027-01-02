import { expect, test } from "bun:test";
import { basename } from "node:path";
import { appStorageActivationMember, withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  beginOrResumeAcceleratedStart,
  openJournal,
  readJournal,
} from "../../src/operations/accelerated-start-journal.ts";
import { pendingStartBucketSpec } from "../../src/operations/accelerated-start-record.ts";
import { startApp } from "../../src/operations/start.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { acceleratedPlan, app, recoveryHarness, target } from "./accelerated-start-recovery-support.ts";

test.each(["original", "replacement"] as const)(
  "interrupted first accelerated start only resumes on the original store (%s)",
  async (store) => {
    const original = podmanStorage("unix:///original.sock").identity;
    let connected = original;
    let failApply = true;
    let admissions = 0;
    const harness = await Effect.runPromise(
      recoveryHarness({
        phase: "absent",
        harnessOptions: {
          appliedPlans: [],
          providerOverrides: {
            readEngineIdentity: Effect.sync(() => connected),
            list: () => Effect.succeed([]),
            ...appStorageActivationMember((plan, body) =>
              Effect.suspend(() => {
                admissions += 1;
                return withTeardownStorage({ providerId: plan.provider, identity: connected }, body);
              }),
            ),
          },
          applyEffect: Effect.suspend(() =>
            failApply
              ? Effect.fail(
                  new ProviderUnavailableError({
                    providerId: acceleratedPlan.provider,
                    operation: "apply",
                    message: "Interrupted first apply.",
                    remediation: "Retry the start.",
                  }),
                )
              : Effect.succeed({ changed: true }),
          ),
        },
      }),
    );
    harness.sessions.splice(0);
    const launch = startApp({}, target).pipe(Effect.provide(harness.layer), Effect.result);
    const journal = readJournal(app).pipe(Effect.provide(harness.layer));
    expect(await Effect.runPromise(launch)).toMatchObject({ _tag: "Failure" });
    const first = await Effect.runPromise(journal);
    expect(first.pending?.phase).toBe("apply-intent");
    const refs = harness.sessions.map(({ ref }) => ref);
    expect(refs).toHaveLength(1);
    harness.calls.splice(0);
    harness.events.splice(0);
    connected =
      store === "original"
        ? podmanStorage("unix:///renamed.sock").identity
        : podmanStorage(original.endpoint, true).identity;
    failApply = false;

    const resumed = await Effect.runPromise(launch);

    if (store === "original") {
      expect(resumed).toMatchObject({ _tag: "Success" });
      expect(harness.calls).toEqual(["prepare", "invalidate", `flush:${refs[0]}`]);
      expect((await Effect.runPromise(journal)).pending).toBeNull();
    } else {
      expect(resumed).toMatchObject({ _tag: "Failure", failure: { _tag: "AppPlacementError" } });
      expect(harness.calls).toEqual([]);
      expect(harness.events.filter(({ _tag }) => _tag === "pre-init" || _tag === "pre-start")).toEqual([]);
      expect(await Effect.runPromise(journal)).toEqual(first);
    }
    expect(first.pending?.engineIdentity).toEqual(original);
    expect(harness.sessions.map(({ ref }) => ref)).toEqual(refs);
    expect(admissions).toBe(1);
  },
);

test("a bound journal cannot be resumed or advanced after the storage fingerprint changes", async () => {
  const harness = await Effect.runPromise(recoveryHarness({ phase: "absent" }));
  const original = podmanStorage("unix:///podman.sock").identity;
  const replacement = podmanStorage(original.endpoint, true).identity;
  const results = await Effect.runPromise(
    Effect.gen(function* () {
      const start = beginOrResumeAcceleratedStart(acceleratedPlan, app);
      const providerId = acceleratedPlan.provider;
      const attempt = yield* withTeardownStorage({ providerId, identity: original }, start);
      const rebind = yield* withTeardownStorage({ providerId, identity: replacement }, start).pipe(
        Effect.result,
      );
      const bucket = yield* openJournal(app);
      const intact = yield* bucket.get;
      yield* bucket.set({ ...attempt.record, engineIdentity: replacement });
      const advance = yield* attempt.advance("record-sessions").pipe(Effect.result);
      const after = yield* bucket.get;
      return { rebind, intact, advance, after };
    }).pipe(Effect.provide(harness.layer)),
  );
  expect(results.rebind).toMatchObject({ _tag: "Failure", failure: { _tag: "FileSyncStartError" } });
  expect(results.intact).toMatchObject({ engineIdentity: original, phase: "preparing" });
  expect(results.advance).toMatchObject({ _tag: "Failure", failure: { _tag: "FileSyncStartError" } });
  expect(results.after).toMatchObject({ engineIdentity: replacement, phase: "preparing" });
});

test("a reader that only supports v3 refuses the v4 journal envelope", async () => {
  const harness = await Effect.runPromise(recoveryHarness({ phase: "preparing" }));
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const { path } = yield* openJournal(app);
      const stateStore = yield* StateStore;
      const old = yield* stateStore.open({ ...pendingStartBucketSpec(basename(path)), version: 3 });
      return yield* old.get.pipe(Effect.result);
    }).pipe(Effect.provide(harness.layer)),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { reason: "newer-version", storedVersion: 4, supportedVersion: 3 },
  });
});
