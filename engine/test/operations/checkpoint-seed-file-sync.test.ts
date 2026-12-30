import { expect, test } from "bun:test";
import { type AppPlanBase, PortablePath, fileSyncVolumeName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { userAppRef } from "../../src/landofile/app-resolution.ts";
import { beginOrResumeAcceleratedStart } from "../../src/operations/accelerated-start-journal.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, storeA } from "./checkpoint-plan-fixture.ts";
import { seedUntilBuild, worktree } from "./checkpoint-seed-fixture.ts";

const accelerate = <P extends AppPlanBase>(plan: P): P => {
  const service = plan.services[alpha];
  if (service === undefined) throw new Error("Fixture requires a volume holder.");
  const mountKey = "app-mount";
  const path = PortablePath.make("/app");
  return {
    ...plan,
    fileSync: [
      {
        engineId: "mutagen",
        session: {
          app: userAppRef(plan),
          service: alpha,
          mountKey,
          source: plan.root,
          target: { _tag: "volume", name: fileSyncVolumeName(plan.name, alpha, mountKey), path },
          mode: "two-way-safe",
          excludes: [".git"],
        },
      },
    ],
    services: {
      ...plan.services,
      [alpha]: {
        ...service,
        mounts: [
          ...service.mounts,
          {
            type: "bind",
            role: "app",
            source: plan.root,
            target: path,
            readOnly: false,
            realization: "accelerated",
            excludes: [],
            includes: [],
            mountKey,
          },
        ],
      },
    },
  };
};

const sqlOnly = <P extends AppPlanBase>(plan: P): P => {
  const service = plan.services[alpha];
  if (service === undefined) throw new Error("Fixture requires a database service.");
  return {
    ...plan,
    stores: plan.stores.filter(({ name }) => name === storeA),
    services: {
      [alpha]: {
        ...service,
        type: "postgres",
        connection: {
          family: "postgres",
          port: 5432,
          creds: { user: "postgres", database: "fixture", password: "fixture" },
        },
        mounts: [
          {
            type: "volume",
            store: storeA,
            target: PortablePath.make("/var/lib/postgresql/data"),
            readOnly: false,
          },
        ],
      },
    },
  };
};

test.each([
  { mode: "live volume", sourceSync: "planned", targetSync: false, reason: "seed-failed" },
  { mode: "live volume", sourceSync: "unknown", targetSync: false, reason: "seed-failed" },
  { mode: "live volume", sourceSync: "pending", targetSync: false, reason: "seed-failed" },
  { mode: "live volume", sourceSync: "cold", targetSync: false, reason: "fixture-build" },
  { mode: "live volume", sourceSync: "ordinary", targetSync: true, reason: "seed-target-file-sync" },
  { mode: "checkpoint", sourceSync: "ordinary", targetSync: true, reason: "seed-target-file-sync" },
  { mode: "checkpoint", sourceSync: "unknown", targetSync: false, reason: "fixture-build" },
  { mode: "logical SQL", sourceSync: "planned", targetSync: false, reason: "fixture-build" },
] as const)(
  "$mode seed with $sourceSync source and accelerated target=$targetSync reaches $reason",
  ({ mode, sourceSync, targetSync, reason }) =>
    withApp(async (app) => {
      const { applied, capture, provide, runtimes } = app;
      const sourcePlan = mode === "logical SQL" ? sqlOnly(applied) : applied;
      const source = sourceSync === "planned" ? accelerate(sourcePlan) : sourcePlan;
      const desired = worktree(sourcePlan);
      const target = targetSync ? accelerate(desired) : desired;
      const checkpoint = mode === "checkpoint" ? await capture() : undefined;
      if (sourceSync === "pending")
        await Effect.runPromise(
          provide(beginOrResumeAcceleratedStart(accelerate(source), userAppRef(source))),
        );
      const before = await runtimes();
      const { error, preparation } = await seedUntilBuild(app, {
        source,
        target,
        sourceSync,
        ...(checkpoint === undefined ? {} : { checkpoint: checkpoint.id }),
      });
      const expected =
        reason === "seed-target-file-sync"
          ? { reason, path: target.root }
          : {
              reason: "seed-failed",
              cause:
                reason === "fixture-build"
                  ? { operation: reason }
                  : { _tag: "AppCheckpointConflictError", reason: "accelerated-file-sync" },
            };
      expect(error).toMatchObject(expected);
      expect(preparation).toEqual(
        sourceSync === "cold"
          ? ["provider", "inspect", "build"]
          : mode === "live volume" && sourceSync === "unknown"
            ? ["provider", "inspect"]
            : reason === "fixture-build"
              ? ["provider", "build"]
              : [],
      );
      expect(await runtimes()).toEqual(before);
    }),
);
