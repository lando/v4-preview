import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeLandoPaths, privateMountsContainerDir, privateMountsOwnerDir } from "@lando/paths";
import { ProviderId, ServiceName } from "@lando/sdk/schema";
import { EventService, type LandoPaths, PathsService, StateStore } from "@lando/sdk/services";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect } from "effect";
import { appCommandCachePath, appToolingCompilationCachePath } from "../../src/cache/paths.ts";
import { retireAppRecords } from "../../src/lifecycle/app-records.ts";
import {
  failedBefore,
  readCredentialConvergenceFailures,
  recordCredentialConvergence,
} from "../../src/lifecycle/credential-convergence-failures.ts";
import { serviceCertificatePaths } from "../../src/lifecycle/service-certificate-paths.ts";
import { layer as eventLayer } from "../../src/services/event-service.ts";
import { layer as fileSystemLayer } from "../../src/services/file-system.ts";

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

  const blockers = {
    "a live worker record": (paths, _owner, root) =>
      Bun.write(join(paths.hostProxyRunDir("blog", root), "worker.json"), "{}"),
    "worker logs": (paths) => Bun.write(paths.logsDir, "not a directory"),
    "shell history": (paths) => Bun.write(join(paths.roots.userDataRoot, "shell"), "not a directory"),
    "managed-file journals": (paths) =>
      Bun.write(join(paths.roots.userDataRoot, "managed-files"), "not a directory"),
    "the include record": (paths) => Bun.write(join(paths.roots.userCacheRoot, "sources"), "not a directory"),
    certificates: (paths) => Bun.write(join(paths.certsDir, "services"), "not a directory"),
    "private copies": (paths) =>
      Bun.write(join(paths.roots.userDataRoot, "private-mounts"), "not a directory"),
    "credential failures": (paths) =>
      Bun.write(join(paths.roots.userDataRoot, "credential-convergence-failures"), "not a directory"),
    "the compiled tooling cache": async (paths, _owner, root) => {
      const directory = dirname(appToolingCompilationCachePath(paths.roots.userCacheRoot, root));
      await Bun.write(join(directory, "worker.json"), "{}");
    },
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
});
