import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as DataMoverService from "@lando/data-mover/service";
import { RedactionService } from "@lando/redaction/service";
import { ProviderId, planAppIdentity } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { makeHarness, plan } from "./destroy-progress-topology-support.ts";

test.each([
  ["running", {}, 0],
  ["idle", {}, 1],
  ["idle with --provider=docker", { providerId: ProviderId.make("docker") }, 1],
] as const)(
  "destroy --purge shares readiness across marked snapshots when their managed owner is %s",
  async (initial, options, expected) => {
    const harness = makeHarness();
    const paths = await Effect.runPromise(PathsService.pipe(Effect.provide(harness.layer)));
    const owner = planAppIdentity(plan);
    const { identity: engine } = podmanStorage("/run/managed.sock");
    const store = { app: plan.id, store: "database" };
    const dir = join(paths.ownerSnapshotsDir(owner.ownerKey), store.store);
    await mkdir(dir, { recursive: true });
    for (const id of ["first", "second"]) {
      const image = { id, digest: `sha256:${id}`, sizeBytes: 7 };
      const data = {
        ...image,
        owner,
        store,
        createdAt: "2026-05-15T00:00:00Z",
        native: { ...image, provider: "lando", format: "native", engine },
      };
      await writeFile(join(dir, `${id}.json`), JSON.stringify({ version: 4, data }));
    }
    let running = initial === "running";
    let preparations = 0;
    const removed: string[] = [];
    const ensureReady = Effect.sync(() => {
      preparations++;
      running = true;
    });
    const managed: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      id: "lando",
      getStatus: Effect.sync(() => ({ state: running ? ("running" as const) : ("idle" as const) })),
      ensureReady,
      readEngineIdentity: Effect.sync(() => (running ? engine : undefined)),
      inspectVolumeSnapshot: () =>
        running ? Effect.succeed({ engine, status: "present" }) : Effect.die("inspected an idle owner"),
      removeVolumeSnapshot: (ref, options) =>
        Effect.gen(function* () {
          if (options?.startRuntime !== false) yield* ensureReady;
          if (ref.engine?.fingerprint === engine.fingerprint) removed.push(ref.id);
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando"), ProviderId.make("docker")]),
      select: (id) => Effect.succeed(id === "lando" ? managed : { ...TestRuntimeProvider, id: "docker" }),
    });

    const result = await Effect.runPromise(
      withResolvedCwd(
        plan.root,
        destroyApp({ ...options, volumes: true, purgeSnapshots: true, yes: true }),
      ).pipe(
        Effect.provide(DataMoverService.layer),
        Effect.provideService(RuntimeProviderRegistry, registry),
        Effect.provide(DiskStateStore.layerAt(paths.roots)),
        Effect.provide(RedactionService.layer),
        Effect.provide(harness.layer),
      ),
    );

    expect(result.snapshotsRemoved).toBe(2);
    expect(removed.toSorted()).toEqual(["first", "second"]);
    expect(preparations).toBe(expected);
  },
);
