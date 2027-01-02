import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { LandoInUseError, UninstallUndoUnavailableError } from "@lando/sdk/errors";
import type { HostMaintenanceContribution } from "@lando/sdk/plugins";
import { withLandoInUse } from "@lando/state-store/in-use-lock";
import { Effect, Result } from "effect";
import { hostChangeReceiptsFile } from "../../src/host-changes/receipts.ts";
import { sandboxUninstallOptions } from "./uninstall-support.ts";
import {
  bucketSpec,
  fixture,
  id,
  localId,
  pluginId,
  run,
  seed,
  withUndoRoots,
} from "./uninstall-undo-support.ts";

const corruptReceipts = (userDataRoot: string) => {
  const receipts = hostChangeReceiptsFile(userDataRoot);
  mkdirSync(dirname(receipts), { recursive: true });
  writeFileSync(receipts, "{truncated", { mode: 0o600 });
};

test.each([
  { name: "unselected", flags: { purge: true }, status: "owned", expected: "manual" },
  { name: "kept", flags: { keepData: true }, status: "owned", expected: "skipped" },
  {
    name: "already skipped on keep-data",
    flags: { keepData: true },
    status: "skipped",
    expected: "skipped",
  },
  { name: "dry-run", flags: { purge: true, dryRun: true, undo: [id] }, status: "owned", expected: "owned" },
  {
    name: "manual even when selected",
    flags: { purge: true, undo: [id] },
    status: "manual",
    expected: "manual",
  },
  {
    name: "selected despite unreadable receipts",
    flags: { purge: true, undo: [id] },
    status: "owned",
    expected: "owned",
    unreadable: true,
  },
  {
    name: "selected by all with readable receipts",
    flags: { purge: true, undo: ["all"] },
    status: "owned",
    expected: "owned",
  },
] as const)("independent undo: $name", (scenario) =>
  withUndoRoots(async (roots) => {
    const { flags, status, expected } = scenario;
    const marker = join(roots.root, "cert");
    writeFileSync(marker, "");
    const proof = await seed(roots, marker);
    if ("unreadable" in scenario) corruptReceipts(roots.userDataRoot);
    const result = await Effect.runPromise(
      run(sandboxUninstallOptions(roots, { ...flags, yes: true }), fixture(marker, status)),
    );

    const ran = !("dryRun" in flags) && expected === "owned";
    expect(result.steps.find((entry) => entry.id === id)).toMatchObject({
      status: expected,
      ...(ran ? { outcome: "completed" } : {}),
      ...(status === "skipped" ? { detail: "No browser trust remains.", outcome: "skipped" } : {}),
    });
    expect(existsSync(marker)).toBe(!ran);
    if ("dryRun" in flags || "keepData" in flags) expect(await Effect.runPromise(proof.get)).toBe(marker);
  }),
);

test("dry-run leaves corrupt plugin state untouched", () =>
  withUndoRoots(async (roots) => {
    const state = makeLandoPaths(roots).pluginStateDir(pluginId);
    mkdirSync(state, { recursive: true });
    const path = join(state, bucketSpec.key);
    writeFileSync(path, "{corrupt", { mode: 0o600 });
    const before = readdirSync(roots.root, { recursive: true }).sort();
    const maintainer: HostMaintenanceContribution = {
      id: "ca",
      uninstall: {
        plan: ({ stateStore }) =>
          Effect.gen(function* () {
            const bucket = yield* Effect.orDie(stateStore.open(bucketSpec));
            yield* Effect.result(bucket.get);
            return [];
          }),
        execute: () => Effect.die("dry-run must not execute the contribution"),
      },
    };
    await Effect.runPromise(run(sandboxUninstallOptions(roots, { purge: true, dryRun: true }), maintainer));
    expect(readdirSync(roots.root, { recursive: true }).sort()).toEqual(before);
    expect(await Bun.file(path).text()).toBe("{corrupt");
  }));

test("an id declared without a step is accepted on a host with no browser proof", () =>
  withUndoRoots(async (roots) => {
    const result = await Effect.runPromise(
      run(
        sandboxUninstallOptions(roots, { dryRun: true, purge: true, undo: [id] }),
        fixture(join(roots.root, "absent"), "owned"),
      ),
    );
    expect(result.failed).toBe(false);
    expect(result.steps.some((step) => step.id === id)).toBe(false);
  }));

test.each([false, true])("an owned undo with no commands runs only when selected (%s)", (selected) =>
  withUndoRoots(async (roots) => {
    const proof = join(roots.userDataRoot, "unresolved");
    mkdirSync(roots.userDataRoot);
    writeFileSync(proof, "");
    const result = await Effect.runPromise(
      run(sandboxUninstallOptions(roots, { yes: true, purge: true, undo: selected ? [id] : [] }), {
        id: "ca",
        uninstall: {
          undoSteps: [localId],
          plan: () =>
            Effect.succeed([
              {
                id: localId,
                label: "browser trust",
                status: "owned",
                target: proof,
                destructive: true,
                detail: "An owned database could not be read.",
              },
            ]),
          execute: ({ run }) =>
            run === undefined
              ? Effect.succeed({ outcome: "manual", detail: "Browser ownership needs verification." })
              : Effect.die("A change-free undo must not receive a command runner"),
        },
      }),
    );
    const step = result.steps.find((step) => step.id === id);
    expect(step).toMatchObject({ status: selected ? "owned" : "manual", outcome: "manual" });
    expect(step?.detail.includes(`--purge --undo ${id}`)).toBe(!selected);
    expect(result.failed).toBe(selected);
    expect(existsSync(proof)).toBe(selected);
  }),
);

test("a selected independent undo does not plan while another command holds the in-use lock", () =>
  withUndoRoots(async (roots) => {
    const result = await Effect.runPromise(
      withLandoInUse(
        roots.userDataRoot,
        run(sandboxUninstallOptions(roots, { yes: true, purge: true, undo: [id] }), {
          id: "ca",
          uninstall: {
            undoSteps: [localId],
            plan: () => Effect.die("The uninstall lock must be held before planning"),
            execute: () => Effect.die("Uninstall must not execute without the lock"),
          },
        }),
      ).pipe(Effect.result),
    );
    expect(Result.isFailure(result) ? result.failure : undefined).toBeInstanceOf(LandoInUseError);
  }));

test("all still refuses when recorded undo is unreadable and an independent undo is available", () =>
  withUndoRoots(async (roots) => {
    const marker = join(roots.root, "cert");
    writeFileSync(marker, "");
    await seed(roots, marker);
    corruptReceipts(roots.userDataRoot);
    const exit = await Effect.runPromise(
      run(
        sandboxUninstallOptions(roots, { purge: true, yes: true, undo: ["all"] }),
        fixture(marker, "owned"),
      ).pipe(Effect.result),
    );
    expect(Result.isFailure(exit) ? exit.failure : undefined).toBeInstanceOf(UninstallUndoUnavailableError);
    expect(Result.isFailure(exit) ? exit.failure : undefined).toMatchObject({
      remediation: expect.stringContaining(`--undo ${id}`),
    });
    expect(existsSync(marker)).toBe(true);
  }));
