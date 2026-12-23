import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { PathsService, ScratchAppService } from "@lando/sdk/services";
import { Effect } from "effect";
import { BuildOwner } from "../../src/services/build-owner.ts";
import { seedAppRecords, tracesOf } from "../operations/app-trace-support.ts";
import { runDestroy, withDestroyFixture } from "./destroy-fixture.ts";

test.each(["destroy", "gc"] as const)("scratch %s leaves nothing that names the scratch app", (operation) =>
  withDestroyFixture({ appliedPlan: true }, async (f) => {
    const paths = await Effect.runPromise(PathsService.pipe(Effect.provide(f.layer)));
    const records = await Effect.runPromise(
      seedAppRecords(paths, {
        name: f.id,
        root: f.plan.root,
        buildOwner: BuildOwner.scratch(f.plan.id),
      }).pipe(Effect.provide(f.layer)),
    );
    expect(await tracesOf(paths, f.plan.root, f.id)).toEqual(expect.arrayContaining(Object.values(records)));

    if (operation === "destroy") await runDestroy(f);
    else
      await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (scratch) => scratch.gc({ prune: true })).pipe(
          Effect.provide(f.layer),
        ),
      );

    expect(f.entries.has(f.id)).toBe(false);
    expect(await tracesOf(paths, f.plan.root, f.id)).toEqual([]);
  }),
);

test("destroying a scratch that ran in an app's own folder keeps that app's history and caches", () =>
  withDestroyFixture({ appliedPlan: true, cwd: true }, async (f) => {
    const paths = await Effect.runPromise(PathsService.pipe(Effect.provide(f.layer)));
    await mkdir(f.plan.root, { recursive: true });
    const { history, plan, log, managedFiles, include } = await Effect.runPromise(
      seedAppRecords(paths, { name: "source-app", root: f.plan.root }).pipe(Effect.provide(f.layer)),
    );

    await runDestroy(f);

    expect(f.entries.has(f.id)).toBe(false);
    expect([history, plan, log, managedFiles, include].filter((path) => !existsSync(path))).toEqual([]);
  }));
