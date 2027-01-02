import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LandoPaths, makeLandoPaths } from "@lando/paths";
import type { HostApprovalRequest } from "@lando/sdk/errors";
import { type LandoPluginModule, definePlugin } from "@lando/sdk/plugins";
import { PluginManifest } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Schema } from "effect";
import {
  PluginContributionGraph,
  type PluginContributionGraphShape,
} from "../../src/plugins/contribution-graph.ts";
import type { ProjectPluginMode } from "../../src/plugins/project-plugins.ts";
import { type DecideProjectApproval, projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import { makeHostApprovalStore } from "../../src/project-approval/store.ts";
import { approveProjectPlugins, projectPluginServices } from "../../src/testing/project-plugins.ts";

const name = "@example/demo";

interface Project {
  readonly app: string;
  readonly plugin: string;
  readonly registry: string;
  readonly paths: LandoPaths;
  /** What the plugin's code recorded each time it ran. */
  readonly ran: () => Promise<readonly string[]>;
  readonly code: (version: string) => string;
  readonly build: (
    mode: ProjectPluginMode,
    decide?: DecideProjectApproval,
    bundled?: readonly LandoPluginModule[],
    access?: PrivateFileAccess,
  ) => Promise<PluginContributionGraphShape>;
  readonly approve: () => Promise<void>;
}

const withProject = async (run: (project: Project) => Promise<void>) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-project-plugins-")));
  try {
    const app = join(root, "app");
    const plugin = join(app, ".lando", "plugins", "demo");
    const registry = join(app, ".lando", "plugins", "registry.json");
    const log = join(root, "ran");
    const code = (version: string) =>
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, ${JSON.stringify(`${version}\n`)});\n` +
      `export const version = ${JSON.stringify(version)};\nexport const later = () => import("./later.js");\n`;
    const paths = makeLandoPaths({
      userDataRoot: join(root, "data"),
      userConfRoot: join(root, "conf"),
      userCacheRoot: join(root, "cache"),
    });
    await mkdir(join(plugin, "node_modules", "dep"), { recursive: true });
    await writeFile(join(app, ".lando.yml"), "name: demo\n");
    await writeFile(
      join(plugin, "package.json"),
      JSON.stringify({ landoPlugin: { name, version: "1.0.0", api: 4, entry: "./index.js" } }),
    );
    await writeFile(join(plugin, "index.js"), code("one"));
    await writeFile(join(plugin, "later.js"), 'export const value = "approved";\n');
    await writeFile(join(plugin, "node_modules", "dep", "index.js"), "export {};\n");
    await writeFile(
      registry,
      JSON.stringify({ [name]: { name, version: "1.0.0", path: "./.lando/plugins/demo" } }),
    );
    await run({
      app,
      plugin,
      registry,
      paths,
      code,
      ran: async () =>
        (await Bun.file(log).exists()) ? (await Bun.file(log).text()).trimEnd().split("\n") : [],
      approve: () => approveProjectPlugins(app, paths),
      build: (mode, decide = () => Effect.succeed(false), bundled = [], access = undefined) =>
        Effect.runPromise(
          PluginContributionGraph.pipe(
            Effect.provide(
              PluginContributionGraph.layer<never>(
                {
                  cwd: app,
                  layers: [],
                  manifests: [],
                  externalImports: true,
                  discovery: { bundled: true, system: false, user: false, app: true, disable: [] },
                  projectPlugins: mode,
                },
                bundled,
              ),
            ),
            Effect.provide(projectApprovalLayer(undefined, decide)),
            access === undefined
              ? (effect) => effect
              : Effect.provideService(PrivateFileAccessService, access),
            Effect.provide(projectPluginServices(paths)),
            Effect.scoped,
          ),
        ),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const answering =
  (answer: boolean, asked: HostApprovalRequest["detail"][], before: () => Promise<void> = async () => {}) =>
  ({ items }: Parameters<DecideProjectApproval>[0]) =>
    Effect.promise(async () => {
      await before();
      for (const item of items)
        asked.push(
          item.describe({ quoted: (text) => text, assigned: (key) => key, lines: (text) => [text] }),
        );
      return answer;
    });

const bundledModule = () => {
  const manifest = Schema.decodeSync(PluginManifest)({ name, version: "0.1.0", api: 4 });
  return definePlugin({ name, manifest });
};

test("a plugin runs after a yes, and nothing asks again while its content stays the same", () =>
  withProject(async ({ build, ran }) => {
    const asked: HostApprovalRequest["detail"][] = [];

    const first = await build("ask", answering(true, asked));
    const second = await build("ask", answering(true, asked));
    const checked = await build("check");

    expect(asked).toEqual([
      [
        `Run the plugin ${name} whenever Lando works with the app`,
        "  A change to any of its files asks again.",
      ],
    ]);
    for (const graph of [first, second, checked])
      expect(graph.plugins).toMatchObject([{ source: "app", module: { version: "one" } }]);
    expect(await ran()).toEqual(["one"]);
  }));

test.each(["ask", "check"] as const)("without an approval, %s fails and the plugin never runs", (mode) =>
  withProject(async ({ app, build, ran }) => {
    await expect(build(mode)).rejects.toMatchObject({
      _tag: "HostApprovalRequiredError",
      appRoot: app,
      items: [{ kind: "plugin", file: join(app, ".lando", "plugins", "demo", "package.json") }],
      remediation: expect.stringContaining("lando app:trust"),
    });
    expect(await ran()).toEqual([]);
  }),
);

test("a plugin that would replace Lando's own says so, and Lando's own stays selected until a yes", () =>
  withProject(async ({ build, ran }) => {
    const asked: HostApprovalRequest["detail"][] = [];

    const skipped = await build("skip", undefined, [bundledModule()]);
    const ranBefore = await ran();
    const approved = await build("ask", answering(true, asked), [bundledModule()]);

    expect(skipped.plugins).toMatchObject([{ source: "bundled" }]);
    expect(skipped.diagnostics).toMatchObject([{ loser: { pluginName: name, source: "app" } }]);
    expect(ranBefore).toEqual([]);
    expect(asked[0]).toContain(`  It replaces Lando's own ${name}.`);
    expect(approved.plugins).toMatchObject([{ source: "app", module: { version: "one" } }]);
  }));

const changes: readonly {
  readonly change: string;
  readonly apply: (project: Project) => Promise<void>;
  readonly undo: (project: Project) => Promise<void>;
}[] = [
  {
    change: "a changed file",
    apply: ({ plugin, code }) => writeFile(join(plugin, "index.js"), code("two")),
    undo: ({ plugin, code }) => writeFile(join(plugin, "index.js"), code("one")),
  },
  {
    change: "an added hidden file",
    apply: ({ plugin }) => writeFile(join(plugin, ".npmrc"), ""),
    undo: ({ plugin }) => rm(join(plugin, ".npmrc")),
  },
  {
    change: "a removed file",
    apply: ({ plugin }) => rm(join(plugin, "later.js")),
    undo: ({ plugin }) => writeFile(join(plugin, "later.js"), 'export const value = "approved";\n'),
  },
  {
    change: "an added folder",
    apply: ({ plugin }) => mkdir(join(plugin, "empty")),
    undo: ({ plugin }) => rm(join(plugin, "empty"), { recursive: true }),
  },
  {
    change: "a changed dependency",
    apply: ({ plugin }) => writeFile(join(plugin, "node_modules", "dep", "index.js"), "export default 1;\n"),
    undo: ({ plugin }) => writeFile(join(plugin, "node_modules", "dep", "index.js"), "export {};\n"),
  },
  {
    change: "a file that became a link to the same text",
    apply: async ({ plugin }) => {
      await writeFile(join(plugin, "copy.js"), 'export const value = "approved";\n');
      await rm(join(plugin, "later.js"));
      await symlink("copy.js", join(plugin, "later.js"));
    },
    undo: async ({ plugin }) => {
      await rm(join(plugin, "copy.js"));
      await rm(join(plugin, "later.js"));
      await writeFile(join(plugin, "later.js"), 'export const value = "approved";\n');
    },
  },
];

test.each(changes)("$change asks again, and going back asks nothing", ({ apply, undo }) =>
  withProject(async (project) => {
    await project.approve();
    await project.build("check");

    await apply(project);
    await expect(project.build("check")).rejects.toMatchObject({
      items: [{ kind: "plugin", changed: true }],
    });
    expect(await project.ran()).toEqual(["one"]);

    await undo(project);
    expect((await project.build("check")).plugins).toHaveLength(1);
  }),
);

test("a file that changes while the user is asked never runs", () =>
  withProject(async ({ build, plugin, code, ran }) => {
    const swapped = answering(true, [], () => writeFile(join(plugin, "index.js"), code("swapped")));

    await expect(build("ask", swapped)).rejects.toMatchObject({ _tag: "HostApprovalRequiredError" });

    expect(await ran()).toEqual([]);
  }));

test("code that a loaded plugin imports later is still the approved code", () =>
  withProject(async ({ build, plugin, approve }) => {
    await approve();
    const graph = await build("check");

    await writeFile(join(plugin, "later.js"), 'export const value = "changed";\n');

    const later: unknown = Reflect.get(graph.plugins[0]?.module ?? {}, "later");
    if (typeof later !== "function") throw new Error("Expected the plugin's own module.");
    expect(await later()).toMatchObject({ value: "approved" });
  }));

const refusals: readonly {
  readonly condition: string;
  readonly message: RegExp;
  readonly apply: (project: Project) => Promise<void>;
}[] = [
  {
    condition: "a link that leads out of it",
    message: /outside the plugin/u,
    apply: ({ app, plugin }) => symlink(join(app, ".lando.yml"), join(plugin, "outside.yml")),
  },
  {
    condition: "a link to nothing",
    message: /does not exist/u,
    apply: ({ plugin }) => symlink("nowhere", join(plugin, "dangling")),
  },
  {
    condition: "a pipe",
    message: /not a file, a folder, or a link/u,
    apply: async ({ plugin }) => {
      expect(await Bun.spawn(["mkfifo", join(plugin, "pipe")]).exited).toBe(0);
    },
  },
  {
    condition: "more than the size limit",
    message: /256 MiB/u,
    apply: async ({ plugin }) => {
      await writeFile(join(plugin, "large"), "");
      await truncate(join(plugin, "large"), 256 * 1024 * 1024);
    },
  },
  {
    condition: "more than the file limit",
    message: /20,000 files and folders/u,
    apply: async ({ plugin }) => {
      await mkdir(join(plugin, "many"));
      for (let index = 0; index < 20_000; index += 500)
        await Promise.all(
          Array.from({ length: 500 }, (_, offset) => mkdir(join(plugin, "many", String(index + offset)))),
        );
    },
  },
  {
    condition: "another name than it is registered under",
    message: /registers it under another name/u,
    apply: ({ plugin }) =>
      writeFile(
        join(plugin, "package.json"),
        JSON.stringify({ landoPlugin: { name: "@example/other", version: "1.0.0", api: 4 } }),
      ),
  },
];

test.skipIf(process.platform === "win32").each(refusals)(
  "a plugin with $condition is refused without a question",
  async ({ apply, message }) => {
    await withProject(async (project) => {
      await apply(project);
      const asked: HostApprovalRequest["detail"][] = [];

      await expect(project.build("ask", answering(true, asked))).rejects.toMatchObject({
        _tag: "HostApprovalRequiredError",
        message: expect.stringMatching(message),
        remediation: expect.stringMatching(/\S/u),
      });

      expect(asked).toEqual([]);
      expect(await project.ran()).toEqual([]);
      expect((await project.build("skip")).plugins).toEqual([]);
    });
  },
);

test("links inside a plugin keep working in Lando's copy", () =>
  withProject(async ({ build, plugin, approve, paths }) => {
    await rm(join(plugin, "later.js"));
    await writeFile(join(plugin, "node_modules", "dep", "index.js"), 'export const value = "linked";\n');
    await symlink(join(plugin, "node_modules", "dep", "index.js"), join(plugin, "later.js"));
    await approve();

    const graph = await build("check");

    const later: unknown = Reflect.get(graph.plugins[0]?.module ?? {}, "later");
    if (typeof later !== "function") throw new Error("Expected the plugin's own module.");
    expect(await later()).toMatchObject({ value: "linked" });
    expect(graph.plugins[0]?.implementation?.realpath).toStartWith(paths.projectPluginsDir);
  }));

test.each([
  ["a folder in the plugin", join("node_modules", "dep"), "linked", "linked/index.js"],
  ["the plugin itself", ".", "self", "self/self/node_modules/dep/index.js"],
])("a link to %s keeps working in later commands", (_, target, link, imported) =>
  withProject(async ({ build, plugin, approve, paths, code }) => {
    await writeFile(join(plugin, "node_modules", "dep", "index.js"), 'export const value = "linked";\n');
    await symlink(target, join(plugin, link), "dir");
    await writeFile(
      join(plugin, "index.js"),
      `export { value } from ${JSON.stringify(`./${imported}`)};\n${code("one")}`,
    );
    await approve();

    // This process keeps the module, so the file shows what a later command would find.
    for (let run = 0; run < 3; run++) {
      expect((await build("check")).plugins).toMatchObject([{ module: { value: "linked" } }]);
      const [copy = ""] = await readdir(paths.projectPluginsDir);
      const dependency = join(paths.projectPluginsDir, copy, "node_modules", "dep", "index.js");
      expect(await readFile(dependency, "utf8")).toContain("linked");
    }
  }),
);

test.each(["ask", "check", "skip"] as const)(
  "an approved plugin whose files change while Lando copies them fails the command (%s)",
  (mode) =>
    withProject(async ({ build, plugin, approve, ran }) => {
      await approve();
      const real = await Effect.runPromise(
        PrivateFileAccessService.pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      // Lando prepares its folder after it read the plugin and before it copies it.
      const changing: PrivateFileAccess = {
        ...real,
        enforce: async (...args) => {
          await writeFile(join(plugin, "later.js"), 'export const value = "changed";\n');
          await real.enforce(...args);
        },
      };

      await expect(build(mode, undefined, [], changing)).rejects.toMatchObject({
        _tag: "HostApprovalRequiredError",
        message: expect.stringContaining("files changed while Lando was reading them"),
        remediation: expect.stringContaining("run the command again"),
      });
      expect(await ran()).toEqual([]);
    }),
);

test.skipIf(process.platform === "win32")(
  "the folder of the copies is private again before a copy is used",
  () =>
    withProject(async ({ build, approve, paths }) => {
      await approve();
      await build("check");
      await chmod(paths.projectPluginsDir, 0o777);

      await build("check");

      expect((await stat(paths.projectPluginsDir)).mode & 0o777).toBe(0o700);
    }),
);

test("a damaged copy is made again from the approved content", () =>
  withProject(async ({ build, approve, paths, ran }) => {
    await approve();
    await build("check");
    const [copy] = (await readdir(paths.projectPluginsDir)).map((entry) =>
      join(paths.projectPluginsDir, entry),
    );
    if (copy === undefined) throw new Error("Expected a copy.");
    await rm(join(copy, "index.js"));

    expect((await build("check")).plugins).toMatchObject([{ module: { version: "one" } }]);
    expect((await ran()).every((version) => version === "one")).toBe(true);
    expect(await readdir(paths.projectPluginsDir)).toHaveLength(1);
  }));

test("an edited copy is made again, also when its size stays the same", () =>
  withProject(async ({ build, approve, paths, ran, plugin }) => {
    await chmod(join(plugin, "later.js"), 0o755);
    await approve();
    await build("check");
    const [copy = ""] = (await readdir(paths.projectPluginsDir)).map((entry) =>
      join(paths.projectPluginsDir, entry),
    );
    const good = await readFile(join(copy, "index.js"), "utf8");
    await writeFile(join(copy, "index.js"), good.replaceAll('"one', '"two'));
    await rm(join(copy, "node_modules", "dep"), { recursive: true });
    await writeFile(join(copy, "node_modules", "dep"), "not a folder");
    await rm(join(copy, "later.js"));
    await mkdir(join(copy, "later.js", "extra"), { recursive: true });

    await build("check");

    expect(await readFile(join(copy, "index.js"), "utf8")).toBe(good);
    expect(await readdir(join(copy, "node_modules", "dep"))).toEqual(["index.js"]);
    expect(await readFile(join(copy, "later.js"), "utf8")).toBe('export const value = "approved";\n');
    expect((await readdir(copy)).sort()).toEqual(["index.js", "later.js", "node_modules", "package.json"]);
    expect((await ran()).every((version) => version === "one")).toBe(true);
  }));

test("a process that reads the copy never misses a file while another one repairs it", () =>
  withProject(async ({ build, approve, paths }) => {
    await approve();
    await build("check");
    const [copy = ""] = (await readdir(paths.projectPluginsDir)).map((entry) =>
      join(paths.projectPluginsDir, entry),
    );
    const good = await readFile(join(copy, "later.js"), "utf8");
    const changed = `${good}// changed\n`;
    let repairing = true;
    const seen = new Set<string>();
    const reading = (async () => {
      while (repairing)
        for (const file of ["later.js", "node_modules/dep/index.js"])
          seen.add(await readFile(join(copy, file), "utf8"));
    })();
    for (let round = 0; round < 10; round++) {
      // By a rename, so that only a repair could show the reader anything else.
      await writeFile(join(copy, "edit"), changed);
      await rename(join(copy, "edit"), join(copy, "later.js"));
      await writeFile(join(copy, `left-${round}`), "");
      await Promise.all([build("check"), build("check")]);
    }
    repairing = false;
    await reading;

    expect([...seen].sort()).toEqual([good, changed, "export {};\n"].sort());
    expect((await readdir(copy)).some((entry) => entry.startsWith("left"))).toBe(false);
  }));

test("a new copy removes the ones nobody used for 30 days", () =>
  withProject(async ({ approve, build, plugin, code, paths }) => {
    await approve();
    await build("check");
    const old = await readdir(paths.projectPluginsDir);
    const stale = Date.now() / 1000 - 31 * 24 * 60 * 60;
    for (const entry of old) await utimes(join(paths.projectPluginsDir, entry), stale, stale);
    await writeFile(join(plugin, "index.js"), code("two"));
    await approve();

    await build("check");

    const left = await readdir(paths.projectPluginsDir);
    expect(left).toHaveLength(1);
    expect(left).not.toEqual(old);
  }));

test("revoking the project's approvals stops its plugins", () =>
  withProject(async ({ app, build, approve, paths }) => {
    await approve();
    await build("check");
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* makeHostApprovalStore(yield* StateStore)).revoke(app);
      }).pipe(Effect.provide(projectPluginServices(paths))),
    );

    await expect(build("check")).rejects.toMatchObject({ _tag: "HostApprovalRequiredError" });
  }));

test("a package that is missing is reported without a question", () =>
  withProject(async ({ build, plugin }) => {
    await rm(plugin, { recursive: true });

    const graph = await build("check");

    expect(graph.plugins).toEqual([]);
    expect(graph.diagnostics).toMatchObject([
      { _tag: "PluginManifestError", loser: { pluginName: name, source: "app" } },
    ]);
  }));

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a file that Lando cannot read refuses the plugin",
  () =>
    withProject(async ({ build, plugin, approve }) => {
      await approve();
      await chmod(join(plugin, "later.js"), 0o000);

      await expect(build("check")).rejects.toMatchObject({
        message: expect.stringContaining("could not read"),
      });
    }),
);

test("a project without plugins of its own reads no approvals and makes no copies", () =>
  withProject(async ({ app, paths }) => {
    await rm(join(app, ".lando"), { recursive: true });
    const unused = Layer.succeed(
      StateStore,
      StateStore.of({
        open: () => Effect.die("The approvals were read."),
        withLock: () => Effect.die("The approvals were read."),
      }),
    );

    const graph = await Effect.runPromise(
      PluginContributionGraph.pipe(
        Effect.provide(
          PluginContributionGraph.layer<never>(
            {
              cwd: app,
              layers: [],
              manifests: [],
              externalImports: true,
              discovery: { bundled: true, system: false, user: false, app: true, disable: [] },
            },
            [],
          ),
        ),
        Effect.provide(unused),
        Effect.provide(projectPluginServices(paths)),
        Effect.scoped,
      ),
    );

    expect(graph.plugins).toEqual([]);
    expect(existsSync(paths.projectPluginsDir)).toBe(false);
  }));
