import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths, privateMountsOwnerDir, privateMountsServiceDir } from "@lando/paths";
import { ProviderId, ServiceName } from "@lando/sdk/schema";
import { EventService, PathsService, StateStore } from "@lando/sdk/services";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect } from "effect";
import { retireAppRecords } from "../../src/lifecycle/app-records.ts";
import {
  failedBefore,
  readCredentialConvergenceFailures,
  recordCredentialConvergence,
} from "../../src/lifecycle/credential-convergence-failures.ts";
import { serviceCertificatePaths } from "../../src/lifecycle/service-certificate-paths.ts";
import { layer as eventLayer } from "../../src/services/event-service.ts";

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
      privateMountsServiceDir(f.paths.roots.userDataRoot, ownerKey, "lando", "web"),
      "copy-a",
    );
    const dockerCopy = join(
      privateMountsServiceDir(f.paths.roots.userDataRoot, ownerKey, "docker", "web"),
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
        yield* retireAppRecords(ownerKey, { kind: "app" });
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
      privateMountsServiceDir(f.paths.roots.userDataRoot, ownerKey, "lando", "web"),
      "copy-a",
    );
    const dockerCopy = join(
      privateMountsServiceDir(f.paths.roots.userDataRoot, ownerKey, "docker", "web"),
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

  test("warns with LANDO_PRIVATE_MOUNTS_NOT_REMOVED and succeeds when private mount removal fails", async () => {
    await using f = await makeFixture();
    const ownerKey = "owner-unremovable";
    const privateMountsBase = join(f.paths.roots.userDataRoot, "private-mounts");
    await mkdir(f.paths.roots.userDataRoot, { recursive: true });
    // Placing a regular file at `private-mounts` makes rm(<base>/<ownerKey>) fail with ENOTDIR.
    await writeFile(privateMountsBase, "not-a-dir");
    const expectedPath = privateMountsOwnerDir(f.paths.roots.userDataRoot, ownerKey);
    const warnings: Array<{ readonly code?: string; readonly context?: unknown; readonly body: string }> = [];

    await Effect.runPromise(
      retireAppRecords(ownerKey, { kind: "app" }).pipe(
        Effect.updateService(EventService, (events) => ({
          ...events,
          publish: (event) => {
            if (event._tag === "message.warn") {
              warnings.push({ code: event.code, context: event.context, body: event.body });
            }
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
      code: "LANDO_PRIVATE_MOUNTS_NOT_REMOVED",
      context: { path: expectedPath },
    });
    expect(warnings[0]?.body).toContain(expectedPath);
  });
});
