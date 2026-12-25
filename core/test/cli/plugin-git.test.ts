import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readInstalledPluginRegistry } from "@lando/engine/plugins/installed-registry";
import { makePluginTrustStore } from "@lando/engine/plugins/trust-store";
import { makeGitTransport } from "@lando/git/transport";
import { InteractionService, PluginTrustStore, ProcessRunner, StateStore } from "@lando/sdk/services";
import {
  type TestSourceStore,
  disposeTestSourceStore,
  makeTestProcessRunner,
  makeTestSourceStore,
} from "@lando/source-acquisition/testing";
import { Effect, Layer } from "effect";
import { pluginAdd } from "../../src/cli/commands/plugin-add";
import { makePluginUpdateRunner } from "../../src/cli/commands/update-plugins";
import { createGitRepository } from "../_support/git-repository";
import { processRunnerFor } from "../_support/process-runner";
import { emptyConfigServiceLayer } from "./agent-env-test-config";

const stores: TestSourceStore[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map(disposeTestSourceStore));
});

const name = "@example/feature";
const files = (content: string, pluginName = name) => ({
  "packages/plugin/package.json": JSON.stringify({
    name: pluginName,
    version: "1.0.0",
    scripts: { postinstall: "fixture" },
    landoPlugin: {
      name: pluginName,
      version: "1.0.0",
      api: 4,
      entry: "index.js",
      requires: { "@lando/core": "^4.0.0" },
    },
  }),
  "packages/plugin/index.js": content,
});

async function fixture(onScript?: (cwd: string, pluginsRoot: string) => Promise<void>) {
  const sources = await makeTestSourceStore({ git: makeGitTransport(makeTestProcessRunner()) });
  stores.push(sources);
  const root = dirname(sources.root);
  const repo = await createGitRepository(root, "plugins.git", [
    { kind: "commit", message: "Initial plugin", files: files("first") },
    { kind: "git", args: ["checkout", "-qb", "release"] },
  ]);
  const pluginsRoot = join(root, "plugins");
  const trust = makePluginTrustStore(join(root, "trust.yml"));
  const scripts: string[] = [];
  const layer = Layer.mergeAll(
    emptyConfigServiceLayer,
    Layer.succeed(PluginTrustStore, trust),
    Layer.succeed(StateStore, sources.stateStore),
    Layer.succeed(
      ProcessRunner,
      processRunnerFor(({ cwd }) =>
        Effect.promise(async () => {
          scripts.push(await readFile(join(cwd ?? "", "index.js"), "utf8"));
          await writeFile(join(cwd ?? "", "built"), "yes");
          await onScript?.(cwd ?? "", pluginsRoot);
          return { exitCode: 0 };
        }),
      ),
    ),
  );
  const url = pathToFileURL(repo.bare).href;
  const options = {
    spec: `git+${url}@release#packages/plugin`,
    pluginsRoot,
    cacheRoot: join(root, "cache"),
    sources: sources.store,
    nonInteractive: true,
  };
  const registryCalls: string[] = [];
  const update = async (trustGit: readonly string[] = [], dryRun = false) => {
    const run = await Effect.runPromise(
      makePluginUpdateRunner({
        pluginsRoot,
        cacheRoot: options.cacheRoot,
        sources: sources.store,
        userDataRoot: root,
        trustGit,
        registryClient: {
          registryFor: () => "https://registry.invalid/",
          packument: async (pkg) => {
            registryCalls.push(pkg);
            return {};
          },
          tarball: async () => {
            throw new Error("Unexpected registry download");
          },
        },
      }).pipe(Effect.provide(layer)),
    );
    return Effect.runPromise(
      run({
        currentCoreVersion: "4.1.0",
        targetCoreVersion: "4.1.0",
        combined: false,
        dryRun,
      }),
    );
  };
  return { root, repo, url, options, trust, scripts, layer, update, registryCalls };
}

test("Git requires new consent despite npm and authoring grants, even with postinstall", async () => {
  const f = await fixture();
  await Effect.runPromise(f.trust.trustPlugin(name));
  await Effect.runPromise(f.trust.trustAuthoringRoot(f.root));
  const error = await Effect.runPromise(pluginAdd(f.options).pipe(Effect.provide(f.layer), Effect.flip));
  expect(error).toMatchObject({ _tag: "PluginTrustRequiredError", plugin: name, reason: "non-interactive" });
  expect(f.scripts).toEqual([]);
  expect(await readInstalledPluginRegistry(f.options.pluginsRoot)).toEqual({});
});

test("Git runs trusted postinstall on a private copy without granting npm trust", async () => {
  const f = await fixture();
  const result = await Effect.runPromise(
    pluginAdd({ ...f.options, trust: true }).pipe(Effect.provide(f.layer)),
  );
  expect(result).toMatchObject({
    pluginName: name,
    trustSource: "flag",
    trustScope: "install-only",
    gitCommit: f.repo.commits[0],
  });
  expect(f.scripts).toEqual(["first"]);
  expect(await readFile(join(result.entry, "built"), "utf8")).toBe("yes");
  expect((await readInstalledPluginRegistry(f.options.pluginsRoot))[name]).toMatchObject({
    path: result.entry,
    git: { spec: f.options.spec, commit: f.repo.commits[0] },
  });
  expect(await Effect.runPromise(f.trust.isPluginTrusted(name))).toBe(false);
  const refusal = await Effect.runPromise(pluginAdd(f.options).pipe(Effect.provide(f.layer), Effect.flip));
  expect(refusal).toMatchObject({ _tag: "PluginTrustRequiredError", plugin: name });
});

test("interactive consent is for one Git install, even when repeating the same commit", async () => {
  const f = await fixture();
  const messages: string[] = [];
  const install = (answer: boolean) =>
    pluginAdd({
      ...f.options,
      nonInteractive: false,
    }).pipe(
      Effect.provideService(InteractionService, {
        id: "test-git-trust",
        isInteractive: Effect.succeed(true),
        prompt: () => Effect.die("unexpected prompt"),
        promptAll: () => Effect.die("unexpected promptAll"),
        confirm: ({ message }) =>
          Effect.sync(() => {
            messages.push(message);
            return answer;
          }),
        select: () => Effect.die("unexpected select"),
        secret: () => Effect.die("unexpected secret"),
      }),
      Effect.provide(f.layer),
    );
  const installed = await Effect.runPromise(install(true));
  expect(installed).toMatchObject({ trustSource: "prompt", trustScope: "install-only" });
  expect(messages[0]).toContain(`${name}@1.0.0`);
  expect(messages[0]).toContain("starting with its postinstall script");
  expect(messages[0]).toContain("Postinstall script: fixture");
  expect(await Effect.runPromise(install(false).pipe(Effect.flip))).toMatchObject({
    _tag: "PluginTrustRequiredError",
    plugin: name,
    reason: "declined",
  });
  expect((await readInstalledPluginRegistry(f.options.pluginsRoot))[name]?.path).toBe(installed.entry);
  expect(f.scripts).toEqual(["first"]);
  expect(await Effect.runPromise(f.trust.isPluginTrusted(name))).toBe(false);
});

test.each(["../outside", "node_modules", "registry.json"])(
  "bad Git plugin name %s fails before execution",
  async (badName) => {
    const f = await fixture();
    await f.repo.advance([{ kind: "commit", files: files("unsafe", badName), message: "Bad name" }]);
    const error = await Effect.runPromise(
      pluginAdd({ ...f.options, trust: true }).pipe(Effect.provide(f.layer), Effect.flip),
    );
    expect(error).toMatchObject({ _tag: "PluginManifestError" });
    expect(f.scripts).toEqual([]);
    expect(await readInstalledPluginRegistry(f.options.pluginsRoot)).toEqual({});
  },
);

test("an escaping Git package symlink cannot supply a host manifest", async () => {
  const f = await fixture();
  await symlink(f.root, join(f.root, "plugins.git-worktree", "escape"), "dir");
  await f.repo.advance([{ kind: "commit", files: {}, message: "Escaping package symlink" }]);
  const error = await Effect.runPromise(
    pluginAdd({
      ...f.options,
      trust: true,
      spec: `${f.url}@release#escape/plugins.git-worktree/packages/plugin`,
    }).pipe(Effect.provide(f.layer), Effect.flip),
  );
  expect(error).toMatchObject({ _tag: "PluginPackageOperationError", operation: "extract" });
  expect(f.scripts).toEqual([]);
});

test("a Git package names the symbolic link that refuses it", async () => {
  const f = await fixture();
  await symlink("index.js", join(f.root, "plugins.git-worktree", "packages/plugin/alias.js"));
  await f.repo.advance([{ kind: "commit", files: {}, message: "Package symlink" }]);
  const error = await Effect.runPromise(
    pluginAdd({ ...f.options, trust: true }).pipe(Effect.provide(f.layer), Effect.flip),
  );
  expect(error).toMatchObject({
    _tag: "PluginPackageOperationError",
    operation: "extract",
    detail: expect.stringContaining("alias.js"),
  });
});

test("a scope symlink cannot redirect Git publication into a linked checkout", async () => {
  const f = await fixture();
  const checkout = join(f.root, "checkout");
  await mkdir(checkout);
  await mkdir(f.options.pluginsRoot);
  await symlink(checkout, join(f.options.pluginsRoot, "@example"), "dir");
  const error = await Effect.runPromise(
    pluginAdd({ ...f.options, trust: true }).pipe(Effect.provide(f.layer), Effect.flip),
  );
  expect(error).toMatchObject({
    _tag: "PluginOperationError",
    commandId: "meta:plugin:add",
    reason: "unsafe-destination",
  });
  expect(await readdir(checkout)).toEqual([]);
  expect(await readInstalledPluginRegistry(f.options.pluginsRoot)).toEqual({});
});

test.each([
  "git+https://user:secret-canary@example.test/plugin.git",
  "https://example.test/plugin.git?token=secret-canary",
  "file:///not-a-repo.git@--upload-pack=secret-canary",
  "file:///not-a-repo.git#../secret-canary",
])("invalid Git source is refused without echoing credentials: %s", async (spec) => {
  const sources = await makeTestSourceStore();
  stores.push(sources);
  const error = await Effect.runPromise(
    pluginAdd({
      spec,
      pluginsRoot: join(dirname(sources.root), "plugins"),
      sources: sources.store,
      trust: true,
    }).pipe(
      Effect.provide(emptyConfigServiceLayer),
      Effect.provideService(StateStore, sources.stateStore),
      Effect.provideService(ProcessRunner, makeTestProcessRunner()),
      Effect.flip,
    ),
  );
  expect(error).toMatchObject({
    _tag: "CommandInputValidationError",
    target: "meta:plugin:add",
    field: "spec",
    reason: "unsupported",
  });
  expect(JSON.stringify(error)).not.toContain("secret-canary");
});

test("Git ref drift during postinstall is left intact rather than overwritten by a stale update", async () => {
  const f = await fixture(async (cwd, pluginsRoot) => {
    if ((await readFile(join(cwd, "index.js"), "utf8")) !== "second") return;
    const entry = (await readInstalledPluginRegistry(pluginsRoot))[name];
    if (entry?.git === undefined) throw new Error("Missing Git install");
    await writeFile(
      join(pluginsRoot, "registry.json"),
      JSON.stringify({
        [name]: { ...entry, git: { ...entry.git, spec: entry.git.spec.replace("@release", "@main") } },
      }),
    );
  });
  const initial = await Effect.runPromise(
    pluginAdd({ ...f.options, trust: true }).pipe(Effect.provide(f.layer)),
  );
  const [commit] = await f.repo.advance([{ kind: "commit", files: files("second"), message: "Next" }]);
  const result = await f.update([`${name}@${commit}`]);
  expect(result.rows).toMatchObject([{ name, status: "failed", reason: "apply-failed" }]);
  expect((await readInstalledPluginRegistry(f.options.pluginsRoot))[name]).toMatchObject({
    path: initial.entry,
    git: { spec: `git+${f.url}@main#packages/plugin`, commit: initial.gitCommit },
  });
  expect(await Effect.runPromise(f.trust.isPluginTrusted(name))).toBe(false);
});

test("Git update follows the original branch and subdirectory, not npm or a version change", async () => {
  const f = await fixture();
  const initial = await Effect.runPromise(
    pluginAdd({ ...f.options, trust: true }).pipe(Effect.provide(f.layer)),
  );
  await Effect.runPromise(f.trust.trustPlugin(name));
  expect((await f.update()).rows).toMatchObject([{ name, status: "unchanged" }]);
  const [commit] = await f.repo.advance([{ kind: "commit", files: files("second"), message: "Next build" }]);
  const grant = `${name}@${commit}`;
  expect((await f.update()).rows).toMatchObject([
    {
      name,
      status: "held",
      reason: "trust-required",
      targetCommit: commit,
      currentCommit: initial.gitCommit,
    },
  ]);
  expect((await f.update([grant], true)).rows).toMatchObject([{ name, status: "update" }]);
  expect(f.scripts).toEqual(["first"]);
  expect((await readInstalledPluginRegistry(f.options.pluginsRoot))[name]?.path).toBe(initial.entry);
  expect((await f.update([grant])).updatedPlugins).toEqual([name]);
  const installed = (await readInstalledPluginRegistry(f.options.pluginsRoot))[name];
  expect(installed).toMatchObject({ version: "1.0.0", git: { spec: f.options.spec, commit } });
  expect(await readFile(join(installed?.path ?? "", "index.js"), "utf8")).toBe("second");
  expect(await readFile(join(initial.entry, "index.js"), "utf8")).toBe("first");
  await f.repo.advance([{ kind: "commit", files: files("third"), message: "Unreviewed" }]);
  expect((await f.update([grant])).rows).toMatchObject([{ status: "held", reason: "trust-required" }]);
  expect(f.scripts).toEqual(["first", "second"]);
  expect(f.registryCalls).toEqual([]);
});

test("a Git pin stays put when the repository is offline", async () => {
  const f = await fixture();
  const spec = `${f.url}@${f.repo.commits[0]}#packages/plugin`;
  await Effect.runPromise(pluginAdd({ ...f.options, spec, trust: true }).pipe(Effect.provide(f.layer)));
  await rename(f.repo.bare, `${f.repo.bare}.offline`);
  expect((await f.update()).rows).toMatchObject([{ name, status: "unchanged", reason: "up-to-date" }]);
  expect(f.scripts).toEqual(["first"]);
  expect(f.registryCalls).toEqual([]);
});

test("an approved Git update cannot replace a different plugin identity", async () => {
  const f = await fixture();
  const initial = await Effect.runPromise(
    pluginAdd({ ...f.options, trust: true }).pipe(Effect.provide(f.layer)),
  );
  const [commit] = await f.repo.advance([
    { kind: "commit", files: files("second", "other"), message: "Rename" },
  ]);
  expect((await f.update([`${name}@${commit}`])).rows).toMatchObject([
    {
      name,
      status: "failed",
      reason: "metadata-mismatch",
    },
  ]);
  expect((await readInstalledPluginRegistry(f.options.pluginsRoot))[name]?.path).toBe(initial.entry);
  expect(f.scripts).toEqual(["first"]);
  expect(f.registryCalls).toEqual([]);
});
