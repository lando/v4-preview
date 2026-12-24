import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, ProviderId } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Layer } from "effect";
import { globalDestroy } from "../../src/operations/global-destroy.ts";
import { globalPlanAt, globalTeardownHarness } from "../../src/testing/global-teardown.ts";
import { seedAppRecords, tracesOf } from "./app-trace-support.ts";

const withGlobalRecords = async (
  applied: boolean,
  use: (fixture: {
    readonly root: AbsolutePath;
    readonly paths: PathsService["Service"];
    readonly records: Readonly<Record<string, string>>;
    readonly destroy: (options?: Parameters<typeof globalDestroy>[0]) => Promise<unknown>;
  }) => Promise<void>,
): Promise<void> => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "global-no-trace-")));
  try {
    const root = AbsolutePath.make(join(base, "global"));
    await mkdir(root);
    const harness = await globalTeardownHarness(base, applied ? { plan: globalPlanAt(root) } : {});
    const paths = await Effect.runPromise(PathsService.pipe(Effect.provide(harness.layer)));
    const layer = Layer.merge(harness.layer, DiskStateStore.layerAt(paths.roots));
    const records = await Effect.runPromise(
      seedAppRecords(paths, { name: "global", root }).pipe(Effect.provide(layer)),
    );
    await use({
      root,
      paths,
      records,
      destroy: (options) => Effect.runPromise(globalDestroy(options).pipe(Effect.provide(layer))),
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
};

test.each([{ applied: true }, { applied: false }])(
  "global destroy without its folder leaves nothing that names it (applied=$applied)",
  ({ applied }) =>
    withGlobalRecords(applied, async ({ root, paths, records, destroy }) => {
      expect(await tracesOf(paths, root)).toEqual(expect.arrayContaining(Object.values(records)));
      await rm(root, { recursive: true });

      await destroy();

      expect(await tracesOf(paths, root)).toEqual([]);
    }),
);

test("global destroy keeps its caches and history while its folder exists", () =>
  withGlobalRecords(true, async ({ records, destroy }) => {
    await destroy();

    expect(Object.keys(records).filter((kind) => existsSync(records[kind] ?? ""))).toEqual([
      "plan",
      "history",
      "log",
      "pluginInputs",
      "managedFiles",
      "runDirectory",
    ]);
  }));

test("a provider-scoped global destroy keeps what another provider may use", () =>
  withGlobalRecords(true, async ({ root, records, destroy }) => {
    await rm(root, { recursive: true });

    await destroy({ providerId: ProviderId.make("lando") });

    expect(["certificate", "history", "plan"].filter((kind) => !existsSync(records[kind] ?? ""))).toEqual([]);
    expect(existsSync(records.copy ?? "")).toBe(false);
  }));
