import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { makeLandoPaths, privateMountsContainerDir, privateMountsOwnerDir } from "@lando/paths";
import { failureOutcomeFromCause, orDieWithRole } from "@lando/sdk/command-result";
import {
  EventError,
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  LandofileValidationError,
  ProviderUnavailableError,
  ScratchAppError,
} from "@lando/sdk/errors";
import { planAppIdentity } from "@lando/sdk/schema";
import { type ScratchAcquireInput, ScratchAppService } from "@lando/sdk/services";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { compensateFailure } from "../../src/lifecycle/failure-compensation.ts";
import { withStartupFixture } from "./startup-fixture.ts";

const acquire = (keepOnFailure = false) =>
  Effect.flatMap(ScratchAppService, (scratch) =>
    scratch.acquire({ source: { kind: "fork" }, isolate: "cwd", detached: false, keepOnFailure }),
  );

const planningFailure = new LandofileValidationError({
  file: ".lando.yml",
  message: "Invalid route plan",
  remediation: "Correct the route configuration.",
  issues: [],
});

test.each([
  { isolate: "none" },
  { isolate: null },
  { isolate: 1 },
  { cwdMountTarget: "" },
  { cwdMountTarget: "relative" },
  { cwdMountTarget: null },
  { cwdMountTarget: 1 },
  { cwdMountTarget: { target: "/work" } },
  { mountCwd: { target: "/work" } },
])("SDK acquire rejects malformed options %j before registering a scratch", async (options) => {
  const input: ScratchAcquireInput = { source: { kind: "fork" }, detached: true, isolate: "cwd" };
  const widened = Object.assign(input, options);
  await withStartupFixture({}, async ({ layer, entries }) => {
    const result = await Effect.runPromise(
      Effect.flatMap(ScratchAppService, (scratch) => scratch.acquire(widened)).pipe(
        Effect.scoped,
        Effect.result,
        Effect.provide(layer),
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ScratchAppError", operation: "acquire" },
    });
    expect(entries.size).toBe(0);
  });
});

test("interruption during scratch planning reaps the registered instance", async () => {
  const planning = Deferred.makeUnsafe<void>();
  await withStartupFixture(
    {},
    async ({ layer, entries, root }) => {
      const fiber = Effect.runFork(acquire().pipe(Effect.scoped, Effect.provide(layer)));
      const id = await Effect.runPromise(Deferred.await(planning)).then(() => entries.keys().next().value);
      const exit = await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      if (id === undefined) throw new TypeError("Planning should begin after registration");
      expect(entries.has(id)).toBe(false);
      expect(existsSync(join(root, "scratch", id))).toBe(false);
    },
    { planScratch: Deferred.succeed(planning, undefined).pipe(Effect.andThen(Effect.never)) },
  );
});

test("early cleanup failure is an additional error, not the primary planning error", async () => {
  const cleanupFailure = new EventError({
    event: "pre-scratch-destroy",
    message: "Subscriber rejected removal",
    remediation: "Repair the scratch destroy subscriber.",
  });
  await withStartupFixture(
    {},
    async ({ layer, entries, root }) => {
      const exit = await Effect.runPromiseExit(acquire().pipe(Effect.scoped, Effect.provide(layer)));
      const id = entries.keys().next().value;
      if (id === undefined) throw new TypeError("Expected the unreaped registration");
      const outcome = Exit.isFailure(exit) ? failureOutcomeFromCause(exit.cause) : undefined;
      expect(outcome).toMatchObject({
        error: { _tag: "ScratchAppError", operation: "start", cause: planningFailure },
        additionalErrors: [
          {
            role: "cleanup",
            error: {
              _tag: "ScratchAppError",
              operation: "cleanup",
              scratchId: id,
              remediation: expect.stringContaining(`lando scratch:destroy ${id}`),
            },
          },
        ],
      });
      if (!(outcome?.error instanceof ScratchAppError)) throw new TypeError("Expected ScratchAppError");
      expect(outcome.error.scratchId).toBeUndefined();
      expect(existsSync(join(root, "scratch", id))).toBe(true);
    },
    { planScratch: Effect.fail(planningFailure), eventFailure: cleanupFailure },
  );
});

test("keep-on-failure puts the scratch id on the primary error and skips reap", async () => {
  await withStartupFixture(
    {},
    async ({ layer, entries, root }) => {
      const exit = await Effect.runPromiseExit(acquire(true).pipe(Effect.scoped, Effect.provide(layer)));
      const id = entries.keys().next().value;
      if (id === undefined) throw new TypeError("Expected the retained registration");
      expect(Exit.isFailure(exit) ? failureOutcomeFromCause(exit.cause) : undefined).toMatchObject({
        error: { _tag: "ScratchAppError", operation: "start", scratchId: id, cause: planningFailure },
        additionalErrors: [],
      });
      expect(existsSync(join(root, "scratch", id))).toBe(true);
    },
    { planScratch: Effect.fail(planningFailure) },
  );
});

test("acquisition rollback warns and keeps the scratch when a volume was replaced", async () => {
  const applyFailure = new ProviderUnavailableError({
    providerId: "lando",
    operation: "apply",
    message: "injected apply failure",
    remediation: "Retry after restoring the provider.",
  });
  await withStartupFixture(
    { apply: () => Effect.fail(applyFailure) },
    async ({ layer, entries, events, root }) => {
      const exit = await Effect.runPromiseExit(acquire().pipe(Effect.scoped, Effect.provide(layer)));
      const outcome = Exit.isFailure(exit) ? failureOutcomeFromCause(exit.cause) : undefined;
      expect(outcome).toMatchObject({
        error: { _tag: "ScratchAppError", operation: "start", cause: applyFailure },
      });
      const id = entries.keys().next().value;
      if (id === undefined) throw new TypeError("Expected the kept scratch registration");
      expect(events.filter((event) => event._tag === "message.warn")).toContainEqual(
        expect.objectContaining({
          code: "LANDO_SCRATCH_VOLUME_RETAINED",
          context: { scratch: id, volume: "data" },
          body: expect.stringContaining(id),
          remediation: expect.stringContaining(`lando scratch:destroy ${id}`),
        }),
      );
      expect(entries.has(id)).toBe(true);
      expect(existsSync(join(root, "scratch", id))).toBe(true);
    },
    { changedVolume: true },
  );
});

test("scope-close event failure warns with the scratch id after successful removal", async () => {
  await withStartupFixture(
    { exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }) },
    async ({ layer, entries, events, root }) => {
      const handle = await Effect.runPromise(acquire().pipe(Effect.scoped, Effect.provide(layer)));
      expect(events.filter((event) => event._tag === "message.warn")).toContainEqual(
        expect.objectContaining({
          code: "LANDO_SCRATCH_CLEANUP_FAILED",
          context: { scratch: handle.id },
          body: `Automatic cleanup for scratch app ${handle.id} reported a failure.`,
          remediation: expect.stringContaining(`lando scratch:destroy ${handle.id}`),
        }),
      );
      expect(entries.has(handle.id)).toBe(false);
      expect(existsSync(join(root, "scratch", handle.id))).toBe(false);
    },
    {
      eventFailure: new EventError({
        event: "post-scratch-destroy",
        message: "Subscriber rejected the removal notification",
        remediation: "Repair the scratch destroy subscriber.",
      }),
    },
  );
});

test("failed scratch acquisition removes private mounts published during start", async () => {
  let ownerKey: string | undefined;
  await withStartupFixture(
    {
      apply: (appliedPlan) =>
        Effect.gen(function* () {
          const userDataRoot = makeLandoPaths().roots.userDataRoot;
          ownerKey = planAppIdentity(appliedPlan).ownerKey;
          const copy = join(privateMountsContainerDir(userDataRoot, ownerKey, "lando", "web"), "copy-c");
          yield* Effect.promise(() => Bun.write(copy, "failed-scratch-secret"));
          return yield* Effect.fail(
            new ProviderUnavailableError({
              providerId: "lando",
              operation: "apply",
              message: "Simulated start failure.",
              remediation: "Retry.",
            }),
          );
        }),
    },
    async ({ layer, root }) => {
      const result = await Effect.runPromise(
        acquire().pipe(Effect.scoped, Effect.result, Effect.provide(layer)),
      );
      expect(result._tag).toBe("Failure");
      expect(ownerKey).toBeDefined();
      expect(existsSync(privateMountsOwnerDir(root, ownerKey ?? ""))).toBe(false);
    },
  );
});

test.each(["plain", "release defect", "typed cleanup"] as const)(
  "a denied apply (%s) preserves its errors and reaps the instance even with keepOnFailure",
  async (mode) => {
    const denial = new ExecutionPolicyError({ message: "Denied.", remediation: "Check policy." });
    const release = new Error("Apply release failed.");
    const closed = new ExecutionSessionClosedError({ message: "Closed.", remediation: "Open a session." });
    const fail = Effect.fail(denial);
    const apply = {
      plain: fail,
      "release defect": Effect.scoped(
        Effect.acquireRelease(Effect.void, () => Effect.fail(release).pipe(orDieWithRole("cleanup"))).pipe(
          Effect.andThen(fail),
        ),
      ),
      "typed cleanup": compensateFailure(fail, Effect.fail(closed), "cleanup"),
    }[mode];
    await withStartupFixture(
      { apply: () => apply },
      async ({ layer, entries, events, root, readMarker, destroyed }) => {
        const exit = await Effect.runPromiseExit(acquire(true).pipe(Effect.scoped, Effect.provide(layer)));
        if (Exit.isSuccess(exit)) throw new TypeError("Expected apply denial");
        expect(await Effect.runPromise(readMarker)).toBeDefined();
        expect(entries.size).toBe(0);
        expect(destroyed).toHaveLength(1);
        const [id] = destroyed;
        if (id === undefined) throw new TypeError("Expected scratch cleanup");
        expect(events.find((event) => event._tag === "pre-scratch-start")).toMatchObject({ app: { id } });
        expect(existsSync(join(root, "scratch", id))).toBe(false);
        expect(events.find((event) => event._tag === "post-scratch-destroy")).toMatchObject({
          reason: "acquire-failure",
          app: { id },
        });
        const outcome = failureOutcomeFromCause(exit.cause);
        expect(outcome.error).toBe(denial);
        expect(outcome.additionalErrors.map(({ role }) => role)).toEqual(mode === "plain" ? [] : ["cleanup"]);
        if (mode !== "plain")
          expect(outcome.additionalErrors[0]?.error).toBe(mode === "release defect" ? release : closed);
      },
      { strictStorage: true },
    );
  },
);
