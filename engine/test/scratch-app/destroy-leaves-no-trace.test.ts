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
    const { history, plan, log, managedFiles } = await Effect.runPromise(
      seedAppRecords(paths, { name: "source-app", root: f.plan.root }).pipe(Effect.provide(f.layer)),
    );

    await runDestroy(f);

    expect(f.entries.has(f.id)).toBe(false);
    expect([history, plan, log, managedFiles].filter((path) => !existsSync(path))).toEqual([]);
  }));

test.each([
  { operation: "destroy", reportedBy: "skippedContainer" },
  { operation: "gc", reportedBy: "skippedContainer" },
  { operation: "destroy", reportedBy: "skippedInventoryContainer" },
  { operation: "gc", reportedBy: "skippedInventoryContainer" },
] as const)(
  "scratch $operation keeps every record while a container was left in place ($reportedBy)",
  ({ operation, reportedBy }) =>
    withDestroyFixture({ appliedPlan: true, [reportedBy]: true }, async (f) => {
      const paths = await Effect.runPromise(PathsService.pipe(Effect.provide(f.layer)));
      const records = await Effect.runPromise(
        seedAppRecords(paths, {
          name: f.id,
          root: f.plan.root,
          buildOwner: BuildOwner.scratch(f.plan.id),
        }).pipe(Effect.provide(f.layer)),
      );

      const report = await Effect.runPromise(
        Effect.gen(function* () {
          const scratch = yield* ScratchAppService;
          return operation === "destroy"
            ? yield* scratch.destroy(f.id).pipe(Effect.flip)
            : yield* scratch.gc({ prune: true });
        }).pipe(Effect.provide(f.layer)),
      );

      expect(report).toMatchObject(
        operation === "destroy"
          ? { _tag: "ScratchAppError", message: expect.stringContaining("container web was not removed") }
          : { reaped: [], skipped: [{ kind: "container", resource: "web" }] },
      );
      expect(Object.values(records).filter((path) => !existsSync(path))).toEqual([]);
      expect(f.receipt()).toBeDefined();
      expect(f.entries.has(f.id)).toBe(true);
    }),
);

test("poweroff names the command that clears a scratch app whose container it left in place", () =>
  withDestroyFixture({ appliedPlan: true, skippedInventoryContainer: true }, async (f) => {
    const error = await Effect.runPromise(
      ScratchAppService.pipe(
        Effect.flatMap((scratch) => scratch.destroy(f.id, { reason: "poweroff" })),
        Effect.flip,
        Effect.provide(f.layer),
      ),
    );

    // Repeating a poweroff would keep it again: only an explicit destroy forgets another engine.
    expect(error).toMatchObject({
      _tag: "ScratchAppError",
      remediation: expect.stringContaining(`lando scratch:destroy ${f.id}`),
    });
  }));

test("explicit scratch destroy retains the workspace and bound receipt when its marker cannot be read", () =>
  withDestroyFixture({ appliedPlan: "unreadable-marker" }, async (f) => {
    const before = f.receipt();
    expect(before?.engineIdentity).toBeDefined();
    const failure = await Effect.runPromise(
      ScratchAppService.pipe(
        Effect.flatMap((scratch) => scratch.destroy(f.id, { keepVolumes: true })),
        Effect.flip,
        Effect.provide(f.layer),
      ),
    );
    expect(failure).toMatchObject({
      _tag: "ScratchAppError",
      cause: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
    });
    expect(f.receipt()).toEqual(before);
    expect(f.entries.has(f.id)).toBe(true);
  }));
