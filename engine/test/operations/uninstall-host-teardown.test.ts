import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HostTeardownResult } from "@lando/sdk/plugins";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { uninstall } from "../../src/operations/uninstall.ts";
import { HostMaintenanceRegistry } from "../../src/runtime/host-maintenance.ts";
import { installLando, makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support.ts";

const cleanups: string[] = [];
afterEach(async () => {
  for (const root of cleanups.splice(0)) await rm(root, { recursive: true, force: true });
});

const makeInstall = async ({ runtime }: { readonly runtime: boolean }) => {
  const roots = makeUninstallRoots("lando-uninstall-teardown-");
  cleanups.push(roots.root);
  const { binary: lando, record } = installLando(roots);
  const mutagen = join(roots.userDataRoot, "bin", process.platform === "win32" ? "mutagen.exe" : "mutagen");
  await writeFile(mutagen, "");
  if (runtime) await mkdir(join(roots.userDataRoot, "runtime"), { recursive: true });
  const installedAtTeardown: boolean[] = [];

  const run = async (
    teardownResult: HostTeardownResult,
    { purge = true, removeError }: { readonly purge?: boolean; readonly removeError?: string } = {},
  ) => {
    const teardown = () =>
      Effect.sync(() => {
        installedAtTeardown.push(existsSync(mutagen));
        return teardownResult;
      });
    const options = sandboxUninstallOptions(roots, {
      yes: true,
      ...(purge ? { purge } : { keepData: true }),
    });
    const remove = async (path: string) => {
      if (path === mutagen && removeError !== undefined)
        throw Object.assign(new Error(removeError), { code: removeError });
      await options.remove?.(path);
    };
    const result = await Effect.runPromise(
      uninstall({ ...options, remove }).pipe(
        Effect.provideService(
          HostMaintenanceRegistry,
          HostMaintenanceRegistry.of({
            maintainers: [{ id: "daemon", pluginId: "@lando/file-sync-mutagen", teardown }],
          }),
        ),
        Effect.provide(PrivateFileAccessService.layer),
      ),
    );
    return { failed: result.failed, step: (id: string) => result.steps.find((step) => step.id === id) };
  };
  return { installedAtTeardown, lando, mutagen, record, root: roots.userDataRoot, run };
};

const cases = [
  { name: "with the managed runtime", runtime: true, failedStep: "runtime-service" },
  { name: "when only the binary is left", runtime: false, failedStep: "mutagen-binary" },
];

describe("plugin host processes during uninstall", () => {
  test.each(cases)("stop once, before the Mutagen binary goes, $name", async ({ runtime }) => {
    const install = await makeInstall({ runtime });

    const { failed } = await install.run({ state: "stopped" });

    expect(install.installedAtTeardown).toEqual([true]);
    expect(existsSync(install.mutagen)).toBe(false);
    expect(failed).toBe(false);
  });

  test.each(
    cases.flatMap((entry) => [
      { ...entry, pid: 4242, process: "/opt/mutagen (process 4242)" },
      { ...entry, pid: undefined, process: "/opt/mutagen" },
    ]),
  )("keep Lando installed while $process runs, $name", async ({ runtime, failedStep, pid, process }) => {
    const install = await makeInstall({ runtime });

    const first = await install.run({
      state: "running",
      executable: "/opt/mutagen",
      ...(pid === undefined ? {} : { pid }),
    });

    expect(first.failed).toBe(true);
    expect(first.step(failedStep)).toMatchObject({
      outcome: "failed",
      error: `${process} is still running. End it, then run \`lando uninstall --purge\` again.`,
    });
    for (const path of [install.lando, install.record, install.mutagen]) expect(existsSync(path)).toBe(true);

    const second = await install.run({ state: "idle" });

    expect(second.failed).toBe(false);
    for (const path of [install.lando, install.root]) expect(existsSync(path)).toBe(false);
  });

  test.each(["EBUSY", "EPERM"])(
    "keep Lando installed when the Mutagen binary fails with %s",
    async (code) => {
      const install = await makeInstall({ runtime: false });

      const first = await install.run({ state: "idle" }, { removeError: code });

      expect(first.failed).toBe(true);
      expect(first.step("mutagen-binary")).toMatchObject({
        outcome: "failed",
        error: `Another process is using ${install.mutagen}. End it, then run \`lando uninstall --purge\` again.`,
      });
      for (const path of [install.lando, install.record, install.mutagen])
        expect(existsSync(path)).toBe(true);

      const second = await install.run({ state: "idle" });

      expect(second.failed).toBe(false);
      for (const path of [install.lando, install.root]) expect(existsSync(path)).toBe(false);
    },
  );

  test("keep running with --keep-data", async () => {
    const install = await makeInstall({ runtime: true });

    await install.run({ state: "stopped" }, { purge: false });

    expect(install.installedAtTeardown).toEqual([]);
    expect(existsSync(install.mutagen)).toBe(true);
  });
});
