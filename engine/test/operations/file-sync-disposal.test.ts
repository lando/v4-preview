import { expect, test } from "bun:test";
import { FileSyncStopError, ProviderInternalError } from "@lando/sdk/errors";
import type { FileSyncDisposalStep } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import { destroyApp } from "../../src/operations/destroy.ts";
import { prepareDestroyFileSync } from "../../src/operations/destroy-file-sync.ts";
import { recoveryHarness, target } from "./accelerated-start-recovery-support.ts";
import { disposalPhaseTracker } from "./file-sync-disposal-support.ts";

test.each([
  { phase: "absent", resumed: false, calls: ["targets"], failTargets: false },
  {
    phase: "active",
    resumed: false,
    calls: ["drain", "dispose", "targets", "completeDisposal"],
    failTargets: false,
  },
  {
    phase: "drained",
    resumed: false,
    calls: ["drain", "dispose", "targets", "completeDisposal"],
    failTargets: false,
  },
  {
    phase: "disposing",
    resumed: true,
    calls: ["dispose", "targets", "completeDisposal"],
    failTargets: false,
  },
  { phase: "completed", resumed: true, calls: [], failTargets: false },
  { phase: "drained", resumed: false, calls: ["drain", "dispose", "targets"], failTargets: true },
] as const)("destroy from $phase preserves cleanup ordering (target failure: $failTargets)", async (row) => {
  const disposal = disposalPhaseTracker(row.phase);
  const calls: string[] = [];
  const apply = (operation: FileSyncDisposalStep) =>
    Effect.gen(function* () {
      yield* disposal.apply(operation);
      calls.push(operation);
    });
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "preparing",
      engineOverrides: {
        appLifecycle: {
          disposalPhase: () => Effect.sync(disposal.phase),
          invalidateDrain: () => disposal.apply("invalidateDrain"),
          drain: () => apply("drain"),
          dispose: () => apply("dispose"),
          completeDisposal: () => apply("completeDisposal"),
        },
      },
      harnessOptions: {
        disposeFileSyncTargets: () =>
          Effect.suspend(() => {
            calls.push("targets");
            return row.failTargets
              ? Effect.fail(
                  new ProviderInternalError({
                    providerId: "test",
                    operation: "disposeFileSyncTargets",
                    message: "Target cleanup failed",
                    remediation: "Retry target cleanup.",
                  }),
                )
              : Effect.void;
          }),
      },
    }),
  );
  if (row.phase === "absent") harness.sessions.splice(0);
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const provider = yield* (yield* RuntimeProviderRegistry).select(target.plan);
      const prepared = yield* prepareDestroyFileSync(target, provider);
      expect(prepared.resumed).toBe(row.resumed);
      yield* prepared.dispose;
    }).pipe(Effect.provide(harness.layer)),
  );
  expect(Exit.isFailure(result)).toBe(row.failTargets);
  expect(calls).toEqual([...row.calls]);
  // The final flush needs running targets; a teardown past it must not prepare them again.
  expect(harness.calls.includes("prepare")).toBe(row.calls.some((call) => call === "drain"));
  expect(disposal.phase()).toBe(
    row.failTargets ? "disposing" : row.phase === "absent" ? "absent" : "completed",
  );
});

test.each([{ failForget: false }, { failForget: true }])(
  "a finished destroy drops the engine's completion receipt (forget failure: $failForget)",
  async ({ failForget }) => {
    const disposal = disposalPhaseTracker("active");
    const harness = await Effect.runPromise(
      recoveryHarness({
        appliedState: "unknown",
        engineOverrides: {
          appLifecycle: {
            disposalPhase: () => Effect.sync(disposal.phase),
            invalidateDrain: () => disposal.apply("invalidateDrain"),
            drain: () => disposal.apply("drain"),
            dispose: () => disposal.apply("dispose"),
            completeDisposal: () => disposal.apply("completeDisposal"),
            forgetDisposal: () =>
              failForget
                ? Effect.fail(
                    new FileSyncStopError({
                      engineId: "mutagen",
                      sessionRef: "app",
                      message: "The session record is locked.",
                      remediation: "Retry later.",
                    }),
                  )
                : disposal.apply("forgetDisposal"),
          },
        },
      }),
    );

    await Effect.runPromise(destroyApp({}, target).pipe(Effect.provide(harness.layer)));

    expect(disposal.phase()).toBe(failForget ? "completed" : "absent");
    expect(
      harness.events.flatMap((event) =>
        event._tag === "message.warn" ? [{ code: event.code, context: event.context }] : [],
      ),
    ).toEqual(failForget ? [{ code: "LANDO_APP_RECORD_NOT_REMOVED", context: { path: target.root } }] : []);
  },
);
