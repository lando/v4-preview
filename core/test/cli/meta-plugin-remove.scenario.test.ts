import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { makePluginTrustStore } from "@lando/engine/plugins/trust-store";
import { ConfigService, PluginTrustStore, ProcessRunner } from "@lando/sdk/services";
import type { NpmPackument, NpmRegistryTransport } from "@lando/source-acquisition";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Cause, Effect, type Exit, Layer } from "effect";
import { pluginAdd } from "../../src/cli/commands/plugin-add.ts";
import { pluginRemove, renderPluginRemoveResult } from "../../src/cli/commands/plugin-remove.ts";
import { processRunnerFor } from "../_support/process-runner.ts";

let userDataRoot: string;

const fakeConfigService = (dataRoot: string) =>
  Layer.succeed(
    ConfigService,
    ConfigService.of({
      load: Effect.succeed({}),
      get: <K extends string>(key: K) =>
        Effect.succeed(key === "userDataRoot" ? (dataRoot as never) : (undefined as never)),
      getEffective: () => Effect.succeed({} as never),
    } as never),
  );

const pluginAddLayer = (dataRoot: string) =>
  Layer.mergeAll(
    fakeConfigService(dataRoot),
    Layer.succeed(
      ProcessRunner,
      processRunnerFor(() => Effect.succeed({ exitCode: 0 })),
    ),
    Layer.succeed(PluginTrustStore, makePluginTrustStore(join(dataRoot, "plugin-trust.yml"))),
    makeTestStateStore().layer,
  );

const makeNpmTarball = async (files: Readonly<Record<string, string>>): Promise<Uint8Array> => {
  const stage = await mkdtemp(join(tmpdir(), "lando-plugin-remove-tar-"));
  const pkg = join(stage, "package");
  const out = join(stage, "archive.tgz");
  try {
    await mkdir(pkg, { recursive: true });
    for (const [rel, fileContent] of Object.entries(files)) {
      const target = join(pkg, rel);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, fileContent);
    }
    const proc = Bun.spawn({
      cmd: ["tar", "-czf", out, "-C", stage, "package"],
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(`tar failed: ${stderr}`);
    return new Uint8Array(await Bun.file(out).arrayBuffer());
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
};

const sha512Sri = (bytes: Uint8Array): string =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

const packumentFor = (packageName: string, bytes: Uint8Array, version = "1.2.3"): NpmPackument => ({
  "dist-tags": { latest: version },
  versions: {
    [version]: {
      dist: {
        tarball: `https://registry.example/${packageName}/-/${packageName.split("/").pop()}-${version}.tgz`,
        integrity: sha512Sri(bytes),
      },
    },
  },
});

const clientFor = (
  packument: NpmPackument | undefined,
  tarball: Uint8Array,
  calls?: Array<string>,
  tarballCalls?: Array<string>,
): NpmRegistryTransport => ({
  registryFor: () => "https://registry.example/",
  packument: async (name) => {
    calls?.push(name);
    return packument;
  },
  tarball: async (input) => {
    tarballCalls?.push(input.dist.tarball);
    return tarball;
  },
});

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

const readInstalledRegistry = async (): Promise<
  Record<string, { readonly path: string; readonly version: string }>
> =>
  JSON.parse(await readFile(join(userDataRoot, "plugins", "registry.json"), "utf8")) as Record<
    string,
    { readonly path: string; readonly version: string }
  >;

beforeEach(async () => {
  userDataRoot = await mkdtemp(join(tmpdir(), "lando-plugin-remove-"));
});

afterEach(async () => {
  if (userDataRoot !== undefined) await rm(userDataRoot, { recursive: true, force: true });
});

const failureError = (exit: Exit.Exit<unknown, unknown>): unknown => {
  if (exit._tag !== "Failure") throw new Error("expected failure");
  const found = Cause.findErrorOption(exit.cause);
  if (found._tag !== "Some") throw new Error(`expected tagged failure, got ${Cause.pretty(exit.cause)}`);
  return found.value;
};

describe("meta:plugin:remove command", () => {
  test("a failed registry commit leaves the registered package intact", async () => {
    const name = "@lando/plugin-php";
    const pluginsRoot = join(userDataRoot, "plugins");
    const registryPath = join(pluginsRoot, "registry.json");
    const path = join(pluginsRoot, name, "1.2.3");
    const packageFile = join(path, "index.js");
    await mkdir(path, { recursive: true });
    await writeFile(packageFile, "export {};");
    await writeFile(registryPath, JSON.stringify({ [name]: { name, version: "1.2.3", path } }));

    const renameFile = fs.rename;
    const rename = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === registryPath) throw new Error("registry destination refused the write");
      await renameFile(from, to);
    });
    try {
      const exit = await Effect.runPromiseExit(
        pluginRemove({ name, pluginsRoot, cwd: userDataRoot }).pipe(
          Effect.provide(fakeConfigService(userDataRoot)),
        ),
      );

      expect(failureError(exit)).toMatchObject({ _tag: "PluginOperationError", reason: "io" });
      expect((await readInstalledRegistry())[name]?.path).toBe(path);
      expect(await Bun.file(packageFile).text()).toBe("export {};");
    } finally {
      rename.mockRestore();
    }
  });

  test("a cleanup failure after quarantine does not fail removal", async () => {
    const name = "@lando/plugin-php";
    const pluginsRoot = join(userDataRoot, "plugins");
    const path = join(pluginsRoot, name, "1.2.3");
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "index.js"), "export {};");
    await writeFile(
      join(pluginsRoot, "registry.json"),
      JSON.stringify({ [name]: { name, version: "1.2.3", path } }),
    );

    const removeFile = fs.rm;
    const cleanup = spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (typeof target === "string" && basename(target).startsWith(".removing-"))
        throw new Error("retired directory cannot be deleted yet");
      await removeFile(target, options);
    });
    try {
      const result = await Effect.runPromise(
        pluginRemove({ name, pluginsRoot, cwd: userDataRoot }).pipe(
          Effect.provide(fakeConfigService(userDataRoot)),
        ),
      );

      expect(result.removed).toBe(true);
      expect(await readInstalledRegistry()).toEqual({});
      expect(await exists(path)).toBe(false);
      const retired = (await readdir(pluginsRoot)).filter((name) => name.startsWith(".removing-"));
      expect(retired).toHaveLength(1);
      expect(await Bun.file(join(pluginsRoot, ...retired, "1.2.3", "index.js")).text()).toBe("export {};");
    } finally {
      cleanup.mockRestore();
    }
  });

  test.each(["remove", "add"] as const)(
    "plugin:%s recovers an install after removal is killed at quarantine",
    async (retry) => {
      const name = "@lando/plugin-php";
      const version = "1.2.3";
      const pluginsRoot = join(userDataRoot, "plugins");
      const path = join(pluginsRoot, name, version);
      const packageJson = JSON.stringify({
        name,
        version,
        landoPlugin: { name, version, api: 4, entry: "index.js" },
      });
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "package.json"), packageJson);
      await writeFile(join(path, "index.js"), "export const original = true;");
      await writeFile(
        join(pluginsRoot, "registry.json"),
        JSON.stringify({ [name]: { name, version, path } }),
      );
      const options = { name, pluginsRoot, cacheRoot: join(userDataRoot, "cache"), cwd: userDataRoot };

      const proc = Bun.spawn({
        cmd: [
          process.execPath,
          "-e",
          `
        import { spyOn } from "bun:test";
        import * as fs from "node:fs/promises";
        import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
        import { pluginRemove } from ${JSON.stringify(import.meta.resolve("../../src/cli/commands/plugin-remove.ts"))};
        const rename = fs.rename;
        spyOn(fs, "rename").mockImplementation(async (from, to) => {
          if (from === ${JSON.stringify(dirname(path))}) {
            console.log("quarantine");
            process.kill(process.pid, "SIGKILL");
          }
          await rename(from, to);
        });
        await Effect.runPromise(pluginRemove(${JSON.stringify(options)}));
      `,
        ],
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(stdout.trim(), stderr).toBe("quarantine");
      expect(code).not.toBe(0);
      if (process.platform !== "win32") expect(proc.signalCode).toBe("SIGKILL");
      expect(await readInstalledRegistry()).toEqual({});
      expect(await Bun.file(join(path, "index.js")).text()).toBe("export const original = true;");

      if (retry === "remove") {
        const result = await Effect.runPromise(
          pluginRemove(options).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
        );
        expect(result.removed).toBe(true);
        expect(await Bun.file(join(path, "index.js")).exists()).toBe(false);
        expect(await readInstalledRegistry()).toEqual({});
      } else {
        const bytes = await makeNpmTarball({ "package.json": packageJson, "index.js": "export {};" });
        const installed = await Effect.runPromise(
          pluginAdd({
            ...options,
            spec: `${name}@${version}`,
            trust: true,
            npmRegistry: clientFor(packumentFor(name, bytes), bytes),
          }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
        );
        expect(installed.entry).toBe(path);
        expect((await readInstalledRegistry())[name]?.path).toBe(path);
        expect(await Bun.file(join(path, "index.js")).text()).toBe("export const original = true;");
      }
    },
  );

  test("reports a no-op when the plugin is not installed", async () => {
    const result = await Effect.runPromise(
      pluginRemove({ name: "@lando/plugin-ghost" }).pipe(Effect.provide(fakeConfigService(userDataRoot))),
    );
    expect(result.removed).toBe(false);
    expect(renderPluginRemoveResult(result)).toContain("not-installed");
  });

  test("rejects path-traversal names without touching the target", async () => {
    const sentinel = join(userDataRoot, "DO_NOT_DELETE.txt");
    await writeFile(sentinel, "sentinel");

    const exit = await Effect.runPromiseExit(
      pluginRemove({ name: "../../../../etc" }).pipe(Effect.provide(fakeConfigService(userDataRoot))),
    );
    expect(exit._tag).toBe("Failure");
    expect(await Bun.file(sentinel).text()).toBe("sentinel");
  });

  test("rejects npm-illegal characters (semicolons, slashes) in plugin names", async () => {
    const exit = await Effect.runPromiseExit(
      pluginRemove({ name: "@evil/../escape" }).pipe(Effect.provide(fakeConfigService(userDataRoot))),
    );
    expect(exit._tag).toBe("Failure");
  });

  test("rejects the reserved package.json name before removing the managed root manifest", async () => {
    const pluginsRoot = join(userDataRoot, "plugins");
    const manifestPath = join(pluginsRoot, "package.json");
    await mkdir(pluginsRoot, { recursive: true });
    await writeFile(manifestPath, '{"name":"lando-plugin-root"}');

    const exit = await Effect.runPromiseExit(
      pluginRemove({ name: "package.json" }).pipe(Effect.provide(fakeConfigService(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(manifestPath)).toBe(true);
    expect(await Bun.file(manifestPath).text()).toBe('{"name":"lando-plugin-root"}');
    if (exit._tag === "Failure") {
      const cause = JSON.stringify(exit.cause);
      expect(cause).toContain("reserved");
      expect(cause).toContain("managed plugins root");
    }
  });

  test("rejects the reserved node_modules name before removing the shared tree", async () => {
    const sharedRoot = join(userDataRoot, "plugins", "node_modules");
    await mkdir(sharedRoot, { recursive: true });
    await writeFile(join(sharedRoot, "package.json"), '{"name":"lando-plugin-root"}');

    const exit = await Effect.runPromiseExit(
      pluginRemove({ name: "node_modules" }).pipe(Effect.provide(fakeConfigService(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(sharedRoot)).toBe(true);
    if (exit._tag === "Failure") {
      const cause = JSON.stringify(exit.cause);
      expect(cause).toContain("reserved");
      expect(cause).toContain("shared");
    }
  });

  test("rejects the reserved registry.json name before removing the managed registry", async () => {
    const pluginsRoot = join(userDataRoot, "plugins");
    const registryPath = join(pluginsRoot, "registry.json");
    await mkdir(pluginsRoot, { recursive: true });
    await writeFile(registryPath, '{"@lando/plugin-php":{"name":"@lando/plugin-php"}}');

    const exit = await Effect.runPromiseExit(
      pluginRemove({ name: "registry.json" }).pipe(Effect.provide(fakeConfigService(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(registryPath)).toBe(true);
    expect(await Bun.file(registryPath).text()).toBe('{"@lando/plugin-php":{"name":"@lando/plugin-php"}}');
    if (exit._tag === "Failure") {
      const cause = JSON.stringify(exit.cause);
      expect(cause).toContain("reserved");
      expect(cause).toContain("managed plugins root");
    }
  });

  test("reports retained persistent trust by default and revokes it with --revoke-trust", async () => {
    const pluginDir = join(userDataRoot, "plugins", "@lando/plugin-php", "1.2.3");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "package.json"), `{"name":"@lando/plugin-php"}`);

    const trustStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    await Effect.runPromise(trustStore.trustPlugin("@lando/plugin-php"));
    const kept = await Effect.runPromise(
      pluginRemove({
        name: "@lando/plugin-php",
      }).pipe(
        Effect.provideService(PluginTrustStore, trustStore),
        Effect.provide(fakeConfigService(userDataRoot)),
      ),
    );
    expect(kept).toEqual({ pluginName: "@lando/plugin-php", removed: true, trustStatus: "retained" });
    expect(await Effect.runPromise(trustStore.isPluginTrusted("@lando/plugin-php"))).toBe(true);
    expect(renderPluginRemoveResult(kept)).toContain("lando plugin:trust revoke @lando/plugin-php");

    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "package.json"), `{"name":"@lando/plugin-php"}`);
    const revoked = await Effect.runPromise(
      pluginRemove({
        name: "@lando/plugin-php",
        revokeTrust: true,
      }).pipe(
        Effect.provideService(PluginTrustStore, trustStore),
        Effect.provide(fakeConfigService(userDataRoot)),
      ),
    );
    expect(revoked).toEqual({ pluginName: "@lando/plugin-php", removed: true, trustStatus: "revoked" });
    expect(await Effect.runPromise(trustStore.isPluginTrusted("@lando/plugin-php"))).toBe(false);
    expect(renderPluginRemoveResult(revoked)).toContain("Trust grant revoked.");
  });

  test("invalidates app tooling caches after removing a plugin", async () => {
    const pluginDir = join(userDataRoot, "plugins", "@lando/plugin-php", "1.2.3");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "package.json"), `{"name":"@lando/plugin-php"}`);
    const cacheRoot = await mkdtemp(join(tmpdir(), "lando-plugin-remove-cache-"));
    try {
      const toolingCacheDir = join(cacheRoot, "apps", "tooling-removefixture");
      await mkdir(toolingCacheDir, { recursive: true });
      await writeFile(join(toolingCacheDir, "commands.bin"), "stale tooling cache");

      await Effect.runPromise(
        pluginRemove({
          name: "@lando/plugin-php",
          cacheRoot,
        }).pipe(Effect.provide(fakeConfigService(userDataRoot))),
      );

      expect(await Bun.file(join(toolingCacheDir, "commands.bin")).exists()).toBe(false);
    } finally {
      await rm(cacheRoot, { recursive: true, force: true });
    }
  });

  test("invalidates app tooling caches when reconciling a stale missing plugin", async () => {
    const pluginsRoot = join(userDataRoot, "plugins");
    await mkdir(pluginsRoot, { recursive: true });
    await writeFile(
      join(pluginsRoot, "registry.json"),
      `${JSON.stringify({
        "@lando/plugin-php": {
          name: "@lando/plugin-php",
          version: "1.2.3",
          path: join(pluginsRoot, "@lando/plugin-php", "1.2.3"),
        },
      })}\n`,
    );
    const cacheRoot = await mkdtemp(join(tmpdir(), "lando-plugin-remove-cache-"));
    try {
      const toolingCacheDir = join(cacheRoot, "apps", "tooling-stalefixture");
      await mkdir(toolingCacheDir, { recursive: true });
      await writeFile(join(toolingCacheDir, "commands.bin"), "stale tooling cache");

      const result = await Effect.runPromise(
        pluginRemove({ name: "@lando/plugin-php", cacheRoot }).pipe(
          Effect.provide(fakeConfigService(userDataRoot)),
        ),
      );

      expect(result.removed).toBe(false);
      expect(await Bun.file(join(toolingCacheDir, "commands.bin")).exists()).toBe(false);
    } finally {
      await rm(cacheRoot, { recursive: true, force: true });
    }
  });

  test("preserves plugin files and a corrupt installed registry during removal", async () => {
    const pluginsRoot = join(userDataRoot, "plugins");
    const pluginDir = join(pluginsRoot, "@lando/plugin-php", "1.2.3");
    const registryPath = join(pluginsRoot, "registry.json");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "package.json"), `{"name":"@lando/plugin-php"}`);
    await writeFile(registryPath, "not json");

    const exit = await Effect.runPromiseExit(
      pluginRemove({
        name: "@lando/plugin-php",
      }).pipe(Effect.provide(fakeConfigService(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(pluginDir)).toBe(true);
    expect(await Bun.file(join(pluginDir, "package.json")).text()).toBe(`{"name":"@lando/plugin-php"}`);
    expect(await Bun.file(registryPath).text()).toBe("not json");
  });

  test("reconciles a stale registry entry when plugin files are already gone", async () => {
    const pluginsRoot = join(userDataRoot, "plugins");
    await mkdir(pluginsRoot, { recursive: true });
    await writeFile(
      join(pluginsRoot, "registry.json"),
      `${JSON.stringify(
        {
          "@lando/plugin-php": {
            name: "@lando/plugin-php",
            version: "1.2.3",
            path: join(pluginsRoot, "@lando/plugin-php", "1.2.3"),
          },
        },
        null,
        2,
      )}\n`,
    );

    const result = await Effect.runPromise(
      pluginRemove({
        name: "@lando/plugin-php",
      }).pipe(Effect.provide(fakeConfigService(userDataRoot))),
    );

    expect(result.removed).toBe(false);
    expect(await readInstalledRegistry()).toEqual({});
  });

  test("removes a default npm-installed plugin from the versioned directory", async () => {
    const bytes = await makeNpmTarball({
      "package.json": JSON.stringify({
        name: "@lando/plugin-php",
        version: "1.2.3",
        landoPlugin: {
          name: "@lando/plugin-php",
          version: "1.2.3",
          api: 4,
          entry: "index.js",
        },
      }),
      "index.js": "module.exports = {};\n",
    });
    const installResult = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-php", bytes), bytes, []),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    const versionedDir = installResult.entry;
    expect(await exists(versionedDir)).toBe(true);
    expect(await readInstalledRegistry()).toMatchObject({
      "@lando/plugin-php": { path: versionedDir, version: "1.2.3" },
    });

    const result = await Effect.runPromise(
      pluginRemove({
        name: "@lando/plugin-php",
        revokeTrust: true,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(result).toEqual({ pluginName: "@lando/plugin-php", removed: true, trustStatus: "revoked" });
    expect(await exists(versionedDir)).toBe(false);
    expect(await exists(join(userDataRoot, "plugins", "@lando"))).toBe(false);
    expect(await readInstalledRegistry()).toEqual({});
  });

  test("refuses to remove a versioned plugin spec referenced by the active Landofile", async () => {
    const appRoot = await mkdtemp(join(tmpdir(), "lando-plugin-remove-app-"));
    const pluginDir = join(userDataRoot, "plugins", "@lando/plugin-php", "1.2.3");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "package.json"), `{"name":"@lando/plugin-php"}`);
    await writeFile(
      join(appRoot, ".lando.yml"),
      ["name: versioned-plugin-ref-app", "plugins:", "  - @lando/plugin-php@1.2.3", "services: {}", ""].join(
        "\n",
      ),
    );

    try {
      const exit = await Effect.runPromiseExit(
        pluginRemove({
          name: "@lando/plugin-php",
          cwd: appRoot,
        }).pipe(Effect.provide(fakeConfigService(userDataRoot))),
      );

      expect(exit._tag).toBe("Failure");
      expect(await exists(pluginDir)).toBe(true);
      if (exit._tag === "Failure") {
        const cause = JSON.stringify(exit.cause);
        expect(cause).toContain("active Landofile");
        expect(cause).toContain("versioned-plugin-ref-app");
      }
    } finally {
      await rm(appRoot, { recursive: true, force: true });
    }
  });

  test("refuses to remove a plugin referenced by the active Landofile", async () => {
    const appRoot = await mkdtemp(join(tmpdir(), "lando-plugin-remove-app-"));
    const pluginDir = join(userDataRoot, "plugins", "@lando/plugin-php", "1.2.3");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "package.json"), `{"name":"@lando/plugin-php"}`);
    await writeFile(
      join(appRoot, ".lando.yml"),
      ["name: plugin-ref-app", "plugins:", "  - '@lando/plugin-php'", "services: {}", ""].join("\n"),
    );

    try {
      const exit = await Effect.runPromiseExit(
        pluginRemove({
          name: "@lando/plugin-php",
          cwd: appRoot,
        }).pipe(Effect.provide(fakeConfigService(userDataRoot))),
      );

      expect(exit._tag).toBe("Failure");
      expect(await exists(pluginDir)).toBe(true);
      if (exit._tag === "Failure") {
        const cause = JSON.stringify(exit.cause);
        expect(cause).toContain("active Landofile");
        expect(cause).toContain("plugin-ref-app");
        expect(cause).toContain(".lando.yml");
      }
    } finally {
      await rm(appRoot, { recursive: true, force: true });
    }
  });

  test("reports retained trustStatus for uninstalled trusted plugin and revokes even when pluginsRoot is absent", async () => {
    const trustStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    await Effect.runPromise(trustStore.trustPlugin("@lando/never-installed"));

    const kept = await Effect.runPromise(
      pluginRemove({ name: "@lando/never-installed" }).pipe(
        Effect.provide(
          Layer.mergeAll(
            fakeConfigService(userDataRoot),
            Layer.succeed(PluginTrustStore, trustStore),
            makeTestStateStore().layer,
          ),
        ),
      ),
    );
    expect(kept).toEqual({
      pluginName: "@lando/never-installed",
      removed: false,
      trustStatus: "retained",
    });

    const revoked = await Effect.runPromise(
      pluginRemove({ name: "@lando/never-installed", revokeTrust: true }).pipe(
        Effect.provide(
          Layer.mergeAll(
            fakeConfigService(userDataRoot),
            Layer.succeed(PluginTrustStore, trustStore),
            makeTestStateStore().layer,
          ),
        ),
      ),
    );
    expect(revoked).toEqual({
      pluginName: "@lando/never-installed",
      removed: false,
      trustStatus: "revoked",
    });
    expect(await Effect.runPromise(trustStore.isPluginTrusted("@lando/never-installed"))).toBe(false);
  });

  test("removes a dangling symlink entry and refuses to traverse a symlinked scope directory", async () => {
    const pluginsRoot = join(userDataRoot, "plugins");
    await mkdir(join(pluginsRoot, "@dangling"), { recursive: true });
    const danglingEntry = join(pluginsRoot, "@dangling", "plug");
    await symlink(join(userDataRoot, "gone-checkout"), danglingEntry, "dir");

    const removed = await Effect.runPromise(
      pluginRemove({ name: "@dangling/plug" }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(removed).toEqual({ pluginName: "@dangling/plug", removed: true, trustStatus: "none" });
    expect(await exists(join(pluginsRoot, "@dangling"))).toBe(false);

    const outside = join(userDataRoot, "outside");
    await mkdir(join(outside, "victim"), { recursive: true });
    await symlink(outside, join(pluginsRoot, "@escape"), "dir");
    const exit = await Effect.runPromiseExit(
      pluginRemove({ name: "@escape/victim" }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(failureError(exit)).toMatchObject({
      _tag: "PluginOperationError",
      commandId: "meta:plugin:remove",
      reason: "unsafe-destination",
    });
    expect(await exists(join(outside, "victim"))).toBe(true);
  });

  test("ignores tampered registry.json paths pointing to reserved files or other plugins", async () => {
    const pluginsRoot = join(userDataRoot, "plugins");
    const otherPluginDir = join(pluginsRoot, "@acme", "other", "1.0.0");
    await mkdir(otherPluginDir, { recursive: true });
    await writeFile(join(otherPluginDir, "index.js"), "export {};\n");
    const registryPath = join(pluginsRoot, "registry.json");
    await writeFile(
      registryPath,
      JSON.stringify({
        "@acme/other": { name: "@acme/other", version: "1.0.0", path: otherPluginDir },
        "@acme/tampered": { name: "@acme/tampered", version: "1.0.0", path: otherPluginDir },
        "@acme/meta": { name: "@acme/meta", version: "1.0.0", path: registryPath },
      }),
    );

    await Effect.runPromise(
      pluginRemove({ name: "@acme/tampered" }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    await Effect.runPromise(
      pluginRemove({ name: "@acme/meta" }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(await exists(otherPluginDir)).toBe(true);
    expect(await exists(registryPath)).toBe(true);
  });
});
