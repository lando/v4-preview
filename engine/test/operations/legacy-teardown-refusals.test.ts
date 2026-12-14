import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { LandofileValidationError } from "@lando/sdk/errors";
import { AbsolutePath, appIdentityKey } from "@lando/sdk/schema";
import { LandofileService, PathsService } from "@lando/sdk/services";
import { Effect } from "effect";
import { openJournal } from "../../src/operations/accelerated-start-journal.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { stopApp } from "../../src/operations/stop.ts";
import { divergentBatch, interruptManagedFileBatch } from "../services/interrupted-managed-file-batch.ts";
import { current, fixture, stale, target } from "./legacy-teardown-support.ts";

test("destroy confirmation refusal preserves every legacy realization and its volumes", async () => {
  const root = AbsolutePath.make(mkdtempSync(join(tmpdir(), "lando-legacy-refusal-")));
  const harness = fixture(root);
  const file = join(root, ".lando.yml");
  await Bun.write(file, "services: [invalid\n");
  const failure = new LandofileValidationError({
    file,
    message: "Invalid Landofile",
    remediation: "Restore the Landofile.",
    issues: [{ path: [], message: "Invalid services" }],
  });
  try {
    const result = await Effect.runPromise(
      destroyApp(
        { volumes: true },
        {
          ...target,
          root,
          plan: {
            ...target.plan,
            root,
            identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
          },
          app: { ...target.app, root },
        },
      ).pipe(
        Effect.provideService(LandofileService, { discover: Effect.fail(failure) }),
        Effect.provide(harness.layer),
        Effect.result,
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "LandofileEventsSkippedError" } });
    expect(harness.applied.map((plan) => plan.id)).toEqual([stale.id, current.id]);
    expect([...harness.containers]).toEqual([stale.id, current.id]);
    expect([...harness.volumes]).toEqual([stale.id, current.id]);
    expect(
      harness.events.filter((event) => event._tag === "pre-destroy" || event._tag === "post-destroy"),
    ).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});

test("destroy refuses a divergent transaction before retiring either name", async () => {
  const harness = fixture();
  const batch = await interruptManagedFileBatch({
    appRoot: current.root,
    dataRoot: harness.userDataRoot,
    diverge: true,
  });
  try {
    const result = await Effect.runPromise(
      destroyApp({}, target).pipe(
        Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
        Effect.provide(harness.layer),
        Effect.result,
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ManagedFileTransactionError", reason: "conflict", phase: "recover" },
    });
    expect(harness.applied.map((plan) => plan.id)).toEqual([stale.id, current.id]);
    expect([...harness.containers]).toEqual([stale.id, current.id]);
    expect(await Bun.file(batch.path).text()).toBe(divergentBatch);
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});

test("stop retires no name and leaves a divergent transaction pending", async () => {
  const harness = fixture();
  const batch = await interruptManagedFileBatch({
    appRoot: current.root,
    dataRoot: harness.userDataRoot,
    diverge: true,
  });
  try {
    const result = await Effect.runPromise(
      stopApp({}, target).pipe(
        Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
        Effect.provide(harness.layer),
      ),
    );
    expect(result.outcome).toBe("stopped");
    expect(harness.applied.map((plan) => plan.id)).toEqual([stale.id, current.id]);
    expect([...harness.containers]).toEqual([stale.id, current.id]);
    expect([...harness.running]).toEqual([]);
    expect(await batch.pending()).toMatchObject({ state: "committing" });
    expect(await Bun.file(batch.path).text()).toBe(divergentBatch);
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});

test.each(["stop", "destroy"] as const)(
  "%s refuses an unfinished journal before retiring either name",
  async (command) => {
    const harness = fixture();
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const bucket = yield* openJournal(target.app);
          yield* bucket.update(() => ({
            attemptId: "interrupted",
            appId: stale.id,
            appRoot: stale.root,
            providerId: stale.provider,
            engineId: "mutagen",
            mountPlanDigest: "old",
            phase: "preparing",
            targets: [],
            sessions: [],
          }));
        }).pipe(Effect.provide(harness.layer)),
      );
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          if (command === "stop") yield* stopApp({}, target);
          else yield* destroyApp({}, target);
        }).pipe(Effect.provide(harness.layer), Effect.result),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "FileSyncStopError" } });
      expect(harness.applied.map((plan) => plan.id)).toEqual([stale.id, current.id]);
      expect([...harness.containers]).toEqual([stale.id, current.id]);
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);
