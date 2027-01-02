import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeLandoPaths, privateMountsContainerDir, privateMountsOwnerDir } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { ProviderId, ServiceName } from "@lando/sdk/schema";
import { EventService, type LandoPaths, PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Fiber, Layer } from "effect";
import { appCommandCachePath, appToolingCompilationCachePath } from "../../src/cache/paths.ts";
import { dismissConfigUpgrade, readConfigUpgradeStates } from "../../src/config-upgrade/state.ts";
import { retireAppRecords } from "../../src/lifecycle/app-records.ts";
import {
  failedBefore,
  readCredentialConvergenceFailures,
  recordCredentialConvergence,
} from "../../src/lifecycle/credential-convergence-failures.ts";
import { serviceCertificatePaths } from "../../src/lifecycle/service-certificate-paths.ts";
import { layer as eventServiceLayer } from "../../src/services/event-service.ts";
import { layer as fileSystemLayer } from "../../src/services/file-system.ts";
import { withDetachedWorkerLock } from "../../src/subsystems/detached-worker/claim.ts";
import { ensureHostProxyContainerDirectory } from "../../src/subsystems/host-proxy/run-directory.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

const eventLayer = Layer.merge(eventServiceLayer, PrivateFileAccessService.layer);

const makeFixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-app-records-"));
  const paths = makeLandoPaths({
    userDataRoot: join(root, "data"),
    userCacheRoot: join(root, "cache"),
    userConfRoot: join(root, "conf"),
    systemPluginRoot: join(root, "sys"),
    env: {},
    platform: "linux",
  });
  return {
    root,
    paths,
    async [Symbol.asyncDispose]() {
      await rm(root, { recursive: true, force: true });
    },
  };
};

describe("retireAppRecords", () => {
  test("app scope removes service certificates, convergence failures, and all providers' private mounts", async () => {
    await using f = await makeFixture();
    const ownerKey = "owner-all";
    const { certPath } = serviceCertificatePaths(f.paths.certsDir, ownerKey, "web");
    const landoCopy = join(
      privateMountsContainerDir(f.paths.roots.userDataRoot, ownerKey, "lando", "web"),
      "copy-a",
    );
    const dockerCopy = join(
      privateMountsContainerDir(f.paths.roots.userDataRoot, ownerKey, "docker", "web"),
      "copy-b",
    );
    await Bun.write(certPath, "cert");
    await Bun.write(landoCopy, "lando-secret");
    await Bun.write(dockerCopy, "docker-secret");
    const db = ServiceName.make("database");
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StateStore;
        yield* recordCredentialConvergence(store, ownerKey, [{ service: db, outcome: "failed" }], [db]);
        yield* retireAppRecords(ownerKey, { kind: "app", roots: [] });
        const remembered = yield* readCredentialConvergenceFailures(store, ownerKey);
        expect(failedBefore(remembered, db)).toBe(false);
      }).pipe(
        Effect.provide(eventLayer),
        Effect.provideService(PathsService, f.paths),
        Effect.provide(DiskStateStore.layerAt(f.paths.roots)),
      ),
    );

    expect(existsSync(certPath)).toBe(false);
    expect(existsSync(privateMountsOwnerDir(f.paths.roots.userDataRoot, ownerKey))).toBe(false);
  });

  test("provider scope keeps certificates, convergence failures, and other providers' private mounts", async () => {
    await using f = await makeFixture();
    const ownerKey = "owner-scoped";
    const { certPath } = serviceCertificatePaths(f.paths.certsDir, ownerKey, "web");
    const landoCopy = join(
      privateMountsContainerDir(f.paths.roots.userDataRoot, ownerKey, "lando", "web"),
      "copy-a",
    );
    const dockerCopy = join(
      privateMountsContainerDir(f.paths.roots.userDataRoot, ownerKey, "docker", "web"),
      "copy-b",
    );
    await Bun.write(certPath, "cert");
    await Bun.write(landoCopy, "lando-secret");
    await Bun.write(dockerCopy, "docker-secret");
    const db = ServiceName.make("database");
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StateStore;
        yield* recordCredentialConvergence(store, ownerKey, [{ service: db, outcome: "failed" }], [db]);
        yield* retireAppRecords(ownerKey, { kind: "provider", providerId: ProviderId.make("lando") });
        const remembered = yield* readCredentialConvergenceFailures(store, ownerKey);
        expect(failedBefore(remembered, db)).toBe(true);
      }).pipe(
        Effect.provide(eventLayer),
        Effect.provideService(PathsService, f.paths),
        Effect.provide(DiskStateStore.layerAt(f.paths.roots)),
      ),
    );

    expect(existsSync(certPath)).toBe(true);
    expect(existsSync(landoCopy)).toBe(false);
    expect(existsSync(dockerCopy)).toBe(true);
  });

  test("warns with LANDO_APP_RECORD_NOT_REMOVED and succeeds when private mount removal fails", async () => {
    await using f = await makeFixture();
    const ownerKey = "owner-unremovable";
    const privateMountsBase = join(f.paths.roots.userDataRoot, "private-mounts");
    await mkdir(f.paths.roots.userDataRoot, { recursive: true });
    // Placing a regular file at `private-mounts` makes rm(<base>/<ownerKey>) fail with ENOTDIR.
    await writeFile(privateMountsBase, "not-a-dir");
    const expectedPath = privateMountsOwnerDir(f.paths.roots.userDataRoot, ownerKey);
    const warnings: unknown[] = [];

    await Effect.runPromise(
      retireAppRecords(ownerKey, { kind: "app", roots: [] }).pipe(
        Effect.updateService(EventService, (events) => ({
          ...events,
          publish: (event) => {
            if (event._tag === "message.warn") warnings.push(event);
            return events.publish(event);
          },
        })),
        Effect.provide(eventLayer),
        Effect.provideService(PathsService, f.paths),
        Effect.provide(DiskStateStore.layerAt(f.paths.roots)),
      ),
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_APP_RECORD_NOT_REMOVED",
      body: expect.stringContaining(expectedPath),
      context: { path: expectedPath },
    });
  });

  test("keeps a run directory that still names a worker, and removes the settled one beside it", async () => {
    await using f = await makeFixture();
    const root = join(f.root, "gone");
    const live = f.paths.hostProxyRunDir("blog", root);
    const settled = f.paths.agentRelayRunDir("ssh", "blog", root);
    await Bun.write(join(live, "worker.json"), "{}");
    await Bun.write(join(settled, "socket"), "");

    await Effect.runPromise(
      retireAppRecords("owner-worker", { kind: "app", roots: [root] }).pipe(
        Effect.provide(fileSystemLayer),
        Effect.provide(eventLayer),
        Effect.provideService(PathsService, f.paths),
        Effect.provide(DiskStateStore.layerAt(f.paths.roots)),
      ),
    );

    expect(existsSync(live)).toBe(true);
    expect(existsSync(settled)).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "removes a gone app's run directory whose container-facing directory denies its own owner",
    async () => {
      // Given a run directory without a worker record, as an interrupted removal by an earlier Lando left it.
      await using f = await makeFixture();
      const root = join(f.root, "gone");
      const runDir = f.paths.hostProxyRunDir("blog", root);
      const containerDir = await ensureHostProxyContainerDirectory(runDir);
      await writeFile(join(containerDir, "credentials"), "{}");
      await chmod(containerDir, 0);
      try {
        // When the gone app's records are retired and applying the access rule restores the directory.
        await Effect.runPromise(
          retireAppRecords("owner-denied", { kind: "app", roots: [root] }).pipe(
            Effect.provide(fileSystemLayer),
            Effect.provide(eventServiceLayer),
            Effect.provideService(PrivateFileAccessService, {
              enforce: async (path) => {
                if (path === runDir) await chmod(containerDir, 0o711);
              },
              verify: async () => undefined,
            }),
            Effect.provideService(PathsService, f.paths),
            Effect.provide(DiskStateStore.layerAt(f.paths.roots)),
          ),
        );
        // Then nothing is left for the user to delete.
        expect(existsSync(runDir)).toBe(false);
      } finally {
        await chmod(containerDir, 0o711).catch(() => undefined);
      }
    },
  );

  const blockers = {
    "a live worker record": (paths, _owner, root) =>
      Bun.write(join(paths.hostProxyRunDir("blog", root), "worker.json"), "{}"),
    "worker logs": (paths) => Bun.write(paths.logsDir, "not a directory"),
    "shell history": (paths) => Bun.write(join(paths.roots.userDataRoot, "shell"), "not a directory"),
    "managed-file journals": (paths) =>
      Bun.write(join(paths.roots.userDataRoot, "managed-files"), "not a directory"),
    certificates: (paths) => Bun.write(join(paths.certsDir, "services"), "not a directory"),
    "private copies": (paths) =>
      Bun.write(join(paths.roots.userDataRoot, "private-mounts"), "not a directory"),
    "credential failures": (paths) =>
      Bun.write(join(paths.roots.userDataRoot, "credential-convergence-failures"), "not a directory"),
    "config upgrade states": (paths) =>
      Bun.write(join(paths.roots.userDataRoot, "config-upgrades.json"), "{broken"),
  } satisfies Record<string, (paths: LandoPaths, owner: string, root: string) => Promise<unknown>>;

  test.each(Object.entries(blockers))(
    "keeps the command cache that apps:gc finds the app by while %s cannot be removed",
    async (_label, block) => {
      await using f = await makeFixture();
      const root = join(f.root, "gone");
      const commands = appCommandCachePath(f.paths.roots.userCacheRoot, "blog", root);
      await Bun.write(commands, "index");
      await block(f.paths, "owner-blocked", root);

      await Effect.runPromise(
        retireAppRecords("owner-blocked", { kind: "app", roots: [root] }).pipe(
          Effect.provide(fileSystemLayer),
          Effect.provide(eventLayer),
          Effect.provideService(PathsService, f.paths),
          Effect.provide(DiskStateStore.layerAt(f.paths.roots)),
        ),
      );

      expect(existsSync(commands)).toBe(true);
    },
  );

  test.skipIf(process.platform === "win32")(
    "removes the command cache only after the compiled tooling cache",
    async () => {
      await using f = await makeFixture();
      const root = join(f.root, "gone");
      const commands = appCommandCachePath(f.paths.roots.userCacheRoot, "blog", root);
      const tooling = appToolingCompilationCachePath(f.paths.roots.userCacheRoot, root);
      await Bun.write(commands, "index");
      await Bun.write(tooling, "compiled");
      await chmod(dirname(tooling), 0o500);
      try {
        const warnings = await Effect.runPromise(retireGone(f, root));
        expect(warnings).toMatchObject([{ context: { path: dirname(tooling) } }]);
        expect(existsSync(commands)).toBe(true);
      } finally {
        await chmod(dirname(tooling), 0o700);
      }
    },
  );

  const retireGone = (f: Awaited<ReturnType<typeof makeFixture>>, root: string) =>
    Effect.gen(function* () {
      const events = yield* EventService;
      yield* retireAppRecords("owner-gone", { kind: "app", roots: [root] });
      return (yield* events.query("message.warn")).filter(
        ({ code }) => code === "LANDO_APP_RECORD_NOT_REMOVED",
      );
    }).pipe(
      Effect.provide(fileSystemLayer),
      Effect.provide(eventLayer),
      Effect.provideService(PathsService, f.paths),
      Effect.provide(DiskStateStore.layerAt(f.paths.roots)),
    );

  test("forgets a gone app's config upgrades, keeps other apps', and never advises deleting the shared file", async () => {
    await using f = await makeFixture();
    const gone = join(f.root, "gone");
    const kept = join(f.root, "kept");
    const states = (root: string) =>
      readConfigUpgradeStates(root).pipe(
        Effect.provide(eventLayer),
        Effect.provide(DiskStateStore.layerAt(f.paths.roots)),
      );
    await Effect.runPromise(
      Effect.forEach([gone, kept], (root) => dismissConfigUpgrade(root, "example.a")).pipe(
        Effect.provide(DiskStateStore.layerAt(f.paths.roots)),
      ),
    );

    expect(await Effect.runPromise(retireGone(f, gone))).toEqual([]);
    expect(await Effect.runPromise(states(gone))).toEqual({});
    expect(await Effect.runPromise(states(kept))).toEqual({ "example.a": "dismissed" });

    const file = join(f.paths.roots.userDataRoot, "config-upgrades.json");
    await writeFile(file, JSON.stringify({ version: 99, data: {} }), { mode: 0o600 });
    const warnings = await Effect.runPromise(retireGone(f, kept));
    expect(warnings).toMatchObject([{ context: { path: file } }]);
    expect(warnings[0]?.remediation).not.toContain("Remove that path");
  });

  test("leaves managed-file state that a newer Lando wrote, and says how to clear it", async () => {
    await using f = await makeFixture();
    const root = join(f.root, "gone");
    const directory = dirname(f.paths.managedFileLedger(`gone-${sha256Hex(root)}`));
    const journal = join(directory, "transaction.json");
    await mkdir(directory, { recursive: true });
    await writeFile(journal, JSON.stringify({ version: 99, data: {} }), { mode: 0o600 });

    const warnings = await Effect.runPromise(retireGone(f, root));

    expect(existsSync(journal)).toBe(true);
    expect(warnings).toMatchObject([
      { context: { path: journal }, remediation: expect.stringContaining("newer Lando") },
    ]);
  });

  test.each([
    ["host-proxy", "host-proxy-worker"],
    ["SSH agent", "agent-relay-worker"],
  ] as const)("keeps a %s run directory whose worker starts while retirement waits", async (kind, label) => {
    await using f = await makeFixture();
    const root = join(f.root, "gone");
    const directory =
      kind === "host-proxy"
        ? f.paths.hostProxyRunDir("blog", root)
        : f.paths.agentRelayRunDir("ssh", "blog", root);
    const record = join(directory, "worker.json");
    await mkdir(directory, { recursive: true });

    const warnings = await Effect.runPromise(
      Effect.gen(function* () {
        const retiring = yield* withDetachedWorkerLock(
          { path: record, label, paths: f.paths.roots, privateFileAccess: ownerOnlyFileAccess },
          () =>
            Effect.gen(function* () {
              const fiber = yield* retireGone(f, root).pipe(Effect.forkDetach({ startImmediately: true }));
              yield* Effect.sleep(100);
              expect(existsSync(directory)).toBe(true);
              yield* Effect.promise(() => writeFile(record, "{}"));
              return fiber;
            }),
        );
        return yield* Fiber.join(retiring);
      }),
    );

    expect(existsSync(record)).toBe(true);
    expect(warnings).toMatchObject([{ context: { path: directory } }]);
  });
});
