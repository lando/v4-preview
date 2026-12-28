import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { Effect } from "effect";
import { finalizePluginInstall, validatePluginManifest } from "../../src/operations/plugin-install.ts";

test("reports the offending key path when a plugin manifest contains an excess key", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-manifest-"));
  try {
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "@acme/lando-plugin-broken",
        version: "1.0.0",
        landoPlugin: { name: "@acme/lando-plugin-broken", version: "1.0.0", unsupported: true },
      }),
    );

    // When / Then
    await expect(validatePluginManifest(root)).rejects.toMatchObject({
      _tag: "PluginManifestError",
      issues: expect.arrayContaining([
        expect.objectContaining({ path: ["unsupported"], message: expect.any(String) }),
      ]),
      remediation: expect.any(String),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validates an existing plugin entry in an ordinary dot-prefixed source directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-dot-entry-"));
  try {
    await mkdir(join(root, "..src"));
    const entry = join(root, "..src", "index.js");
    await writeFile(entry, "export default {};\n");
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        landoPlugin: { name: "@acme/example", version: "1.0.0", api: 4, entry: "./..src/index.js" },
      }),
    );
    expect(await validatePluginManifest(root)).toMatchObject({ entry });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("restores previous registry bytes when install recording publishes then rejects", async () => {
  // Given an existing version, registry bytes, and a staged replacement
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-install-operation-"));
  const pluginsRoot = join(root, "plugins");
  const stagedPath = join(root, "staged");
  const entry = { name: "example", version: "2.0.0", path: join(pluginsRoot, "example", "2.0.0") };
  const previousPath = join(pluginsRoot, "example", "1.0.0");
  const registryPath = join(pluginsRoot, "registry.json");
  const registry = `{ "example": { "name": "example", "version": "1.0.0", "path": ${JSON.stringify(previousPath)} } }\n`;
  try {
    await mkdir(previousPath, { recursive: true });
    await mkdir(join(pluginsRoot, "example"), { recursive: true });
    await mkdir(stagedPath);
    await writeFile(registryPath, registry);

    // When a post-publication failure rejects the registry write
    await expect(
      Effect.runPromise(
        finalizePluginInstall(
          { pluginsRoot, entry, stagedPath, cacheRoot: join(root, "cache") },
          {
            writeFileAtomic: async (path, installed) => {
              await writeFileAtomic(path, installed);
              throw new Error("directory sync failed");
            },
          },
        ),
      ),
    ).rejects.toThrow("directory sync failed");

    // Then the prior version and exact registry bytes survive without the new package
    expect(await readFile(registryPath, "utf8")).toBe(registry);
    expect((await lstat(previousPath)).isDirectory()).toBe(true);
    await expect(lstat(entry.path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses to install over a linked plugin with a typed error and keeps the link", async () => {
  // Given a registry entry linked from a local checkout
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-install-linked-"));
  const pluginsRoot = join(root, "plugins");
  const registryPath = join(pluginsRoot, "registry.json");
  const linked = {
    example: {
      name: "example",
      version: "0.0.0",
      path: join(pluginsRoot, "example"),
      source: "linked",
      linkedPath: join(root, "checkout"),
    },
  };
  try {
    await mkdir(pluginsRoot, { recursive: true });
    await writeFile(registryPath, `${JSON.stringify(linked, null, 2)}\n`);
    const before = await readFile(registryPath, "utf8");

    // When an install of the same name is finalized
    const failure = await Effect.runPromise(
      Effect.flip(
        finalizePluginInstall({
          pluginsRoot,
          cacheRoot: join(root, "cache"),
          entry: { name: "example", version: "1.0.0", path: join(pluginsRoot, "example", "1.0.0") },
        }),
      ),
    );

    // Then it fails as a tagged error that names the unlink step, and the link is untouched
    expect(failure).toMatchObject({
      _tag: "PluginOperationError",
      commandId: "meta:plugin:add",
      pluginName: "example",
      reason: "linked-conflict",
    });
    expect(failure.remediation).toContain("lando meta:plugin:unlink example");
    expect(await readFile(registryPath, "utf8")).toBe(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("removes newly created scoped parent directories when registry commit fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-install-scoped-rollback-"));
  const pluginsRoot = join(root, "plugins");
  const stagedPath = join(root, "staged");
  const entry = {
    name: "@scope/example",
    version: "1.0.0",
    path: join(pluginsRoot, "@scope", "example", "1.0.0"),
  };
  try {
    await mkdir(pluginsRoot, { recursive: true });
    await mkdir(stagedPath);
    await expect(
      Effect.runPromise(
        finalizePluginInstall(
          { pluginsRoot, entry, stagedPath, cacheRoot: join(root, "cache") },
          {
            writeFileAtomic: async () => {
              throw new Error("disk full");
            },
          },
        ),
      ),
    ).rejects.toThrow("disk full");

    await expect(lstat(entry.path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(pluginsRoot, "@scope", "example"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(pluginsRoot, "@scope"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses to reactivate an existing target path that traverses a symlink", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-install-reactivate-symlink-"));
  const pluginsRoot = join(root, "plugins");
  const outside = join(root, "outside");
  try {
    await mkdir(pluginsRoot, { recursive: true });
    await mkdir(join(outside, "1.0.0"), { recursive: true });
    await symlink(outside, join(pluginsRoot, "example"), "dir");

    const failure = await Effect.runPromise(
      Effect.flip(
        finalizePluginInstall({
          pluginsRoot,
          cacheRoot: join(root, "cache"),
          entry: { name: "example", version: "1.0.0", path: join(pluginsRoot, "example", "1.0.0") },
        }),
      ),
    );
    expect(failure).toMatchObject({
      _tag: "PluginOperationError",
      commandId: "meta:plugin:add",
      pluginName: "example",
      reason: "unsafe-destination",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validatePluginManifest allows a missing entry inside a symlinked packageDir", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-manifest-symlink-root-"));
  const realPkg = join(root, "real-pkg");
  const aliasPkg = join(root, "alias-pkg");
  try {
    await mkdir(realPkg, { recursive: true });
    await writeFile(
      join(realPkg, "package.json"),
      JSON.stringify({
        name: "@acme/lando-plugin-symlink-root",
        version: "1.0.0",
        landoPlugin: { name: "@acme/lando-plugin-symlink-root", version: "1.0.0", api: 4, entry: "index.js" },
      }),
    );
    await symlink(realPkg, aliasPkg, "dir");

    const { manifest } = await validatePluginManifest(aliasPkg);
    expect(String(manifest.name)).toBe("@acme/lando-plugin-symlink-root");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finalizePluginInstall refuses symlinked and non-directory parent components as unsafe-destination", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-install-unsafe-parent-"));
  const pluginsRoot = join(root, "plugins");
  const outside = join(root, "outside");
  const staged = join(root, "staged");
  try {
    await mkdir(pluginsRoot, { recursive: true });
    await mkdir(join(outside, "pkg", "1.0.0"), { recursive: true });
    await mkdir(staged, { recursive: true });
    await symlink(outside, join(pluginsRoot, "@acme"), "dir");

    const symlinkFailure = await Effect.runPromise(
      Effect.flip(
        finalizePluginInstall({
          pluginsRoot,
          cacheRoot: join(root, "cache"),
          stagedPath: staged,
          entry: { name: "@acme/pkg", version: "1.0.0", path: join(pluginsRoot, "@acme", "pkg", "1.0.0") },
        }),
      ),
    );
    expect(symlinkFailure).toMatchObject({
      _tag: "PluginOperationError",
      pluginName: "@acme/pkg",
      reason: "unsafe-destination",
    });

    await rm(join(pluginsRoot, "@acme"));
    await writeFile(join(pluginsRoot, "@acme"), "not-a-directory");
    const fileFailure = await Effect.runPromise(
      Effect.flip(
        finalizePluginInstall({
          pluginsRoot,
          cacheRoot: join(root, "cache"),
          stagedPath: staged,
          entry: { name: "@acme/pkg", version: "1.0.0", path: join(pluginsRoot, "@acme", "pkg", "1.0.0") },
        }),
      ),
    );
    expect(fileFailure).toMatchObject({
      _tag: "PluginOperationError",
      pluginName: "@acme/pkg",
      reason: "unsafe-destination",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finalizePluginInstall migrates legacy state-only directories and restores them if registry commit fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-install-legacy-state-"));
  const pluginsRoot = join(root, "plugins");
  const legacyDir = join(pluginsRoot, "@acme", "pkg");
  const staged = join(root, "staged");
  const payload = JSON.stringify({ version: 1, data: { kept: true } });
  try {
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, "state.json"), payload);
    await mkdir(staged, { recursive: true });
    await writeFile(join(staged, "index.js"), "export {};\n");

    const failure = await Effect.runPromise(
      Effect.flip(
        finalizePluginInstall(
          {
            pluginsRoot,
            cacheRoot: join(root, "cache"),
            stagedPath: staged,
            entry: { name: "@acme/pkg", version: "1.0.0", path: join(pluginsRoot, "@acme", "pkg", "1.0.0") },
          },
          {
            writeFileAtomic: async () => {
              throw new Error("injected registry failure");
            },
          },
        ),
      ),
    );
    expect(failure).toMatchObject({ _tag: "PluginOperationError", reason: "io" });
    expect(await Bun.file(join(legacyDir, "state.json")).text()).toBe(payload);
    expect(await Bun.file(join(root, "plugin-state", "@acme", "pkg", "state.json")).exists()).toBe(false);

    // Retry with working registry commit: legacy state migrates cleanly to plugin-state/.
    await mkdir(staged, { recursive: true });
    await writeFile(join(staged, "index.js"), "export {};\n");
    await Effect.runPromise(
      finalizePluginInstall({
        pluginsRoot,
        cacheRoot: join(root, "cache"),
        stagedPath: staged,
        entry: { name: "@acme/pkg", version: "1.0.0", path: join(pluginsRoot, "@acme", "pkg", "1.0.0") },
      }),
    );
    expect(await Bun.file(join(root, "plugin-state", "@acme", "pkg", "state.json")).text()).toBe(payload);
    expect(await Bun.file(join(pluginsRoot, "@acme", "pkg", "1.0.0", "index.js")).text()).toBe(
      "export {};\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
