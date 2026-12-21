import { afterEach, beforeEach, test as bunTest, describe, expect } from "bun:test";
import {
  appendFile,
  chmod,
  chown,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { groupIsPrivateTo } from "@lando/paths/private-group";
import { ancestryWriteRefusal } from "@lando/paths/private-write";
import { safeTempBase } from "@lando/paths/testing";
import { Effect } from "effect";
import { planGitGlobalIgnore } from "../../src/services/git-global-ignore.ts";
import {
  type ExcludesDirectoryChainOps,
  type ExcludesFileReadOps,
  readUnmanagedExcludesFile,
} from "../../src/services/git-global-ignore-file.ts";
import { gitIgnoreUnsafeRemedy } from "../../src/services/git-global-ignore-refusal.ts";

const temp = safeTempBase();
const test = bunTest.skipIf(temp.skipReason !== undefined);

let home = "";
const environment = () => ({
  HOME: home,
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
});
const inspect = (
  env: Readonly<Record<string, string>> = {},
  owner = "data",
  chain?: ExcludesDirectoryChainOps,
) =>
  Effect.runPromise(
    planGitGlobalIgnore({ env: { ...environment(), ...env }, userDataRoot: join(home, owner) }, chain),
  );

const initRepo = (dir: string) => {
  const result = Bun.spawnSync(["git", "init", "-q"], { cwd: dir, env: environment() });
  expect(result.exitCode).toBe(0);
};

const install = async (env: Readonly<Record<string, string>> = {}) => {
  const plan = await inspect(env);
  if (plan.status !== "inspected" || !plan.install) throw new Error(`Cannot install: ${plan.status}`);
  expect((await Effect.runPromise(plan.install)).status).toBe("published");
  return plan.path;
};

beforeEach(async () => {
  if (temp.skipReason !== undefined) return;
  home = await temp.mkdtemp("lando-git-ignore-");
});
afterEach(async () => {
  if (home !== "") await rm(home, { recursive: true, force: true });
  home = "";
});

test("no Git on PATH leaves host configuration alone", async () => {
  expect(await inspect({ PATH: home })).toEqual({ status: "unavailable" });
  expect(await Bun.file(join(home, ".config", "git", "ignore")).exists()).toBe(false);
});

const nodeReadOps: ExcludesFileReadOps = {
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
  open: (path, flags) => open(path, flags),
  ancestryRefusal: (directory) =>
    process.platform === "win32" || process.geteuid === undefined
      ? Promise.resolve(undefined)
      : ancestryWriteRefusal(directory, { user: process.geteuid(), lstat }),
};

describe.skipIf(process.platform === "win32")("readUnmanagedExcludesFile", () => {
  test("refuses before lstat or open when the resolved parent ancestry is refused", async () => {
    const target = join(home, "ignore");
    await writeFile(target, "*.log\n");
    const checked: string[] = [];
    const opened: string[] = [];
    const refused: ExcludesFileReadOps = {
      ...nodeReadOps,
      ancestryRefusal: async (directory) => {
        checked.push(directory);
        return { reason: "shared-group-writable", path: directory, mode: 0o775 };
      },
      open: (path, flags) => {
        opened.push(path);
        return open(path, flags);
      },
    };

    expect(await readUnmanagedExcludesFile(target, refused)).toBeUndefined();
    expect(checked).toEqual([dirname(await realpath(target))]);
    expect(opened).toEqual([]);
  });

  test("follows an ancestor symlink into a private directory", async () => {
    const dotfiles = join(home, "dotfiles");
    const alias = join(home, "alias");
    await mkdir(dotfiles);
    const target = join(dotfiles, "ignore");
    await writeFile(target, "*.log\n");
    await symlink(dotfiles, alias);

    expect(await readUnmanagedExcludesFile(join(alias, "ignore"), nodeReadOps)).toEqual({
      content: "*.log\n",
      targetPath: await realpath(target),
    });
  });

  test("refuses FIFO and character-device targets without opening them", async () => {
    const fifo = join(home, "fifo");
    if (Bun.which("mkfifo") !== null) expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    const device = join(home, "zero");
    await symlink("/dev/zero", device);
    const opened: string[] = [];
    const ops: ExcludesFileReadOps = {
      ...nodeReadOps,
      open: (path, flags) => {
        opened.push(path);
        return open(path, flags);
      },
    };

    if (Bun.which("mkfifo") !== null) {
      expect(await readUnmanagedExcludesFile(fifo, ops)).toBeUndefined();
    }
    expect(await readUnmanagedExcludesFile(device, ops)).toBeUndefined();
    expect(opened).toEqual([]);
  });

  test("refuses a target swapped between stat and open", async () => {
    const target = join(home, "ignore");
    const replacement = join(home, "replacement");
    const managedRules = ".lando.local.yml\n.lando.local.ts\n.lando.user.yml\n.lando.user.ts\n";
    await writeFile(target, managedRules);
    const swapOnOpen: ExcludesFileReadOps = {
      ...nodeReadOps,
      open: async (path, flags) => {
        await writeFile(replacement, managedRules);
        await rename(replacement, path);
        return open(path, flags);
      },
    };

    expect(await readUnmanagedExcludesFile(target, swapOnOpen)).toBeUndefined();
  });

  test("refuses a file growing past the byte cap", async () => {
    const target = join(home, "ignore");
    const cap = 1024 * 1024;
    await writeFile(target, Buffer.alloc(cap, 0x61));
    let grew = false;
    const growingOnRead: ExcludesFileReadOps = {
      ...nodeReadOps,
      open: async (path, flags) => {
        const handle = await open(path, flags);
        return {
          stat: () => handle.stat(),
          close: () => handle.close(),
          read: async (buffer, offset, length, position) => {
            const result = await handle.read(buffer, offset, length, position);
            if (!grew && result.bytesRead > 0) {
              grew = true;
              await appendFile(path, "b");
            }
            return result;
          },
        };
      },
    };

    expect(await readUnmanagedExcludesFile(target, growingOnRead)).toBeUndefined();
    expect(grew).toBe(true);
  });
});

describe.skipIf(!Bun.which("git"))("Git global ignore", () => {
  test("an empty global config override does not fall back to a writable ignore file", async () => {
    expect(await inspect({ GIT_CONFIG_GLOBAL: "" })).toMatchObject({
      status: "unsafe",
      reason: "relative-path",
    });
    expect(await Bun.file(join(home, ".config", "git", "ignore")).exists()).toBe(false);
  });

  test("Git ignores local and user Landofiles in nested apps, but not shared Landofiles", async () => {
    const file = await install();
    expect(file).toBe(join(home, ".config", "git", "ignore"));
    const repo = join(home, "repo");
    await mkdir(join(repo, "app"), { recursive: true });
    const git = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, env: environment() });
    expect(git(["init", "-q"]).exitCode).toBe(0);
    const local = [".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts"];
    const names = [...local, ".lando.yml", ".lando.ts", ".lando.base.yml", ".lando.local.yaml"];
    const paths = (files: readonly string[]) => files.flatMap((name) => [name, `app/${name}`]);
    const result = git(["check-ignore", "--", ...paths(names)]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trimEnd().split("\n")).toEqual(paths(local));
    expect(await inspect()).toMatchObject({ missing: [], install: undefined, ownership: "owned" });
  });

  test("honors XDG and global includes without accepting local or command-scope redirects", async () => {
    const xdg = join(home, "xdg");
    await mkdir(join(xdg, "git"), { recursive: true });
    await writeFile(join(xdg, "git", "config"), "[include]\npath = ../../settings\n");
    await writeFile(join(home, "settings"), "[core]\nexcludesFile = ~/my ignores\n");
    await writeFile(join(home, ".gitconfig"), "[user]\nname = Ada\n");
    const repo = join(home, "repo");
    const git = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: home, env: environment() });
    expect(git(["init", "-q", repo]).exitCode).toBe(0);
    expect(git(["-C", repo, "config", "core.excludesFile", join(repo, "trap")]).exitCode).toBe(0);
    const file = await install({
      XDG_CONFIG_HOME: xdg,
      GIT_DIR: join(repo, ".git"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.excludesFile",
      GIT_CONFIG_VALUE_0: join(repo, "trap"),
    });
    expect(file).toBe(join(home, "my ignores"));
    expect(await Bun.file(join(repo, "trap")).exists()).toBe(false);
    expect(await Bun.file(join(xdg, "git", "ignore")).exists()).toBe(false);
  });

  test("preserves existing entries, bytes and permissions through install and removal", async () => {
    const file = join(home, "custom");
    const env = { GIT_CONFIG_GLOBAL: join(home, "global") };
    const config = "[core]\nexcludesFile = ~/custom\n";
    await writeFile(env.GIT_CONFIG_GLOBAL, config);
    const original = "\uFEFF*.log\r\n.lando.local.ts\r\n# no final newline";
    await writeFile(file, original);
    await chmod(file, 0o640);
    const mode = (await stat(file)).mode;
    await install(env);
    const content = await readFile(file, "utf8");
    expect(content.startsWith(original)).toBe(true);
    expect(content.split(".lando.local.ts")).toHaveLength(2);
    expect((await stat(file)).mode).toBe(mode);
    expect(await inspect(env, "other")).toMatchObject({
      ownership: "foreign",
      install: undefined,
      remove: undefined,
    });
    const plan = await inspect(env);
    if (plan.status !== "inspected" || !plan.remove) throw new Error("Missing owned removal");
    expect((await Effect.runPromise(plan.remove)).status).toBe("published");
    expect(await readFile(file, "utf8")).toBe(original);
    expect((await stat(file)).mode).toBe(mode);
    expect(await readFile(env.GIT_CONFIG_GLOBAL, "utf8")).toBe(config);
  });

  test("a removed rule is reported read-only, repairable on setup, never purgeable as unchanged", async () => {
    const env = { XDG_CONFIG_HOME: join(home, "xdg") };
    const file = await install(env);
    expect(file).toBe(join(home, "xdg", "git", "ignore"));
    const original = await readFile(file, "utf8");
    const changed = original.replace(".lando.user.ts\n", "");
    await writeFile(file, changed);
    expect(await inspect(env)).toMatchObject({
      missing: [".lando.user.ts"],
      ownership: "modified",
      remove: undefined,
    });
    expect(await readFile(file, "utf8")).toBe(changed);
    await install(env);
    expect(await readFile(file, "utf8")).toBe(original);
  });

  test.each([
    ["!.lando.local.*", false, ".lando.local.yml"],
    ["!.lando.local.*", true, ".lando.local.ts"],
    ["!app/.lando.local.*", false, "app/.lando.local.yml"],
    ["!app/.lando.local.*\nother/.lando.local.*", false, "app/.lando.local.yml"],
    ["!**/app/.lando.local.*\napp/.lando.local.*", false, "nested/app/.lando.local.yml"],
  ] as const)("repairs trailing %s (block entry removed: %s)", async (exception, removed, exposed) => {
    const file = await install();
    const installed = await readFile(file, "utf8");
    const userRules = `# keep my exception for other local files\n${exception}\n`;
    const changed = (removed ? installed.replace(".lando.local.ts\n", "") : installed) + userRules;
    await writeFile(file, changed);
    const repo = join(home, "repo");
    await mkdir(join(repo, "nested", "app"), { recursive: true });
    const git = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, env: environment() });
    expect(git(["init", "-q"]).exitCode).toBe(0);
    expect(git(["check-ignore", "--quiet", "--", exposed]).exitCode).toBe(1);
    const diagnosis = await inspect();
    expect(diagnosis).toMatchObject({
      missing: [".lando.local.yml", ".lando.local.ts"],
      ownership: removed ? "modified" : "owned",
    });
    if (removed) expect(diagnosis).toMatchObject({ remove: undefined });
    expect(await readFile(file, "utf8")).toBe(changed);

    await install();
    const paths = ["", "app/", "nested/app/"].flatMap((dir) =>
      [".lando.local.yml", ".lando.local.ts"].map((name) => dir + name),
    );
    const result = git(["check-ignore", "--", ...paths]);
    expect(result.stdout.toString().trimEnd().split("\n")).toEqual(paths);
    const repaired = await inspect();
    if (repaired.status !== "inspected" || !repaired.remove) throw new Error("Missing owned removal");
    expect(repaired.missing).toEqual([]);
    expect(repaired.install).toBeUndefined();
    expect((await Effect.runPromise(repaired.remove)).status).toBe("published");
    expect(await readFile(file, "utf8")).toBe(userRules);
  });

  test.each([
    ["app/", "app/.lando.local.*"],
    ["**/app/", "/**/app/.lando.local.[[:lower:]]*"],
  ] as const)("leaves coverage unchanged when a positive counters %s", async (scope, positive) => {
    const file = await install();
    const userRules = `!${scope}.lando.local.*\n${positive}\n`;
    const original = (await readFile(file, "utf8")) + userRules;
    await writeFile(file, original);
    const repo = join(home, "repo");
    await mkdir(join(repo, "nested", "app"), { recursive: true });
    const git = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, env: environment() });
    expect(git(["init", "-q"]).exitCode).toBe(0);
    const paths = [".lando.local.yml", "app/.lando.local.yml", "nested/app/.lando.local.yml"];
    const result = git(["check-ignore", "--", ...paths]);
    expect(result.stdout.toString().trimEnd().split("\n")).toEqual(paths);
    const plan = await inspect();
    expect(plan).toMatchObject({ missing: [], install: undefined });
    if (plan.status !== "inspected" || !plan.remove) throw new Error("Missing owned removal");
    expect(await readFile(file, "utf8")).toBe(original);
    expect((await Effect.runPromise(plan.remove)).status).toBe("published");
    expect(await readFile(file, "utf8")).toBe(userRules);
  });

  test("ordered home rules can cover basenames, but root-only and directory rules cannot", async () => {
    const file = join(home, ".config", "git", "ignore");
    const original =
      ".lando.local.*\n!.lando.local.*\n**/.lando.local.[[:lower:]]*\n/.lando.user.yml\n.lando.user.ts/\n";
    await mkdir(join(home, ".config", "git"), { recursive: true });
    await writeFile(file, original);
    expect(await inspect()).toMatchObject({ missing: [".lando.user.yml", ".lando.user.ts"] });
    await install();
    expect(await inspect()).toMatchObject({ missing: [], install: undefined });
  });

  test("concurrent and in-block edits are never overwritten", async () => {
    const file = await install();
    const plan = await inspect();
    if (plan.status !== "inspected" || !plan.remove) throw new Error("Missing owned removal");
    const edited = (await readFile(file, "utf8")).replace(".lando.user.ts", "custom");
    await writeFile(file, edited);
    expect(await Effect.runPromise(plan.remove)).toMatchObject({ status: "failed" });
    expect(await inspect()).toMatchObject({ ownership: "modified", install: undefined, remove: undefined });
    expect(await readFile(file, "utf8")).toBe(edited);
  });

  test("reports a typed revalidation refusal from the write outcome", async () => {
    const env = { GIT_CONFIG_GLOBAL: join(home, "global") };
    await writeFile(env.GIT_CONFIG_GLOBAL, "[core]\nexcludesFile = ~/custom\n");
    const ignore = join(home, "custom");
    await writeFile(ignore, "*.log\n");
    const plan = await inspect(env);
    if (plan.status !== "inspected" || !plan.install) throw new Error("No install outcome planned");
    await chmod(ignore, 0o666);
    try {
      expect(await Effect.runPromise(plan.install)).toEqual({
        status: "failed",
        reason: "world-writable",
        path: ignore,
        mode: 0o666,
        kind: "file",
      });
    } finally {
      await chmod(ignore, 0o644);
    }
    expect(await readFile(ignore, "utf8")).toBe("*.log\n");
  });

  test("refuses to overwrite a newly created ignore file after planning", async () => {
    const plan = await inspect();
    if (plan.status !== "inspected" || !plan.install) throw new Error("No install planned");
    await mkdir(join(home, ".config", "git"), { recursive: true });
    await writeFile(plan.path, "my-rule\n");
    expect(await Effect.runPromise(plan.install)).toMatchObject({ status: "failed" });
    expect(await readFile(plan.path, "utf8")).toBe("my-rule\n");
  });

  test("does not let a config include in a project redirect setup to an unrelated host file", async () => {
    const repo = join(home, "repo");
    await mkdir(repo);
    initRepo(repo);
    await writeFile(join(repo, "settings"), "[core]\nexcludesFile = ~/.profile\n");
    await writeFile(join(home, ".gitconfig"), "[include]\npath = ~/repo/settings\n");
    expect(await inspect()).toMatchObject({
      status: "unsafe",
      reason: "inside-git-worktree",
      path: repo,
      configSource: await realpath(join(repo, "settings")),
    });
  });

  test("does not offer relocation when the config that names an in-tree ignore file is in that tree", async () => {
    const repo = join(home, "repo");
    const ignore = join(repo, "ignore");
    await mkdir(repo);
    initRepo(repo);
    await writeFile(ignore, "*.log\n");
    await writeFile(join(repo, "settings"), "[core]\nexcludesFile = ~/repo/ignore\n");
    await writeFile(join(home, ".gitconfig"), "[include]\npath = ~/repo/settings\n");

    expect(await inspect()).toMatchObject({
      status: "unsafe",
      reason: "inside-git-worktree",
      path: await realpath(repo),
      workTreeKind: "work tree",
      workTreeRelocatable: false,
      targetPath: await realpath(ignore),
    });
  });

  test.skipIf(process.platform === "win32")(
    "reports a config file Git reads inside a work tree as the config source",
    async () => {
      const repo = join(home, "repo");
      const include = join(repo, "include.gitconfig");
      const ignore = join(home, ".config", "git", "ignore");
      await mkdir(repo);
      initRepo(repo);
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(include, "[user]\nname = Example\n");
      await writeFile(ignore, "*.log\n");
      await writeFile(join(home, ".gitconfig"), `[include]\npath = ${include}\n`);

      const plan = await inspect();

      expect(plan).toMatchObject({
        status: "unsafe",
        reason: "inside-git-worktree",
        path: await realpath(repo),
        configSource: await realpath(include),
        workTreeKind: "work tree",
        targetPath: await realpath(ignore),
        missing: [".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts"],
      });
      expect(plan).not.toHaveProperty("workTreeRelocatable");
    },
  );

  const badConfigs: ReadonlyArray<readonly [string, (root: string) => Record<string, unknown>]> = [
    ["[broken", () => ({ reason: "config-unsafe" })],
    ["[core]\nexcludesFile = relative", () => ({ reason: "relative-path", path: "relative" })],
    [
      "[core]\nexcludesFile = ~/../outside",
      () => ({ reason: "unsafe-path", path: expect.stringContaining("outside") }),
    ],
    [
      "[core]\nexcludesFile = ~/.gitconfig",
      (root) => ({ reason: "protected-path", path: join(root, ".gitconfig") }),
    ],
    [
      "[core]\nexcludesFile = ~/repo/.gitignore",
      (root) => ({ reason: "inside-git-worktree", path: join(root, "repo") }),
    ],
  ];
  test.each(badConfigs)(
    "never falls back to the default on bad config or an unsafe target: %s",
    async (config, expected) => {
      const repo = join(home, "repo");
      await mkdir(repo);
      initRepo(repo);
      await writeFile(join(home, ".gitconfig"), config);
      expect(await inspect()).toMatchObject({ status: "unsafe", ...expected(home) });
    },
  );

  test("carries the setting whose value failed path validation", async () => {
    expect(await inspect({ XDG_CONFIG_HOME: "relative-xdg" })).toMatchObject({
      status: "unsafe",
      reason: "relative-path",
      path: "relative-xdg",
      pathSetting: "XDG_CONFIG_HOME",
    });
    expect(await inspect({ HOME: "relative-home" })).toMatchObject({
      status: "unsafe",
      reason: "relative-path",
      path: "relative-home",
      pathSetting: "HOME",
    });
    expect(await inspect({ GIT_CONFIG_GLOBAL: "" })).toMatchObject({
      status: "unsafe",
      reason: "relative-path",
      pathSetting: "GIT_CONFIG_GLOBAL",
    });
    await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = relative\n");
    expect(await inspect()).toMatchObject({
      status: "unsafe",
      reason: "relative-path",
      path: "relative",
      pathSetting: "core.excludesFile",
    });
  });

  test.each([
    ["a .git directory", "repo/.git/info/exclude", "repo/.git/info", false],
    ["a bare repository", "bare.git/info/exclude", "bare.git/info", true],
  ] as const)(
    "refuses a target inside %s, where Git reports no work tree",
    async (_label, target, refused, bare) => {
      if (bare) {
        expect(
          Bun.spawnSync(["git", "init", "-q", "--bare", join(home, "bare.git")], { env: environment() })
            .exitCode,
        ).toBe(0);
      } else {
        await mkdir(join(home, "repo"));
        initRepo(join(home, "repo"));
      }
      await writeFile(join(home, ".gitconfig"), `[core]\nexcludesFile = ~/${target}\n`);
      const before = await readFile(join(home, target), "utf8").catch(() => undefined);
      expect(await inspect()).toMatchObject({
        status: "unsafe",
        reason: "inside-git-worktree",
        path: join(home, refused),
        workTreeKind: "git directory",
      });
      expect(await readFile(join(home, target), "utf8").catch(() => undefined)).toBe(before);
    },
  );

  const managedRules = ".lando.local.yml\n.lando.local.ts\n.lando.user.yml\n.lando.user.ts\n";

  test.skipIf(process.platform === "win32")(
    "reports a symlinked ignore file that already covers every rule as an unmanaged pass",
    async () => {
      const target = join(home, "dotfiles", "git", "ignore");
      const link = join(home, ".config", "git", "ignore");
      await mkdir(join(home, "dotfiles", "git"), { recursive: true });
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(target, managedRules);
      await symlink(target, link);

      const plan = await inspect();

      expect(plan).toMatchObject({
        status: "unsafe",
        reason: "symlink",
        path: link,
        kind: "file",
        targetPath: await realpath(target),
        missing: [],
      });
      expect(plan).not.toHaveProperty("mode");
    },
  );

  test.skipIf(process.platform === "win32")(
    "lists the missing rules for a symlinked ignore file without telling the user to replace the link",
    async () => {
      const target = join(home, "dotfiles", "git", "ignore");
      const link = join(home, ".config", "git", "ignore");
      await mkdir(join(home, "dotfiles", "git"), { recursive: true });
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(target, "*.log\n");
      await symlink(target, link);

      const plan = await inspect();

      expect(plan).toMatchObject({
        status: "unsafe",
        reason: "symlink",
        path: link,
        kind: "file",
        targetPath: await realpath(target),
        missing: [".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts"],
      });
      expect(plan).not.toHaveProperty("mode");
    },
  );

  test("reports an ignore file inside a Git work tree that covers every rule as an unmanaged pass", async () => {
    const env = { GIT_CONFIG_GLOBAL: join(home, "global") };
    const repo = join(home, "repo");
    await mkdir(repo);
    initRepo(repo);
    await writeFile(join(repo, "ignore"), managedRules);
    await writeFile(env.GIT_CONFIG_GLOBAL, "[core]\nexcludesFile = ~/repo/ignore\n");

    expect(await inspect(env)).toMatchObject({
      status: "unsafe",
      reason: "inside-git-worktree",
      path: repo,
      kind: "directory",
      targetPath: await realpath(join(repo, "ignore")),
      missing: [],
    });
  });

  test.skipIf(process.platform === "win32")(
    "does not coverage-read a target whose directory is world-writable",
    async () => {
      const env = { GIT_CONFIG_GLOBAL: join(home, "global") };
      const shared = join(home, "shared");
      await mkdir(shared);
      await writeFile(join(shared, "ignore"), "*.log\n");
      await chmod(shared, 0o777);
      await writeFile(env.GIT_CONFIG_GLOBAL, "[core]\nexcludesFile = ~/shared/ignore\n");

      const plan = await inspect(env);

      expect(plan).toMatchObject({
        status: "unsafe",
        reason: "world-writable",
        path: shared,
        mode: 0o777,
        kind: "directory",
      });
      expect(plan).not.toHaveProperty("targetPath");
      expect(plan).not.toHaveProperty("missing");
    },
  );

  test.skipIf(process.platform === "win32")(
    "coverage-reads a target reached through a symlinked ancestor into a private directory",
    async () => {
      const env = { GIT_CONFIG_GLOBAL: join(home, "global") };
      const dotfiles = join(home, "dotfiles");
      const alias = join(home, "alias");
      await mkdir(dotfiles);
      const target = join(dotfiles, "ignore");
      await writeFile(target, "*.log\n");
      await symlink(dotfiles, alias);
      await writeFile(env.GIT_CONFIG_GLOBAL, "[core]\nexcludesFile = ~/alias/ignore\n");

      const plan = await inspect(env);

      expect(plan).toMatchObject({
        status: "unsafe",
        reason: "symlink",
        path: alias,
        kind: "directory",
        targetPath: await realpath(target),
        missing: [".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts"],
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "keeps the refusal for a FIFO or dangling symlink ignore target",
    async () => {
      if (Bun.which("mkfifo") === null) return;
      const fifo = join(home, "fifo");
      const built = Bun.spawnSync(["mkfifo", fifo]);
      expect(built.exitCode).toBe(0);
      await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/fifo\n");
      const fifoPlan = await inspect();
      expect(fifoPlan).toMatchObject({
        status: "unsafe",
        reason: "not-regular-file",
        path: fifo,
      });
      expect(fifoPlan).not.toHaveProperty("missing");
      expect(fifoPlan).not.toHaveProperty("targetPath");

      const dangling = join(home, "dangling");
      await symlink(join(home, "missing-target"), dangling);
      await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/dangling\n");
      const linkPlan = await inspect();
      expect(linkPlan).toMatchObject({ status: "unsafe", reason: "symlink", path: dangling });
      expect(linkPlan).not.toHaveProperty("missing");
    },
  );

  test.skipIf(process.platform === "win32")("refuses links in the destination path", async () => {
    await symlink(home, join(home, ".config"));
    expect(await inspect()).toMatchObject({
      status: "unsafe",
      reason: "symlink",
      path: join(home, ".config"),
    });
  });

  const privateGroup =
    process.platform !== "win32" &&
    process.getuid !== undefined &&
    process.getgid !== undefined &&
    groupIsPrivateTo(process.getuid(), process.getgid());

  test.skipIf(!privateGroup)(
    "installs when config, parents, and ignore file are writable only through the private group",
    async () => {
      // The Ubuntu/Debian umask 0002 shape: 0664 user:user files under 0775 user:user directories.
      const env = { GIT_CONFIG_GLOBAL: join(home, "global") };
      await writeFile(env.GIT_CONFIG_GLOBAL, "[core]\nexcludesFile = ~/custom\n");
      await writeFile(join(home, "custom"), "*.log\n");
      await chmod(home, 0o775);
      for (const file of [env.GIT_CONFIG_GLOBAL, join(home, "custom")]) await chmod(file, 0o664);

      const file = await install(env);

      expect(await readFile(file, "utf8")).toContain(".lando.local.yml");
      expect((await stat(file)).mode & 0o777).toBe(0o664);
    },
  );

  test.skipIf(process.platform === "win32")(
    "refuses a world-writable config, parent, or ignore file",
    async () => {
      const env = { GIT_CONFIG_GLOBAL: join(home, "global") };
      await writeFile(env.GIT_CONFIG_GLOBAL, "[core]\nexcludesFile = ~/custom\n");
      await writeFile(join(home, "custom"), "*.log\n");
      await chmod(env.GIT_CONFIG_GLOBAL, 0o666);
      expect(await inspect(env)).toMatchObject({
        status: "unsafe",
        reason: "world-writable",
        path: env.GIT_CONFIG_GLOBAL,
        mode: 0o666,
      });
      await chmod(env.GIT_CONFIG_GLOBAL, 0o644);
      await chmod(join(home, "custom"), 0o666);
      expect(await inspect(env)).toMatchObject({
        status: "unsafe",
        reason: "world-writable",
        path: join(home, "custom"),
        mode: 0o666,
      });
      await chmod(join(home, "custom"), 0o644);
      await chmod(home, 0o777);
      try {
        expect(await inspect(env)).toMatchObject({
          status: "unsafe",
          reason: "world-writable",
          path: home,
          mode: 0o777,
        });
      } finally {
        await chmod(home, 0o700);
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "names each safe-target cause: outside home, read-only, hard link, and non-regular file",
    async () => {
      const env = { GIT_CONFIG_GLOBAL: join(home, "global") };
      await writeFile(env.GIT_CONFIG_GLOBAL, "[core]\nexcludesFile = ~/custom\n");
      const custom = join(home, "custom");
      await writeFile(custom, "*.log\n");
      await chmod(custom, 0o400);
      expect(await inspect(env)).toMatchObject({
        status: "unsafe",
        reason: "read-only",
        path: custom,
        mode: 0o400,
      });
      await chmod(custom, 0o600);
      await link(custom, join(home, "linked-copy"));
      expect(await inspect(env)).toMatchObject({
        status: "unsafe",
        reason: "hard-link",
        path: custom,
        mode: 0o600,
      });
      await rm(join(home, "linked-copy"));
      await rm(custom);
      await mkdir(custom);
      expect(await inspect(env)).toMatchObject({
        status: "unsafe",
        reason: "not-regular-file",
        path: custom,
      });
      await rm(custom, { recursive: true });
      await writeFile(custom, "*.log\n");
      const outside = join(home, "..", "outside-ignore");
      await writeFile(env.GIT_CONFIG_GLOBAL, `[core]\nexcludesFile = ${outside}\n`);
      expect(await inspect(env)).toMatchObject({
        status: "unsafe",
        reason: "outside-home",
        path: outside,
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "treats a config base nested in a work tree outside home as unmanaged and coverage-checks it",
    async () => {
      const outside = await temp.mkdtemp("lando-git-ignore-worktree-");
      try {
        const config = join(outside, "config");
        const ignore = join(config, "git", "ignore");
        await mkdir(join(config, "git"), { recursive: true });
        initRepo(outside);
        await writeFile(ignore, "*.log\n");

        const plan = await inspect({ XDG_CONFIG_HOME: config });

        expect(plan).toMatchObject({
          status: "unsafe",
          reason: "inside-git-worktree",
          path: await realpath(outside),
          targetPath: await realpath(ignore),
          missing: [".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts"],
        });
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  test("treats a home-as-repo ignore file as unmanaged and satisfied when every rule is covered", async () => {
    const ignore = join(home, ".config", "git", "ignore");
    await mkdir(join(home, ".config", "git"), { recursive: true });
    await writeFile(ignore, managedRules);
    initRepo(home);

    expect(await inspect()).toMatchObject({
      status: "unsafe",
      reason: "inside-git-worktree",
      path: await realpath(home),
      targetPath: await realpath(ignore),
      workTreeKind: "work tree",
      workTreeRelocatable: false,
      missing: [],
    });
  });

  test("reports a repository inside home as a relocatable Git work tree", async () => {
    const repo = join(home, "repo");
    const ignore = join(repo, "ignore");
    await mkdir(repo);
    initRepo(repo);
    await writeFile(ignore, "*.log\n");
    await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/repo/ignore\n");

    expect(await inspect()).toMatchObject({
      status: "unsafe",
      reason: "inside-git-worktree",
      path: await realpath(repo),
      workTreeKind: "work tree",
      workTreeRelocatable: true,
      targetPath: await realpath(ignore),
      missing: [".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts"],
    });
  });

  test.skipIf(process.platform === "win32")(
    "reports an included config file in a shared-group-writable directory with the directory and mode",
    async () => {
      const uid = process.geteuid?.();
      const sharedGroup =
        uid === undefined
          ? undefined
          : process.getgroups?.().find((gid) => gid !== process.getgid?.() && !groupIsPrivateTo(uid, gid));
      const shared = join(home, "shared");
      const included = join(shared, "extra");
      const ignore = join(home, "custom");
      await mkdir(shared);
      await writeFile(included, "[core]\nexcludesFile = ~/custom\n");
      await writeFile(ignore, "*.log\n");
      if (uid !== undefined && sharedGroup !== undefined) {
        await chown(shared, uid, sharedGroup);
        await chmod(shared, 0o775);
      } else {
        await chmod(shared, 0o777);
      }
      await writeFile(join(home, ".gitconfig"), `[include]\npath = ${included}\n`);

      const plan = await inspect();

      expect(plan).toMatchObject({
        status: "unsafe",
        reason: sharedGroup === undefined ? "world-writable" : "shared-group-writable",
        path: await realpath(shared),
        mode: sharedGroup === undefined ? 0o777 : 0o775,
        kind: "directory",
        configSource: await realpath(included),
        targetPath: await realpath(ignore),
        missing: [".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts"],
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "refuses before creating missing parents when the target becomes a work tree",
    async () => {
      const env = { GIT_CONFIG_GLOBAL: join(home, "global") };
      await writeFile(env.GIT_CONFIG_GLOBAL, "[core]\nexcludesFile = ~/nested/git/ignore\n");
      const plan = await inspect(env);
      if (plan.status !== "inspected" || !plan.install) throw new Error("No install planned");
      expect(
        await lstat(join(home, "nested")).then(
          () => true,
          () => false,
        ),
      ).toBe(false);

      initRepo(home);

      expect(await Effect.runPromise(plan.install)).toMatchObject({
        status: "failed",
        reason: "inside-git-worktree",
        path: home,
      });
      await expect(lstat(join(home, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  test.skipIf(process.platform === "win32")(
    "stages nothing when the target parent becomes unsafe before publish",
    async () => {
      const env = { GIT_CONFIG_GLOBAL: join(home, "global") };
      const parent = join(home, "safe");
      await mkdir(parent);
      await writeFile(env.GIT_CONFIG_GLOBAL, "[core]\nexcludesFile = ~/safe/ignore\n");
      const plan = await inspect(env);
      if (plan.status !== "inspected" || !plan.install) throw new Error("No install planned");

      await chmod(parent, 0o777);

      expect(await Effect.runPromise(plan.install)).toMatchObject({
        status: "failed",
        reason: "world-writable",
        path: parent,
      });
      expect(await readdir(parent)).toEqual([]);
    },
  );

  test("creates missing ~/.config/git as 0755 and publishes the ignore file", async () => {
    const configRoot = join(home, ".config");
    const parent = join(configRoot, "git");
    const file = join(parent, "ignore");
    const plan = await inspect();
    if (plan.status !== "inspected" || !plan.install) throw new Error("No install planned");
    expect(
      await lstat(configRoot).then(
        () => true,
        () => false,
      ),
    ).toBe(false);

    expect(await Effect.runPromise(plan.install)).toEqual({ status: "published", path: file });
    expect((await stat(configRoot)).mode & 0o777).toBe(0o755);
    expect((await stat(parent)).mode & 0o777).toBe(0o755);
    expect(await readFile(file, "utf8")).toContain(".lando.local.yml");
  });

  test.skipIf(process.platform === "win32")(
    "reports an injected mkdir permission failure as write-failed, not unreadable",
    async () => {
      const env = { GIT_CONFIG_GLOBAL: join(home, "global") };
      await writeFile(env.GIT_CONFIG_GLOBAL, "[core]\nexcludesFile = ~/.config/git/ignore\n");
      const failure = Object.assign(new Error("EACCES: permission denied, mkdir"), {
        code: "EACCES",
        path: join(home, ".config"),
      });
      const plan = await inspect(env, "data", {
        mkdir: () => {
          throw failure;
        },
      });
      if (plan.status !== "inspected" || !plan.install) throw new Error("No install planned");

      expect(await Effect.runPromise(plan.install)).toEqual({
        status: "failed",
        reason: "write-failed",
        path: join(home, ".config", "git", "ignore"),
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "refuses a racing entry during parent creation without writing or staging",
    async () => {
      const realHome = await realpath(home);
      const parent = join(realHome, ".config", "git");
      const racer = join(home, "racer");
      const file = join(home, ".config", "git", "ignore");
      const plan = await inspect({}, "data", {
        beforeMkdir: async (target) => {
          if (target !== parent) return;
          await mkdir(racer);
          await symlink(racer, target);
        },
      });
      if (plan.status !== "inspected" || !plan.install) throw new Error("No install planned");

      expect(await Effect.runPromise(plan.install)).toMatchObject({
        status: "failed",
        reason: "symlink",
        path: parent,
      });
      await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(racer)).toEqual([]);
      expect((await readdir(join(home, ".config"))).filter((name) => name.startsWith("ignore"))).toEqual([]);
    },
  );
});

bunTest("chmod remedies give a runnable command only for a path they can quote", () => {
  expect(gitIgnoreUnsafeRemedy({ reason: "read-only", path: "/home/you/git ignore" })).toBe(
    "Make '/home/you/git ignore' writable by your user with `chmod u+w '/home/you/git ignore'`, then rerun.",
  );
  for (const reason of ["read-only", "special-mode-bits"] as const) {
    const remedy = gitIgnoreUnsafeRemedy({ reason, path: "/home/you/git\nignore" });
    expect(remedy).not.toContain("chmod");
    expect(remedy).not.toContain("`");
  }
});
