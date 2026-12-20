import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeManagedFileBatches } from "@lando/managed-file/batch";
import { makeSnapshotBoundary } from "@lando/managed-file/snapshot-boundary";
import { makeLandoPaths } from "@lando/paths";
import { ManagedFileTransactionError } from "@lando/sdk/errors";
import { ConfigService, LandofileService, PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Layer, Result } from "effect";
import { withResolvedCwd } from "../src/app-resolution.ts";
import { acquireLandofileRootLayers, inspectLandofileRootLayers } from "../src/root-compile.ts";
import { layer, loadLandofileFile, loadLandofileLayers } from "../src/service.ts";
import { interleavedTemplatePlugin, snapshotBoundaryWithReadiness } from "./snapshot-boundary-fixture.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

const testStateStoreLayer = Layer.succeed(StateStore, makeTestLandofileStateStore());

const withApp = async (run: (root: string) => Promise<void>) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-snapshot-load-")));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const recoveryConflict = (root: string) =>
  new ManagedFileTransactionError({
    reason: "conflict",
    phase: "recover",
    path: root,
    cause: "invariant",
    conflicting: [".lando.yml"],
    remediation: "Resolve the conflicting target before retrying.",
  });

const batchOptions = (root: string) => ({
  journalRoot: () => join(root, "data"),
  privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
});

test.each(["explicit", "default"] as const)("%s boundary refuses read-only recovery", async (boundary) => {
  await withApp(async (root) => {
    const options = batchOptions(root);
    const batches = makeManagedFileBatches({
      ...options,
      checkpoint: (point) =>
        point === "committing" ? Effect.fail("stop before publishing any targets") : Effect.void,
    });
    const interrupted = await Effect.runPromise(
      batches
        .run({
          appRoot: root,
          operations: [{ kind: "create", path: ".lando.yml", content: "name: pending\n" }],
        })
        .pipe(Effect.result),
    );
    expect(Result.isFailure(interrupted) && interrupted.failure.reason).toBe("checkpoint");

    const canonical = join(root, ".lando.yml");
    const userDataRoot = boundary === "default" ? options.journalRoot() : join(root, "empty-data");
    const result = await Effect.runPromise(
      loadLandofileLayers(root, canonical, {
        readOnly: true,
        ports: makeTestLandofilePorts(root),
        templates: { modules: [] },
        ...(boundary === "explicit" ? { snapshotBoundary: makeSnapshotBoundary(options) } : {}),
      }).pipe(
        Effect.provideService(PathsService, makeLandoPaths({ userDataRoot })),
        Effect.provideService(PrivateFileAccessService, options.privateFileAccess),
        Effect.result,
      ),
    );

    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "ManagedFileTransactionError",
      reason: "pending-transaction",
      phase: "inspect",
      pending: [".lando.yml"],
    });
    expect(await Bun.file(canonical).exists()).toBe(false);
  });
});

test("loads repaired layers when recovery changes the file set before enumeration", async () => {
  await withApp(async (root) => {
    // Given: a partial canonical file and recovery that repairs both layers.
    const canonical = join(root, ".lando.yml");
    await writeFile(canonical, "name: [partial\n");
    const roots: string[] = [];
    const snapshotBoundary = snapshotBoundaryWithReadiness({
      ensureConsistent: (appRoot: string) =>
        Effect.promise(async () => {
          roots.push(appRoot);
          await writeFile(canonical, "name: repaired\n");
          await writeFile(join(root, ".lando.local.yml"), "name: repaired-local\n");
        }),
    });

    // When
    const result = await Effect.runPromise(
      loadLandofileLayers(root, canonical, {
        ports: makeTestLandofilePorts(root),
        templates: { modules: [] },
        snapshotBoundary,
      }),
    );

    // Then: the new local layer participates, and the partial YAML was not parsed.
    expect(result.document.name).toBe("repaired-local");
    expect(roots).toEqual([root]);
  });
});

test("preserves a recovery conflict before reading a missing file set", async () => {
  await withApp(async (root) => {
    // Given
    const failure = recoveryConflict(root);

    // When
    const result = await Effect.runPromise(
      loadLandofileLayers(root, join(root, ".lando.yml"), {
        ports: makeTestLandofilePorts(root),
        templates: { modules: [] },
        snapshotBoundary: snapshotBoundaryWithReadiness({ ensureConsistent: () => Effect.fail(failure) }),
      }).pipe(
        Effect.provideService(
          ConfigService,
          ConfigService.of({
            load: Effect.die("Global configuration must not be read before recovery"),
            get: () => Effect.die("Global configuration must not be read before recovery"),
          }),
        ),
        Effect.result,
      ),
    );

    // Then
    expect(Result.isFailure(result) && result.failure).toBe(failure);
  });
});

test("discovery uses the snapshot boundary captured by its layer", async () => {
  await withApp(async (root) => {
    // Given
    await writeFile(join(root, ".lando.yml"), "name: guarded\n");
    const failure = recoveryConflict(root);
    const live = layer({
      ports: makeTestLandofilePorts(root),
      templates: { modules: [] },
      snapshotBoundary: snapshotBoundaryWithReadiness({ ensureConsistent: () => Effect.fail(failure) }),
    }).pipe(Layer.provide(testStateStoreLayer));
    const service = await Effect.runPromise(
      Layer.build(live).pipe(
        Effect.map((context) => Context.get(context, LandofileService)),
        Effect.scoped,
      ),
    );

    // When: no services are provided to discover itself.
    const result = await Effect.runPromise(withResolvedCwd(root, service.discover).pipe(Effect.result));

    // Then
    expect(Result.isFailure(result) && result.failure).toBe(failure);
  });
});

test("loads a clean file set using the default snapshot boundary", async () => {
  await withApp(async (root) => {
    // Given
    const canonical = join(root, ".lando.yml");
    await writeFile(canonical, "name: unit-caller\n");

    // When
    const result = await Effect.runPromise(loadLandofileLayers(root, canonical));

    // Then
    expect(result.document.name).toBe("unit-caller");
  });
});

test("preserves a recovery conflict before reading a single Landofile file", async () => {
  await withApp(async (root) => {
    // Given
    const canonical = join(root, ".lando.yml");
    await writeFile(canonical, "name: unguarded\n");
    const failure = recoveryConflict(root);

    // When
    const result = await Effect.runPromise(
      loadLandofileFile(canonical, undefined, {
        ports: makeTestLandofilePorts(root),
        templates: { modules: [] },
        snapshotBoundary: snapshotBoundaryWithReadiness({ ensureConsistent: () => Effect.fail(failure) }),
      }).pipe(Effect.result),
    );

    // Then
    expect(Result.isFailure(result) && result.failure).toBe(failure);
  });
});

test("recovers the cwd file set before walking to a parent Landofile", async () => {
  await withApp(async (root) => {
    // Given: cwd has no Landofile yet, but a parent does, and recovery would create cwd's file.
    const child = join(root, "app");
    await mkdir(child);
    await writeFile(join(root, ".lando.yml"), "name: parent\n");
    const roots: string[] = [];
    const live = layer({
      ports: makeTestLandofilePorts(child),
      templates: { modules: [] },
      snapshotBoundary: snapshotBoundaryWithReadiness({
        ensureConsistent: (appRoot) =>
          Effect.promise(async () => {
            roots.push(appRoot);
            if (appRoot === child) await writeFile(join(child, ".lando.yml"), "name: child\n");
          }),
      }),
    }).pipe(Layer.provide(testStateStoreLayer));
    const service = await Effect.runPromise(
      Layer.build(live).pipe(
        Effect.map((context) => Context.get(context, LandofileService)),
        Effect.scoped,
      ),
    );

    // When
    const result = await Effect.runPromise(withResolvedCwd(child, service.discover));

    // Then: recovery at cwd is consulted first and the parent file is not consumed.
    expect(result.document.name).toBe("child");
    expect(roots[0]).toBe(child);
  });
});

for (const [operation, readLayers] of [
  ["acquire", acquireLandofileRootLayers],
  ["inspect", inspectLandofileRootLayers],
] as const) {
  test.each([1, 2])(`${operation} rejects mixed layers after %d interleaved commit(s)`, async (commits) => {
    await withApp(async (root) => {
      const options = batchOptions(root);
      const batches = makeManagedFileBatches(options);
      const canonical = (generation: number) => `template: interleave\nname: canonical-${generation}\n`;
      const local = (generation: number) => `name: local-${generation}\n`;
      await writeFile(join(root, ".lando.yml"), canonical(0));
      await writeFile(join(root, ".lando.local.yml"), local(0));
      let generation = 0;
      // Canonical bytes have been captured but the local layer has not been read yet.
      const plugin = interleavedTemplatePlugin(async () => {
        if (generation >= commits) return;
        generation++;
        await Effect.runPromise(
          batches.run({
            appRoot: root,
            operations: [
              { kind: "write", path: ".lando.yml", content: canonical(generation) },
              { kind: "write", path: ".lando.local.yml", content: local(generation) },
            ],
          }),
        );
      });
      const result = await Effect.runPromise(
        readLayers(root, {
          snapshotBoundary: makeSnapshotBoundary(options),
          templates: { modules: [plugin] },
        }).pipe(Effect.result),
      );

      if (commits === 1) {
        expect(Result.isSuccess(result) && result.success.sources.map(({ source }) => source.value)).toEqual([
          { name: "canonical-1" },
          { name: "local-1" },
        ]);
      } else {
        expect(Result.isFailure(result) && result.failure).toMatchObject({
          _tag: "ManagedFileTransactionError",
          reason: "conflict",
          phase: "inspect",
          path: root,
        });
      }
    });
  });
}
