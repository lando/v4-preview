import { expect, test } from "bun:test";
import { chmod, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readColdAppCommandIndex } from "@lando/engine/cache/command-index-cold";
import { appToolingCompilationCachePath } from "@lando/engine/cache/paths";
import { makeFixture, sourceCliTestTimeout } from "../cli/subprocess-support.ts";
import {
  type Fixture,
  identityPath,
  invoke,
  patchIndex,
  project,
  readers,
  setIdentity,
  withIndex,
} from "./fixtures/cold-command-index.ts";

test(
  "the untouched real index exposes the same services and entries to both readers",
  async () => {
    await withIndex(async (fixture) => {
      const { cold, dispatch } = readers(fixture);
      const expected = await dispatch();
      expect(expected.status).toBe("fresh");
      const actual = await cold();
      expect(actual).toMatchObject({ ...expected, appRoot: fixture.root, payload: { services: ["node"] } });
      if (actual.status !== "fresh" || expected.status !== "fresh")
        throw new TypeError("Expected fresh payloads");
      expect(actual.payload).toEqual(expected.payload);
    });
  },
  sourceCliTestTimeout(1),
);

type Mutation = {
  readonly label: string;
  readonly reason: "source" | "referenced-file" | "lando-version" | "version-constraint" | "script-metadata";
  readonly change: (fixture: Fixture) => Promise<unknown>;
};
test.each([
  {
    label: "Landofile edit",
    reason: "source",
    change: ({ root }) => writeFile(join(root, ".lando.yml"), "name: other\n"),
  },
  {
    label: "added layer",
    reason: "source",
    change: ({ root }) => writeFile(join(root, ".lando.dist.yml"), "x-dist: true\n"),
  },
  { label: "removed layer", reason: "source", change: ({ root }) => rm(join(root, ".lando.local.yml")) },
  {
    label: "lockfile change",
    reason: "source",
    change: ({ root }) => writeFile(join(root, ".lando.lock.yml"), "# changed\nincludes:\n"),
  },
  {
    label: "local include edit",
    reason: "source",
    change: ({ root }) => writeFile(join(root, "local.yml"), "x-edited: true\n"),
  },
  {
    label: "referenced file edit",
    reason: "referenced-file",
    change: ({ root }) => writeFile(join(root, "value.txt"), "after!"),
  },
  {
    label: "project file edit",
    reason: "referenced-file",
    change: ({ root }) => writeFile(join(root, "package.json"), '{"packageManager":"pnpm@10.10.0"}'),
  },
  {
    label: "project file appears",
    reason: "referenced-file",
    change: ({ root }) => writeFile(join(root, "web", "package.json"), project),
  },
  {
    label: "project file becomes a symlink to identical bytes",
    reason: "referenced-file",
    change: async ({ root }) => {
      const manifest = join(root, "package.json");
      await writeFile(join(root, "target.json"), project);
      await rm(manifest);
      await symlink("target.json", manifest, "file");
    },
  },
  {
    label: "Lando version",
    reason: "lando-version",
    change: (fixture) => patchIndex(fixture, { landoVersion: "0.0.0" }),
  },
  {
    label: "version constraint",
    reason: "version-constraint",
    change: (fixture) =>
      patchIndex(fixture, {
        versionConstraints: [
          { range: ">=9999", source: join(fixture.root, ".lando.yml"), layer: "canonical", order: 3 },
        ],
      }),
  },
  {
    label: "a removed indexed script",
    reason: "script-metadata",
    change: ({ root }) => rm(join(root, ".lando/scripts/change.bun.sh")),
  },
  {
    label: "a newly recorded data identity",
    reason: "source",
    change: (fixture) => setIdentity(fixture, "first"),
  },
] satisfies readonly Mutation[])(
  "does not offer an index stale from $label",
  async ({ reason, change }) => {
    await withIndex(async (fixture) => {
      const { cold, dispatch } = readers(fixture);
      await change(fixture);
      expect(await dispatch()).toMatchObject({ status: "stale", staleReason: reason });
      expect(await cold()).toMatchObject({ status: "unproven", appRoot: fixture.root });
    });
  },
  sourceCliTestTimeout(1),
);

test(
  "the Landofile's environment dependency invalidates both readers",
  async () => {
    await withIndex(async (fixture) => {
      const { cold, dispatch } = readers(fixture, { ...fixture.env, LANDO_COMPLETION_FIXTURE: "after" });
      expect(await dispatch()).toMatchObject({ status: "stale", staleReason: "environment" });
      expect(await cold()).toMatchObject({ status: "unproven" });
    });
  },
  sourceCliTestTimeout(1),
);

test(
  "a changed existing data identity invalidates both readers",
  async () => {
    await withIndex(async (fixture) => {
      await setIdentity(fixture, "first");
      await invoke(fixture.root, fixture.env, ["app:cache:refresh"]);
      const { cold, dispatch } = readers(fixture);
      expect((await cold()).status).toBe("fresh");
      await setIdentity(fixture, "second");
      expect(await dispatch()).toMatchObject({ status: "stale", staleReason: "source" });
      expect(await cold()).toMatchObject({ status: "unproven" });
    });
  },
  sourceCliTestTimeout(2),
);

test(
  "both readers use the name in a data identity an older Lando recorded",
  async () => {
    await withIndex(async (fixture) => {
      await setIdentity(fixture, "first");
      const path = identityPath(fixture);
      const { data, ...envelope } = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...envelope, version: 1, data: { name: data.name } }));
      await invoke(fixture.root, fixture.env, ["app:cache:refresh"]);
      const { cold, dispatch } = readers(fixture);
      expect((await dispatch()).status).toBe("fresh");
      expect((await cold()).status).toBe("fresh");
    });
  },
  sourceCliTestTimeout(1),
);

test.each(["nearer app", "stop marker"] as const)(
  "does not reuse a parent index after a %s appears",
  async (change) => {
    await withIndex(async (fixture) => {
      const child = join(fixture.root, "web");
      const { cold, dispatch } = readers(fixture);
      if (change === "nearer app") {
        const sourcePath = join(child, ".lando.yml");
        await writeFile(sourcePath, "name: child\n");
        expect(await dispatch()).toEqual({ status: "missing", sourcePath });
        expect(await cold()).toEqual({ status: "unproven", appRoot: child });
      } else {
        await writeFile(join(child, ".lando.stop"), "");
        expect(await dispatch()).toEqual({ status: "missing" });
        expect(await cold()).toEqual({ status: "outside" });
      }
    });
  },
  sourceCliTestTimeout(1),
);

test.each(["both layer forms", "corrupt state", "unreadable script", "invalid index"] as const)(
  "cannot prove an index with %s",
  async (cause) => {
    await withIndex(async (fixture) => {
      const { root, cacheRoot } = fixture;
      switch (cause) {
        case "both layer forms":
          await writeFile(join(root, ".lando.local.ts"), "throw new Error('must not load');");
          break;
        case "corrupt state":
          await mkdir(dirname(identityPath(fixture)), { recursive: true });
          await writeFile(identityPath(fixture), "{");
          break;
        case "unreadable script":
          await chmod(join(root, ".lando/scripts/change.bun.sh"), 0o000);
          break;
        case "invalid index":
          await writeFile(appToolingCompilationCachePath(cacheRoot, root), "not an index");
          break;
        default:
          cause satisfies never;
      }
      expect(await readers(fixture).cold()).toMatchObject({ status: "unproven", appRoot: root });
    });
  },
  sourceCliTestTimeout(1),
);

test(
  "completion gets service names from a real recipe-generated app",
  async () => {
    const fixture = await makeFixture("recipe-index");
    const { env, cleanup } = fixture;
    try {
      const root = await realpath(fixture.root);
      await rm(join(root, ".lando.yml"));
      await invoke(root, env, ["init", ".", "--recipe", "lamp", "--name", "recipe-index", "--yes"]);
      await invoke(root, env, ["app:cache:refresh"]);
      expect(await readColdAppCommandIndex({ cwd: root, env, paths: { env } })).toMatchObject({
        status: "fresh",
        payload: { services: ["appserver", "database"] },
      });
    } finally {
      await cleanup();
    }
  },
  sourceCliTestTimeout(2),
);
