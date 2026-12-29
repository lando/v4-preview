import { expect, spyOn, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect, Exit, Stream } from "effect";
import { createAppCheckpoint, restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { sqlParticipant } from "../../src/operations/checkpoint-stores.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { beta, storeB } from "./checkpoint-plan-fixture.ts";

test("a stopped server with no image series cannot publish a disk-only checkpoint", () =>
  withApp(async ({ faults, provide, list, runtimes, snapshots, stop }) => {
    await stop(beta);
    faults.denySuspend = true;
    const before = await runtimes();
    const outcome = await Effect.runPromise(provide(createAppCheckpoint()).pipe(Effect.result));
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "AppCheckpointConflictError",
        cause: { _tag: "SqlRecoveryUnavailableError", service: beta },
        remediation: expect.stringContaining("lando start"),
      },
    });
    expect(await snapshots()).toEqual([]);
    expect(await list()).toEqual({ checkpoints: [] });
    expect(await runtimes()).toEqual(before);
  }, "postgres-unstamped"));

test("restore refuses an unusable disk-only undo point before replacing any store", () =>
  withApp(async ({ capture, faults, list, provide, runtimes, snapshots, stop }) => {
    const source = await capture();
    await stop(beta);
    faults.denySuspend = true;
    const before = await runtimes();
    const members = await snapshots();
    const result = await Effect.runPromiseExit(provide(restoreAppCheckpoint({ reference: source.id })));
    if (!Exit.isFailure(result)) throw new Error("Restore published an unusable recovery checkpoint.");
    expect(failureOutcomeFromCause(result.cause)).toMatchObject({
      error: {
        _tag: "AppCheckpointRestoreError",
        reason: "restore-preparation",
        remediation: expect.stringContaining("lando start"),
        cause: { cause: { _tag: "SqlRecoveryUnavailableError", service: beta } },
      },
      failureContext: { restored: [] },
    });
    expect(await snapshots()).toEqual(members);
    expect((await list()).checkpoints.map(({ id }) => id)).toEqual([source.id]);
    expect(await runtimes()).toEqual(before);
  }, "postgres-unstamped"));

test("a disk record from another series cannot become a recovery checkpoint", () =>
  withApp(async ({ capture, faults, provide, runtimes, snapshots, stop }) => {
    const source = await capture();
    await stop(beta);
    faults.databaseRecord = "15";
    const before = await runtimes();
    const members = await snapshots();
    const outcome = await Effect.runPromise(
      provide(restoreAppCheckpoint({ reference: source.id })).pipe(Effect.result),
    );
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: {
        reason: "restore-preparation",
        cause: { cause: { _tag: "SqlRecoveryUnavailableError", service: beta } },
      },
    });
    expect(await snapshots()).toEqual(members);
    expect(await runtimes()).toEqual(before);
  }, "postgres"));

test("without an image series, a running server must match both the observed version and the image", () =>
  withApp(async ({ capture, faults, provide }) => {
    const checkpoint = await capture();
    for (const [version, image] of [
      ["16.7", "fixture-image"],
      [undefined, "fixture-image"],
      ["16.4", "other-image"],
    ] as const) {
      faults.databaseVersion = version;
      faults.databaseImage = image;
      const outcome = await Effect.runPromise(
        provide(restoreAppCheckpoint({ reference: checkpoint.id, noSnapshot: true })).pipe(Effect.result),
      );
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "SqlRecoveryUnavailableError", service: beta },
      });
    }
    faults.databaseVersion = "16.4";
    faults.databaseImage = "fixture-image";
    const result = await Effect.runPromise(provide(restoreAppCheckpoint({ reference: checkpoint.id })));
    expect(result.restored).toContain(storeB);
    expect(result.recovery).toBeDefined();
  }, "postgres-unstamped"));

test.each([
  { noSnapshot: false, version: "11.4.5-MariaDB", image: "older-image" },
  { noSnapshot: true, version: "11.4.5-MariaDB", image: "older-image" },
  { noSnapshot: true, version: "11.4.5-MariaDB", image: "fixture-image" },
  { noSnapshot: true, version: "11.3.7-MariaDB", image: "other-series" },
  { noSnapshot: true, version: "11.4.6-MySQL", image: "wrong-family" },
])(
  "MariaDB $version ($image) refuses the checkpoint before suspension (noSnapshot: $noSnapshot)",
  ({ noSnapshot, version, image }) =>
    withApp(async ({ capture, faults, provide, runtimes, snapshots }) => {
      const checkpoint = await capture();
      const before = await runtimes();
      const members = await snapshots();
      faults.databaseImage = image;
      faults.databaseVersion = version;
      faults.denySuspend = true;

      const outcome = await Effect.runPromise(
        provide(restoreAppCheckpoint({ reference: checkpoint.id, noSnapshot })).pipe(Effect.result),
      );
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "SqlRecoveryUnavailableError", service: beta },
      });
      expect(await snapshots()).toEqual(members);
      expect(await runtimes()).toEqual(before);
    }, "mariadb"),
);

test.each([
  { state: "running", replace: true, older: true, noSnapshot: true },
  { state: "running", replace: true, older: false, noSnapshot: true },
  { state: "running", replace: false, older: true, noSnapshot: true },
  { state: "idle", replace: false, older: false, noSnapshot: true },
  { state: "absent", replace: false, older: false, noSnapshot: true },
  { state: "running", replace: true, older: true, noSnapshot: false },
])(
  "restore refuses MariaDB drift after $state admission (replace: $replace, older: $older, noSnapshot: $noSnapshot)",
  ({ state, replace, older, noSnapshot }) =>
    withApp(async ({ applied, capture, faults, provider, provide, snapshots, stop }) => {
      const checkpoint = await capture();
      const members = await snapshots();
      if (state !== "running") await stop(beta, state === "idle" ? "stop" : "remove");
      const participant = await Effect.runPromise(sqlParticipant());
      const validate = participant.validate;
      const drift = Effect.promise(async () => {
        if (replace) await stop(beta, "remove");
        if (older) {
          faults.databaseImage = "older-image";
          faults.databaseVersion = "11.4.5-MariaDB";
        }
        await Effect.runPromise(
          Effect.scoped(provider.apply(makeAppPlanFixture(applied), { reconcile: false })),
        );
      });
      const admission = spyOn(participant, "validate").mockImplementationOnce((input) =>
        validate(input).pipe(Effect.tap(() => drift)),
      );
      const query = spyOn(provider, "execStream");
      const suspend = spyOn(provider, "suspend");
      const resume = spyOn(provider, "resume");
      const write = spyOn(provider, "importVolume");
      try {
        const restore = restoreAppCheckpoint({ reference: checkpoint.id, services: [beta], noSnapshot });
        const outcome = await Effect.runPromise(provide(restore).pipe(Effect.result));
        expect(suspend).not.toHaveBeenCalled();
        expect(resume).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "AppCheckpointRestoreError",
            reason: "restore-preparation",
            cause: { _tag: "AppCheckpointConflictError", reason: "holder-not-quiet" },
          },
        });
        expect(query).toHaveBeenCalledTimes(state === "running" ? 1 : 0);
        expect(await snapshots()).toEqual(members);
      } finally {
        write.mockRestore();
        resume.mockRestore();
        suspend.mockRestore();
        query.mockRestore();
        admission.mockRestore();
      }
    }, "mariadb"),
);

test("a failed MariaDB admission query cannot turn into an unchecked older patch during recovery", () =>
  withApp(async ({ capture, faults, provider, provide, runtimes, snapshots }) => {
    const checkpoint = await capture();
    const before = await runtimes();
    const members = await snapshots();
    faults.databaseImage = "older-image";
    faults.databaseVersion = "11.4.5-MariaDB";
    faults.databaseRecord = "";
    const query = spyOn(provider, "execStream").mockImplementationOnce(() => Stream.make({ exitCode: 1 }));
    try {
      const outcome = await Effect.runPromise(
        provide(restoreAppCheckpoint({ reference: checkpoint.id })).pipe(Effect.result),
      );
      expect(await runtimes()).toEqual(before);
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: {
          reason: "restore-preparation",
          cause: { cause: { _tag: "SqlRecoveryUnavailableError", service: beta } },
        },
      });
      expect(await snapshots()).toEqual(members);
    } finally {
      query.mockRestore();
    }
  }, "mariadb"));

test.each([
  ["postgres", "16.7"],
  ["mariadb", "11.4.7-MariaDB"],
] as const)(
  "the %s recovery checkpoint records the running patch, not the source snapshot or disk series",
  (family, version) =>
    withApp(async ({ capture, faults, provide, runtimes, snapshots }) => {
      const checkpoint = await capture();
      faults.databaseVersion = version;
      faults.databaseImage = "updated-image";
      const before = await runtimes();

      const result = await Effect.runPromise(provide(restoreAppCheckpoint({ reference: checkpoint.id })));
      const undo = result.recovery?.members.find(({ store }) => store === storeB);
      const catalog = await snapshots();
      const source = checkpoint.members.find(({ store }) => store === storeB);
      expect(catalog.find(({ id }) => id === source?.handle.id)?.metadata?.recoveryReason).toBe("manual");
      expect(catalog.find(({ id }) => id === undo?.handle.id)?.metadata).toMatchObject({
        family,
        version,
        imageIdentity: "updated-image",
        recoveryReason: "restore",
      });
      expect(await runtimes()).toEqual(before);
    }, family),
);

test.each(["stopped", "empty response", "query failure"])(
  "the verified disk record allows recovery and undo (%s)",
  (state) =>
    withApp(async ({ capture, faults, provide, runtimes, snapshots, stop }) => {
      const checkpoint = await capture();
      if (state === "stopped") await stop(beta);
      else faults.databaseVersion = state === "empty response" ? "" : undefined;
      const before = await runtimes();

      const result = await Effect.runPromise(provide(restoreAppCheckpoint({ reference: checkpoint.id })));
      if (result.recovery === undefined) throw new Error("Restore did not create an undo checkpoint.");
      const undo = result.recovery.members.find(({ store }) => store === storeB);
      const metadata = (await snapshots()).find(({ id }) => id === undo?.handle.id)?.metadata;
      expect(metadata?.dataVersion).toEqual({ label: "PostgreSQL", source: "record", series: "16" });
      expect(metadata?.recoveryReason).toBe("restore");
      expect(metadata?.version).toBeUndefined();
      const reverted = await Effect.runPromise(
        provide(restoreAppCheckpoint({ reference: result.recovery.id, noSnapshot: true })),
      );
      expect(reverted.restored).toContain(storeB);
      expect(await runtimes()).toEqual(before);
    }, "postgres"),
);
