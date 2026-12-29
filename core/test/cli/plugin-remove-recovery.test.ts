import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pluginImplementationIdentity } from "@lando/engine/plugins/implementation-identity";
import { readInstalledPluginRegistry } from "@lando/engine/plugins/installed-registry";
import { makePluginTrustStore } from "@lando/engine/plugins/trust-store";
import { ConfigService, PluginTrustStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { pluginRemove } from "../../src/cli/commands/plugin-remove.ts";
import { readStoredPluginCommandInputs } from "../../src/cli/plugin-command-inputs-file.ts";
import { recordPluginCommandInputs } from "../../src/cli/plugin-command-inputs-store.ts";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "lando-remove-recovery-"));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

const noConfig = Effect.provideService(ConfigService, {
  load: Effect.die("plugins root was passed explicitly"),
  get: () => Effect.die("plugins root was passed explicitly"),
});

test.each(["commit-package", "commit-link", "rename-package"] as const)(
  "plugin removal preserves the right state after a %s failure",
  async (fault) => {
    const name = "@example/removable";
    const version = "1.2.3";
    const pluginsRoot = join(root, "plugins");
    const cacheRoot = join(root, "cache");
    const installDir = join(pluginsRoot, name);
    const linked = fault === "commit-link";
    const packageRoot = linked ? join(root, "checkout") : join(installDir, version);
    const registryPath = join(pluginsRoot, "registry.json");
    const toolingCache = join(cacheRoot, "apps", "tooling-removal", "commands.bin");
    const trust = makePluginTrustStore(join(root, "plugin-trust.yml"));
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(join(packageRoot, "index.js"), "export {};");
    if (linked) {
      await fs.mkdir(dirname(installDir), { recursive: true });
      await fs.symlink(packageRoot, installDir, process.platform === "win32" ? "junction" : "dir");
    }
    const record = {
      name,
      version,
      ...(linked
        ? { path: installDir, source: "linked" as const, linkedPath: packageRoot }
        : { path: packageRoot, source: "installed" as const }),
    };
    await fs.writeFile(registryPath, JSON.stringify({ [name]: record }));
    await fs.mkdir(dirname(toolingCache), { recursive: true });
    await fs.writeFile(toolingCache, "tooling cache");
    await Effect.runPromise(trust.trustPlugin(name));
    const implementation = await pluginImplementationIdentity(packageRoot);
    await Effect.runPromise(
      recordPluginCommandInputs({
        cacheRoot,
        implementation,
        specs: [["demo:run", { args: { file: { type: "string" } } }]],
      }),
    );
    const inputs = () => readStoredPluginCommandInputs(cacheRoot, implementation.realpath);
    expect(await inputs()).toMatchObject({
      commands: { "demo:run": { args: { file: { type: "string" } } } },
    });

    const run = (revokeTrust: boolean) =>
      Effect.runPromise(
        pluginRemove({
          name,
          pluginsRoot,
          cacheRoot,
          cwd: root,
          revokeTrust,
        }).pipe(noConfig, Effect.provideService(PluginTrustStore, trust), Effect.result),
      );
    const failedRename = fault === "rename-package";
    const original = fs.rename;
    let linkAtCommit: boolean | undefined;
    const rename = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (failedRename ? from === installDir : to === registryPath) {
        if (linked)
          linkAtCommit = await fs.lstat(installDir).then(
            () => true,
            () => false,
          );
        throw new Error("injected rename failure");
      }
      await original(from, to);
    });
    try {
      expect(await run(true)).toMatchObject({
        failure: {
          _tag: "PluginOperationError",
          reason: "io",
          ...(failedRename
            ? {
                message: expect.stringContaining(installDir),
                remediation: expect.stringContaining(`lando plugin:remove ${name}`),
              }
            : {}),
        },
      });
    } finally {
      rename.mockRestore();
    }

    expect(await fs.readFile(join(packageRoot, "index.js"), "utf8")).toBe("export {};");
    if (linked) {
      expect(linkAtCommit).toBe(false);
      expect(await fs.realpath(installDir)).toBe(await fs.realpath(packageRoot));
    }
    expect(await readInstalledPluginRegistry(pluginsRoot)).toEqual(failedRename ? {} : { [name]: record });
    expect(await Effect.runPromise(trust.isPluginTrusted(name))).toBe(!failedRename);
    if (failedRename) {
      await expect(fs.readFile(toolingCache)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await inputs()).toBeUndefined();
      expect(await run(false)).toMatchObject({ success: { removed: true, trustStatus: "none" } });
      await expect(fs.lstat(installDir)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(await fs.readFile(toolingCache, "utf8")).toBe("tooling cache");
      expect(await inputs()).toMatchObject({
        commands: { "demo:run": { args: { file: { type: "string" } } } },
      });
    }
  },
);

test.each([
  ["linked record", "@example/linked", "unsafe-destination"],
  ["legacy state", "@example/legacy", undefined],
  ["reserved spelling", "NODE_MODULES", undefined],
] as const)("plugin removal leaves the directory alone for %s", async (kind, name, reason) => {
  const pluginsRoot = join(root, "plugins");
  const path = join(pluginsRoot, name);
  const file = join(path, "state.json");
  const bytes = JSON.stringify({ version: 1, data: { keep: true } });
  await fs.mkdir(path, { recursive: true });
  await fs.writeFile(file, bytes);
  const registry =
    kind === "linked record"
      ? {
          [name]: {
            name,
            version: "1.0.0",
            path,
            source: "linked" as const,
            linkedPath: join(root, "checkout"),
          },
        }
      : {};
  await fs.writeFile(join(pluginsRoot, "registry.json"), JSON.stringify(registry));

  const remove = pluginRemove({
    name,
    pluginsRoot,
    cwd: root,
    cacheRoot: join(root, "cache"),
    confirm: () => Effect.die("must not ask to remove these files"),
  });
  const outcome = await Effect.runPromise(remove.pipe(noConfig, Effect.result));

  if (kind === "legacy state") expect(outcome).toMatchObject({ success: { removed: false } });
  else if (reason !== undefined)
    expect(outcome).toMatchObject({
      failure: { _tag: "PluginOperationError", reason, message: expect.stringContaining(path) },
    });
  else expect(outcome).toMatchObject({ failure: { _tag: "PluginManifestError" } });
  expect(await fs.readFile(file, "utf8")).toBe(bytes);
  expect(await readInstalledPluginRegistry(pluginsRoot)).toEqual(registry);
});

test("a plugin installed through another spelling of the data root is confirmed and deleted", async () => {
  const name = "@example/aliased";
  const version = "1.2.3";
  const real = join(root, "real");
  const alias = join(root, "alias");
  const packageRoot = join(real, name, version);
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(join(packageRoot, "index.js"), "export {};");
  await fs.writeFile(
    join(real, "registry.json"),
    JSON.stringify({ [name]: { name, version, path: packageRoot } }),
  );
  await fs.symlink(real, alias, process.platform === "win32" ? "junction" : "dir");
  let confirmed: string | undefined;

  const result = await Effect.runPromise(
    pluginRemove({
      name,
      pluginsRoot: alias,
      cacheRoot: join(root, "cache"),
      cwd: root,
      confirm: (removal) =>
        Effect.sync(() => {
          confirmed = removal.entry?.version;
        }),
    }).pipe(noConfig),
  );

  expect(confirmed).toBe(version);
  expect(result.removed).toBe(true);
  expect(await readInstalledPluginRegistry(real)).toEqual({});
  expect(await fs.readdir(real)).not.toContain("@example");
});
