import { expect } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const GcReport = Schema.Struct({
  ok: Schema.Boolean,
  result: Schema.Struct({
    orphanedDataRoots: Schema.Array(
      Schema.Struct({
        dataRoot: Schema.String,
        approval: Schema.String,
        containers: Schema.Array(Schema.Unknown),
      }),
    ),
    orphans: Schema.Array(
      Schema.Struct({
        dataRoot: Schema.String,
        approval: Schema.String,
        outcome: Schema.String,
      }),
    ),
    runtimeStorage: Schema.Array(
      Schema.Struct({
        provider: Schema.String,
        items: Schema.Array(Schema.Struct({ kind: Schema.String, id: Schema.String })),
      }),
    ),
    runtimeStorageScans: Schema.Array(
      Schema.Struct({
        provider: Schema.String,
        status: Schema.String,
        reason: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
});
const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(GcReport));

export const cases: readonly GuideCase[] = [
  {
    id: "reclaim-orphaned-data-root",
    reason:
      "Leftovers of a deleted data root are listed and removed by token on a shared local engine without touching another data root",
    tags: ["cli", "lifecycle"],
    layer: "e2e",
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const gcRoot = join(context.testDir, "gc-root");
        const sharedEngineEnv = { LANDO_PROVIDER: "podman" } as const;
        const gc = (command: string) =>
          Effect.gen(function* () {
            const run = yield* context.runCli(command, {
              env: { ...sharedEngineEnv, LANDO_USER_DATA_ROOT: gcRoot },
            });
            expect(run.exitCode, run.stderr).toBe(0);
            return decodeReport(run.stdout.trimEnd());
          });

        const rootA = join(context.testDir, "root-a");
        yield* Effect.promise(async () => {
          await mkdir(rootA, { recursive: true });
          await mkdir(gcRoot, { recursive: true });
        });
        yield* context.fixtures.use("orphan-leftovers");
        // Both data roots share the local engine through the podman provider; each managed data root has its own runtime.
        const started = yield* context.runCli("lando start --format=json", {
          env: { ...sharedEngineEnv, LANDO_USER_DATA_ROOT: rootA },
        });
        expect(started.exitCode, started.stderr).toBe(0);
        yield* Effect.promise(() => rm(rootA, { recursive: true, force: true }));
        yield* context.deferCleanup(
          [
            Effect.gen(function* () {
              const current = yield* gc("lando apps:gc --format=json");
              const row = current.result.orphanedDataRoots.find((entry) => entry.dataRoot === rootA);
              if (row === undefined) return;
              const pruned = yield* gc(`lando apps:gc --prune --approve ${row.approval} --format=json`);
              expect(pruned.result.orphans.find((entry) => entry.approval === row.approval)?.outcome).toBe(
                "reclaimed",
              );
            }),
          ],
          true,
        );

        const listed = yield* gc("lando apps:gc --format=json");
        const row = listed.result.orphanedDataRoots.find((entry) => entry.dataRoot === rootA);
        if (row === undefined) throw new Error(`Expected an orphaned data root row for ${rootA}`);
        expect(row.containers.length).toBeGreaterThan(0);
        expect(listed.result.runtimeStorage).toEqual([]);
        expect(listed.result.runtimeStorageScans).toContainEqual({
          provider: "podman",
          status: "skipped",
          reason: "unsupported",
        });
        const approval = row.approval;

        const unapproved = yield* gc("lando apps:gc --prune --yes --format=json");
        expect(unapproved.result.orphanedDataRoots.some((entry) => entry.dataRoot === rootA)).toBe(true);
        expect(unapproved.result.orphans.some((entry) => entry.dataRoot === rootA)).toBe(false);

        const approved = yield* gc(`lando apps:gc --prune --approve ${approval} --format=json`);
        expect(approved.result.orphans.find((entry) => entry.dataRoot === rootA)?.outcome).toBe("reclaimed");
        const after = yield* gc("lando apps:gc --format=json");
        expect(after.result.orphanedDataRoots.some((entry) => entry.dataRoot === rootA)).toBe(false);
      }),
  },
];
