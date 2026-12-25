import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

import { preparePluginAuthoring, sdkVendorFileName } from "../../src/plugins/authoring-kit";
import { stageWorkspaceFiles } from "../../src/plugins/authoring-kit/stage-workspace-files";
import { createSourceKit, managedPackageJson } from "./fixtures/authoring-kit-fixture";

describe("plugin authoring install", () => {
  test("drains at most eight workspace writes and reports the first input error", async () => {
    const files = Array.from({ length: 9 }, (_, i) => ({ path: `nm/pkg/file-${i}` }));
    const first = Promise.withResolvers<void>();
    const later = Promise.withResolvers<void>();
    const last = Promise.withResolvers<void>();
    const started: string[] = [];
    const firstError = new Error("first in payload");
    const staging = stageWorkspaceFiles(files, (file) => {
      started.push(file.path);
      if (started.length === 2) return first.promise;
      if (started.length === 5) return later.promise;
      return last.promise;
    });
    let finished = false;
    const outcome = staging.catch((error: unknown) => {
      finished = true;
      return error;
    });
    expect(started).toEqual(files.slice(0, 8).map(({ path }) => path));
    later.reject(new Error("first to fail"));
    first.reject(firstError);
    await Bun.sleep(0);
    expect(finished).toBe(false);
    last.resolve();
    expect(await outcome).toBe(firstError);
    expect(started).toHaveLength(8);
  });

  test.each([
    ["nm/pkg/a", "nm/pkg/a"],
    ["nm/pkg/A", "nm/pkg/a"],
    ["nm/pkg/a", "nm/pkg/a/b"],
    ["nm/Pkg/a", "nm/pkg/b"],
    ["nm/pkg/a", "nm/pkg/nested/../a"],
    ["nm/pkg/file-long-name", "nm/pkg/FILE-L~1"],
    ["nm/pkg/name", "nm/pkg/CON.txt"],
  ])("stages overlapping paths %s and %s in input order", async (first, second) => {
    const release = Promise.withResolvers<void>();
    const writes: string[] = [];
    const staging = stageWorkspaceFiles([{ path: first }, { path: second }], async ({ path }) => {
      writes.push(path);
      await release.promise;
    });
    expect(writes).toEqual([first]);
    release.resolve();
    await staging;
    expect(writes).toEqual([first, second]);
  });

  test("leaves a project without Lando's SDK pin alone", async () => {
    // Given: a project that declares the SDK from the registry, not from Lando's vendor directory.
    const root = await mkdtemp(join(tmpdir(), "authoring-unmanaged-"));
    try {
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({ name: "manual", dependencies: { "@lando/sdk": "^4.0.0" } }),
      );

      // When
      const state = await Effect.runPromise(preparePluginAuthoring(root));

      // Then: nothing is prepared and nothing is written.
      expect(state).toEqual({ kind: "unmanaged", pluginRoot: root });
      expect(await readdir(root)).toEqual(["package.json"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("installs every kit package and the vendored SDK", async () => {
    // Given: an empty managed project.
    const root = await mkdtemp(join(tmpdir(), "authoring-cold-"));
    const kit = createSourceKit();
    try {
      await writeFile(join(root, "package.json"), managedPackageJson(kit));

      // When
      const state = await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));

      // Then: the project holds exactly what the kit declared.
      expect(state).toMatchObject({ kind: "managed", changed: true });
      const nodeModules = join(root, "node_modules");
      expect(await Bun.file(join(nodeModules, "effect/package.json")).json()).toMatchObject({
        version: "4.2.1",
      });
      expect(await Bun.file(join(nodeModules, "@lando/sdk/package.json")).json()).toMatchObject({
        name: "@lando/sdk",
      });
      expect(await Bun.file(join(root, "vendor", sdkVendorFileName(kit.sdkDigest))).exists()).toBe(true);
      expect(await Bun.file(join(nodeModules, "@lando/sdk/.lando-authoring-sdk.json")).json()).toMatchObject({
        digest: kit.sdkDigest,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps a warm project untouched and never reads the payload again", async () => {
    // Given: a project prepared once by this kit.
    const root = await mkdtemp(join(tmpdir(), "authoring-warm-"));
    let reads = 0;
    const kit = createSourceKit({
      onPayload: () => {
        reads += 1;
      },
    });
    try {
      await writeFile(join(root, "package.json"), managedPackageJson(kit));
      await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));
      const installed = await lstat(join(root, "node_modules/effect/package.json"));

      // When
      const state = await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));

      // Then: the second run reports no change, installs nothing, and leaves bytes in place.
      expect(state).toEqual({
        kind: "managed",
        pluginRoot: root,
        descriptor: kit.descriptor,
        changed: false,
      });
      expect(reads).toBe(1);
      expect((await lstat(join(root, "node_modules/effect/package.json"))).mtimeMs).toBe(installed.mtimeMs);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("restores a package directory that disappeared", async () => {
    // Given: a prepared project whose Effect package was removed.
    const root = await mkdtemp(join(tmpdir(), "authoring-repair-"));
    const kit = createSourceKit();
    try {
      await writeFile(join(root, "package.json"), managedPackageJson(kit));
      await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));
      await rm(join(root, "node_modules/effect"), { recursive: true, force: true });

      // When
      const state = await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));

      // Then: only the missing package is written again.
      expect(state).toMatchObject({ kind: "managed", changed: true });
      expect(await Bun.file(join(root, "node_modules/effect/index.js")).exists()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("removes a staging directory left by an interrupted install", async () => {
    // Given: a staging directory an interrupted run never cleaned up.
    const root = await mkdtemp(join(tmpdir(), "authoring-interrupted-"));
    const kit = createSourceKit();
    const stale = join(
      root,
      "node_modules/.lando-plugin-authoring.stage-4242-6c1f5a0e-1111-4222-8333-944455556666",
    );
    const unrelated = join(root, "node_modules/.lando-plugin-authoring.stage-notes");
    try {
      await writeFile(join(root, "package.json"), managedPackageJson(kit));
      await mkdir(stale, { recursive: true });
      await writeFile(join(stale, "partial"), "half written");
      await mkdir(unrelated, { recursive: true });
      await writeFile(join(unrelated, "keep"), "not Lando's");

      // When
      await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));

      // Then: the abandoned staging directory goes, a directory Lando cannot have made stays.
      await expect(lstat(stale)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await Bun.file(join(unrelated, "keep")).exists()).toBe(true);
      expect(await Bun.file(join(root, "node_modules/effect/index.js")).exists()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("publishes every earlier package complete when a later one cannot be installed", async () => {
    // Given: a kit whose last package is missing from the payload.
    const root = await mkdtemp(join(tmpdir(), "authoring-partial-"));
    const kit = createSourceKit({
      packages: [
        { name: "effect", version: "4.2.1" },
        { name: "@types/bun", version: "1.4.5" },
        { name: "typescript", version: "7.0.2" },
        { name: "@lando/sdk", version: "0.0.0" },
        { name: "compiler", version: "1.0.0" },
      ],
      executables: ["nm/typescript/lib/tsc"],
      omit: ["nm/compiler/package.json"],
    });
    try {
      await writeFile(join(root, "package.json"), managedPackageJson(kit));

      // When
      await expect(Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }))).rejects.toThrow();

      // Then: the packages that were published are usable, compiler mode included.
      if (process.platform !== "win32")
        expect((await lstat(join(root, "node_modules/typescript/lib/tsc"))).mode & 0o111).not.toBe(0);
      expect(await Bun.file(join(root, "node_modules/effect/package.json")).exists()).toBe(true);
      expect(await Bun.file(join(root, "node_modules/compiler/package.json")).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "repairs a compiler shim that lost its executable mode",
    async () => {
      // Given: a prepared project whose shim was restored without its mode.
      const root = await mkdtemp(join(tmpdir(), "authoring-shim-repair-"));
      const kit = createSourceKit({
        packages: [
          { name: "effect", version: "4.2.1" },
          { name: "@types/bun", version: "1.4.5" },
          { name: "typescript", version: "7.0.2" },
          { name: "@lando/sdk", version: "0.0.0" },
        ],
        executables: ["nm/typescript/lib/tsc"],
      });
      try {
        await writeFile(join(root, "package.json"), managedPackageJson(kit));
        await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));
        const shim = join(root, "node_modules/.bin/tsc");
        await chmod(shim, 0o644);

        // When
        const state = await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));

        // Then: the content is untouched and only the mode is restored.
        expect(state).toMatchObject({ kind: "managed", changed: true });
        const repaired = await lstat(shim);
        expect(repaired.mode & 0o111).not.toBe(0);
        expect(await Bun.file(shim).text()).toContain("/../typescript/lib/tsc");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names the project when its folder cannot be written to",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "authoring-refused-"));
      const kit = createSourceKit();
      try {
        await writeFile(join(root, "package.json"), managedPackageJson(kit));
        await chmod(root, 0o555);
        expect(
          await Effect.runPromise(Effect.flip(preparePluginAuthoring(root, { source: kit.source }))),
        ).toMatchObject({ _tag: "FileIoError", reason: "permission-denied", path: root });
      } finally {
        await chmod(root, 0o700);
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "restores the POSIX executable bit on the native compiler",
    async () => {
      // Given: a kit that ships a native executable.
      const root = await mkdtemp(join(tmpdir(), "authoring-exec-"));
      const kit = createSourceKit({
        packages: [
          { name: "effect", version: "4.2.1" },
          { name: "@types/bun", version: "1.4.5" },
          { name: "typescript", version: "7.0.2" },
          { name: "@lando/sdk", version: "0.0.0" },
          { name: "compiler", version: "1.0.0" },
        ],
        executables: ["nm/compiler/lib/tsc"],
      });
      try {
        await writeFile(join(root, "package.json"), managedPackageJson(kit));

        // When
        await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));

        // Then: the extracted file is executable, not owner-readable only.
        expect((await lstat(join(root, "node_modules/compiler/lib/tsc"))).mode & 0o111).not.toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
