import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { StateStoreError } from "@lando/sdk/errors";
import type { HostMaintenanceContribution } from "@lando/sdk/plugins";
import { PluginManifest } from "@lando/sdk/schema";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Schema } from "effect";
import {
  HostMaintenanceRegistry,
  makeHostMaintenanceRegistryLayer,
  teardownHostMaintainers,
} from "../../src/runtime/host-maintenance.ts";

const paths = {
  ...makeLandoPaths({ userDataRoot: "/r" }),
  runtimeBinDir: "/r/bin",
  runtimeRunDir: "/r/run",
  runtimeStorageDir: "/r/storage",
  runtimeConfigDir: "/r/config",
  providerSocketPath: "/r/run/podman.sock",
  providerPidPath: "/r/run/podman.pid",
};
const storage = {
  stateStore: makeTestStateStore().service,
  privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
};
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("teardownHostMaintainers", () => {
  test("does not migrate state for a maintainer that only stops a process", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-maintainer-state-"));
    tempRoots.push(userDataRoot);
    const testPaths = { ...paths, ...makeLandoPaths({ userDataRoot }) };
    const legacyDir = join(testPaths.pluginsDir, "process-only");
    const receipt = JSON.stringify({ version: 1, data: "existing process" });
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, "receipt.json"), receipt);

    const result = await Effect.runPromise(
      teardownHostMaintainers(
        {
          maintainers: [
            {
              id: "process-only",
              pluginId: "process-only",
              teardown: () => Effect.succeed({ state: "stopped", pid: 42 }),
            },
          ],
        },
        { paths: testPaths, platform: "linux", ...storage },
      ),
    );

    expect(result.stopped).toEqual([{ plugin: "process-only", pid: 42 }]);
    expect(await readFile(join(legacyDir, "receipt.json"), "utf8")).toBe(receipt);
  });

  test("lets a maintainer handle an unusable state root without opening it or taking a lock", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-maintainer-state-"));
    tempRoots.push(userDataRoot);
    const testPaths = { ...paths, ...makeLandoPaths({ userDataRoot }) };
    const stateRoot = join(userDataRoot, "plugin-state");
    await writeFile(stateRoot, "not a directory");

    const result = await Effect.runPromise(
      teardownHostMaintainers(
        {
          maintainers: [
            {
              id: "broken-state",
              pluginId: "broken-state",
              teardown: ({ stateStore }) =>
                Effect.gen(function* () {
                  const open = yield* Effect.flip(
                    stateStore.open({ key: "receipt.json", version: 1, schema: Schema.String }),
                  ).pipe(Effect.orDie);
                  const lock = yield* Effect.flip(
                    stateStore.withLock("process", Effect.die("entered the lock body")),
                  ).pipe(Effect.orDie);
                  for (const [error, operation] of [
                    [open, "open"],
                    [lock, "withLock"],
                  ] as const) {
                    expect(error).toBeInstanceOf(StateStoreError);
                    expect(error).toMatchObject({ reason: "path", operation, path: stateRoot });
                  }
                  return { state: "running" as const, executable: "/opt/broken-state", pid: 42 };
                }),
            },
          ],
        },
        { paths: testPaths, platform: "linux", ...storage },
      ),
    );

    expect(result.notStopped).toEqual([{ plugin: "broken-state", executable: "/opt/broken-state", pid: 42 }]);
  });

  test("each maintainer receives its contributing plugin's state subtree", async () => {
    const opened: string[] = [];
    const modules = ["@lando/a", "@lando/b"].map((name) => ({
      name,
      manifest: Schema.decodeUnknownSync(PluginManifest)({ name, version: "1.0.0", api: 4 }),
      hostMaintainers: [
        {
          id: `${name}-runtime`,
          teardown: (input: Parameters<NonNullable<HostMaintenanceContribution["teardown"]>>[0]) =>
            input.stateStore.open({ key: "receipt.json", version: 1, schema: Schema.String }).pipe(
              Effect.orDie,
              Effect.map((bucket) => {
                opened.push(bucket.path);
                return { state: "idle" as const };
              }),
            ),
        },
      ],
    }));
    await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* HostMaintenanceRegistry;
        yield* teardownHostMaintainers(registry, { paths, platform: "linux", ...storage });
      }).pipe(Effect.provide(makeHostMaintenanceRegistryLayer(modules))),
    );
    expect(opened).toEqual([
      "/r/plugin-state/@lando/a/receipt.json",
      "/r/plugin-state/@lando/b/receipt.json",
    ]);
  });
  test("skips maintainers without teardown and reports what stopped", async () => {
    const calls: string[] = [];
    const maintainers: HostMaintenanceContribution[] = [
      { id: "no-teardown" },
      {
        id: "with-teardown",
        teardown: (input) => {
          calls.push(input.paths.providerPidPath);
          return Effect.succeed({ state: "stopped", pid: 42 });
        },
      },
    ];
    const result = await Effect.runPromise(
      teardownHostMaintainers(
        { maintainers: maintainers.map((maintainer) => ({ ...maintainer, pluginId: "@lando/test" })) },
        { paths, platform: "linux", ...storage },
      ),
    );
    expect(calls).toEqual([paths.providerPidPath]);
    expect(result).toEqual({ stopped: [{ plugin: "@lando/test", pid: 42 }], notStopped: [] });
  });

  test("keeps what stopped apart from everything still running", async () => {
    const maintainers: ReadonlyArray<HostMaintenanceContribution & { readonly pluginId: string }> = [
      { id: "a", pluginId: "@lando/a", teardown: () => Effect.succeed({ state: "stopped", pid: 1 }) },
      {
        id: "b",
        pluginId: "@lando/b",
        teardown: () => Effect.succeed({ state: "running", executable: "/opt/b", pid: 2 }),
      },
      {
        id: "c",
        pluginId: "@lando/c",
        teardown: () => Effect.succeed({ state: "running", executable: "/opt/c" }),
      },
    ];
    const result = await Effect.runPromise(
      teardownHostMaintainers({ maintainers }, { paths, platform: "linux", ...storage }),
    );
    expect(result).toEqual({
      stopped: [{ plugin: "@lando/a", pid: 1 }],
      notStopped: [
        { plugin: "@lando/b", executable: "/opt/b", pid: 2 },
        { plugin: "@lando/c", executable: "/opt/c" },
      ],
    });
  });

  test("reports nothing when every maintainer omits teardown", async () => {
    const result = await Effect.runPromise(
      teardownHostMaintainers(
        {
          maintainers: [
            { id: "a", pluginId: "@lando/a" },
            { id: "b", pluginId: "@lando/b" },
          ],
        },
        { paths, platform: "linux", ...storage },
      ),
    );
    expect(result).toEqual({ stopped: [], notStopped: [] });
  });
});
