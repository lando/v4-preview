import { expect, test } from "bun:test";
import { join } from "node:path";
import { CommandConfirmationError } from "@lando/sdk/errors";
import { AppCheckpointInfo, PortablePath } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import {
  createAppCheckpoint,
  pruneAppCheckpoints,
  removeAppCheckpoint,
  restoreAppCheckpoint,
} from "../../src/operations/app-checkpoint.ts";
import { resolveAppliedPlanEvidence } from "../../src/providers/applied-state-resolution.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, beta, peer, storeA, storeB } from "./checkpoint-plan-fixture.ts";
import { file, path, savedSqliteFile } from "./checkpoint-sqlite-fixture.ts";

const offline = Effect.updateService(RuntimeProviderRegistry, (registry) => ({
  ...registry,
  resolveAppliedPlan: () => Effect.die("Confirmation must not look for live workloads."),
  select: () => Effect.die("Confirmation must not select a provider."),
}));

const decline = (message: string, commandId = "app:checkpoint:restore") =>
  Effect.fail(
    new CommandConfirmationError({
      message,
      reason: "declined",
      commandId,
      flag: "yes",
      remediation: "Retry to review the selection.",
    }),
  );

test("a large recovery prune asks within the interactive budget and counts all omitted IDs", () =>
  withApp(async ({ capture, paths, provide, list }) => {
    const manual = Schema.encodeSync(AppCheckpointInfo)(await capture());
    const directory = join(paths.checkpointsDir, manual.owner.ownerKey);
    const ids = Array.from({ length: 450 }, () => crypto.randomUUID()).sort();
    for (const id of ids) {
      const data = { ...manual, id, recoveryReason: "pre-restore", selection: "checkpoint" };
      await Bun.write(join(directory, `${id}.json`), JSON.stringify({ version: 2, data }));
    }
    const refused = await Effect.runPromise(
      provide(
        pruneAppCheckpoints({ keepLatest: 1, recovery: true }, (text) =>
          decline(text, "app:checkpoint:prune"),
        ).pipe(offline, Effect.flip),
      ),
    );
    if (!(refused instanceof CommandConfirmationError)) throw refused;
    const question = refused.message;
    expect(Buffer.byteLength(question)).toBeLessThanOrEqual(16 * 1024);
    expect(question).toMatch(/\b449 pre-restore\b/u);
    const shown: string[] = question.match(/\b[0-9a-f]{8}-[0-9a-f-]+\b/gu) ?? [];
    expect(shown.length).toBeGreaterThan(0);
    expect(shown).toEqual(ids.slice(1, 1 + shown.length));
    expect(question).toMatch(new RegExp(`\\b${449 - shown.length} .*omitted`, "u"));
    expect((await list()).checkpoints).toHaveLength(451);
  }));

test("restore discloses only the shared store selected by its second holder, without contacting an engine", () =>
  withApp(async ({ provide, list }) => {
    const label = "migration\n\u001b[2J\u202epassword=confidential";
    const saved = await Effect.runPromise(provide(createAppCheckpoint({ label })));
    const refused = await Effect.runPromise(
      provide(
        restoreAppCheckpoint({ reference: saved.id, services: [peer] }, decline).pipe(offline, Effect.flip),
      ),
    );

    if (!(refused instanceof CommandConfirmationError)) throw refused;
    const question = refused.message;
    for (const value of [saved.id, "migration", storeA, alpha, peer]) expect(question).toContain(value);
    for (const value of [storeB, beta, "confidential", "\u001b", "\u202e", "migration\n"])
      expect(question).not.toContain(value);
    expect((await list()).checkpoints).toEqual([saved]);
  }));

test("a SQLite restore discloses the file, its backing volume and holders, and the recovery choice", () =>
  withApp(async ({ applied, provide }) => {
    const saved = await Effect.runPromise(provide(savedSqliteFile(applied)));
    for (const noSnapshot of [false, true]) {
      const request = { reference: saved.id, services: [peer], noSnapshot };
      const refused = await Effect.runPromise(
        provide(restoreAppCheckpoint(request, decline).pipe(offline, Effect.flip)),
      );
      if (!(refused instanceof CommandConfirmationError)) throw refused;
      for (const value of [file, path, storeA, alpha, peer]) expect(refused.message).toContain(value);
      expect(refused.message.includes("--no-snapshot")).toBe(noSnapshot);
      expect(refused.message.includes("pre-restore")).toBe(!noSnapshot);
    }
  }, "sqlite-on-volume"));

test("the owner lock is free during approval and the original recovery choice and filter stand", () =>
  withApp(async ({ capture, provide, list }) => {
    const saved = await capture();
    const request = { reference: saved.id, services: [peer], noSnapshot: false };
    const restore = restoreAppCheckpoint(request, () =>
      Effect.promise(async () => {
        expect((await list()).checkpoints).toEqual([saved]);
        request.services.push(beta);
        request.noSnapshot = true;
      }),
    );
    const result = await Effect.runPromise(provide(restore));
    expect(result.restored).toEqual([storeA]);
    expect(result.recovery).toMatchObject({ recoveryReason: "pre-restore", members: [{ store: storeA }] });
  }));

test("a label reused during confirmation cannot redirect the restore", () =>
  withApp(async ({ provide, list }) => {
    const label = "before-migration";
    const saved = await Effect.runPromise(provide(createAppCheckpoint({ label })));
    const restore = restoreAppCheckpoint({ reference: label }, () =>
      removeAppCheckpoint({ reference: saved.id }).pipe(
        Effect.andThen(createAppCheckpoint({ label })),
        Effect.asVoid,
      ),
    );
    const failure = await Effect.runPromise(provide(restore).pipe(Effect.flip));
    expect(failure).toMatchObject({ checkpointId: saved.id, reason: "member-integrity" });
    const { checkpoints } = await list();
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]?.id).not.toBe(saved.id);
  }));

const recorded = { fingerprint: "before-reset", endpoint: "unix:///engine.sock" };
const replacement = { ...recorded, fingerprint: "after-reset" };

test("a restore without a confirmation callback uses ordinary placement without a preview", () =>
  withApp(async ({ applied, capture, provide, provider }) => {
    const saved = await capture();
    const restore = restoreAppCheckpoint({ reference: saved.id, noSnapshot: true }).pipe(
      Effect.updateService(RuntimeProviderRegistry, (registry) => ({
        ...registry,
        appliedPlansFor: () => Effect.die("An already approved restore needs no preview."),
        resolveAppliedPlan: () => Effect.succeed({ ...applied, engineIdentity: recorded }),
        select: () => Effect.succeed({ ...provider, engineIdentity: replacement }),
      })),
    );
    expect((await Effect.runPromise(provide(restore))).restored).toEqual([storeA, storeB]);
  }));

test.each([
  { scenario: "the applied engine changes during confirmation", reapply: true, reason: "selection-changed" },
  { scenario: "the engine already differs from the record", reapply: false, reason: "engine-mismatch" },
])("restore refuses when $scenario", ({ reapply, reason }) =>
  withApp(async ({ applied, capture, provide, provider, faults }) => {
    const saved = await capture();
    faults.denySuspend = true;
    let current = { ...applied, engineIdentity: recorded };
    const plans = Effect.sync(() => [current]);
    const selected = { ...provider, engineIdentity: replacement, appliedPlans: plans };
    const restore = restoreAppCheckpoint({ reference: saved.id, noSnapshot: true }, () =>
      Effect.sync(() => {
        if (reapply) current = { ...applied, engineIdentity: replacement };
      }),
    ).pipe(
      Effect.updateService(RuntimeProviderRegistry, (registry) => ({
        ...registry,
        appliedPlansFor: () => plans,
        resolveAppliedPlan: (root, app, lookup) => resolveAppliedPlanEvidence(root, [selected], app, lookup),
        select: () => Effect.succeed(selected),
      })),
    );
    const failure = await Effect.runPromise(provide(restore).pipe(Effect.flip));
    expect(failure).toMatchObject({ _tag: "AppCheckpointConflictError", checkpointId: saved.id, reason });
    if (!reapply) expect(failure).toMatchObject({ remediation: expect.stringContaining("lando start") });
  }),
);

test.each([beta, peer])("a new mount cannot widen the approved stores or holders for %s", (service) =>
  withApp(async ({ applied, capture, provide, list, exports, faults }) => {
    const saved = await capture();
    faults.denySuspend = true;
    const holder = applied.services[peer];
    if (holder === undefined) throw new Error("Missing checkpoint holder.");
    const changed = {
      ...holder,
      mounts: [
        ...holder.mounts,
        { type: "volume" as const, store: storeB, target: PortablePath.make("/extra"), readOnly: false },
      ],
    };
    let current = applied;
    const restore = restoreAppCheckpoint({ reference: saved.id, services: [service] }, () =>
      Effect.sync(() => {
        current = { ...applied, services: { ...applied.services, [peer]: changed } };
      }),
    ).pipe(
      Effect.updateService(RuntimeProviderRegistry, (registry) => ({
        ...registry,
        appliedPlansFor: () => Effect.succeed([current]),
        resolveAppliedPlan: () => Effect.succeed(current),
      })),
    );
    const outcome = await Effect.runPromise(provide(restore).pipe(Effect.result));
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AppCheckpointConflictError", reason: "selection-changed", checkpointId: saved.id },
    });
    expect(exports.map(({ store }) => store)).toEqual([storeA, storeB]);
    expect((await list()).checkpoints).toEqual([saved]);
  }),
);
