import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HostTeardownResult } from "@lando/sdk/plugins";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { uninstall } from "../../src/operations/uninstall.ts";
import { HostMaintenanceRegistry } from "../../src/runtime/host-maintenance.ts";
import { makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support.ts";

const PLUGIN = "@lando/file-sync-mutagen";
const cleanups: string[] = [];
afterEach(async () => {
  for (const root of cleanups.splice(0)) await rm(root, { recursive: true, force: true });
});

const run = async (
  mode: { readonly purge: true } | { readonly keepData: true },
  setup: { readonly runtime: boolean; readonly result: HostTeardownResult },
) => {
  const roots = makeUninstallRoots("lando-uninstall-teardown-");
  cleanups.push(roots.root);
  const binary = join(roots.userDataRoot, "bin", process.platform === "win32" ? "mutagen.exe" : "mutagen");
  await mkdir(join(roots.userDataRoot, "bin"), { recursive: true });
  await writeFile(binary, "");
  if (setup.runtime) await mkdir(join(roots.userDataRoot, "runtime"), { recursive: true });
  const installedAtTeardown: boolean[] = [];
  const teardown = () =>
    Effect.sync(() => {
      installedAtTeardown.push(existsSync(binary));
      return setup.result;
    });
  const result = await Effect.runPromise(
    uninstall(sandboxUninstallOptions(roots, { yes: true, ...mode })).pipe(
      Effect.provideService(
        HostMaintenanceRegistry,
        HostMaintenanceRegistry.of({ maintainers: [{ id: "daemon", pluginId: PLUGIN, teardown }] }),
      ),
      Effect.provide(PrivateFileAccessService.layer),
    ),
  );
  const step = (id: string) => result.steps.find((candidate) => candidate.id === id);
  return { binary, installedAtTeardown, result, step };
};

describe("plugin host processes during uninstall", () => {
  test.each([
    { name: "with the managed runtime", runtime: true },
    { name: "when only the binary is left", runtime: false },
  ])("stop once, before the Mutagen binary goes, $name", async ({ runtime }) => {
    const { binary, installedAtTeardown, result } = await run(
      { purge: true },
      { runtime, result: { terminated: true } },
    );

    expect(installedAtTeardown).toEqual([true]);
    expect(existsSync(binary)).toBe(false);
    expect(result.failed).toBe(false);
  });

  test.each([
    { name: "with the managed runtime", runtime: true, failed: "runtime-service" },
    { name: "when only the binary is left", runtime: false, failed: "mutagen-binary" },
  ])("fail the uninstall and keep the binary when one does not stop, $name", async ({ runtime, failed }) => {
    const { binary, result, step } = await run(
      { purge: true },
      { runtime, result: { terminated: false, pid: 4242 } },
    );

    expect(result.failed).toBe(true);
    expect(step(failed)).toMatchObject({
      outcome: "failed",
      error: `Process 4242, which ${PLUGIN} started, did not stop. End it, then run \`lando uninstall --purge\` again.`,
    });
    expect(existsSync(binary)).toBe(true);
  });

  test("keep running with --keep-data", async () => {
    const { binary, installedAtTeardown } = await run(
      { keepData: true },
      { runtime: true, result: { terminated: true } },
    );

    expect(installedAtTeardown).toEqual([]);
    expect(existsSync(binary)).toBe(true);
  });
});
