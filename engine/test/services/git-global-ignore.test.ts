import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { groupIsPrivateTo } from "../../src/host/private-group.ts";
import { planGitGlobalIgnore } from "../../src/services/git-global-ignore.ts";

let home = "";
const environment = () => ({
  HOME: home,
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
});
const inspect = (env: Readonly<Record<string, string>> = {}, owner = "data") =>
  Effect.runPromise(
    planGitGlobalIgnore({ env: { ...environment(), ...env }, userDataRoot: join(home, owner) }),
  );

const install = async (env: Readonly<Record<string, string>> = {}) => {
  const plan = await inspect(env);
  if (plan.status !== "inspected" || !plan.install) throw new Error(`Cannot install: ${plan.status}`);
  expect(await Effect.runPromise(plan.install)).toBe(true);
  return plan.path;
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "lando-git-ignore-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

test("no Git on PATH leaves host configuration alone", async () => {
  expect(await inspect({ PATH: home })).toEqual({ status: "unavailable" });
  expect(await Bun.file(join(home, ".config", "git", "ignore")).exists()).toBe(false);
});

describe.skipIf(!Bun.which("git"))("Git global ignore", () => {
  test("an empty global config override does not fall back to a writable ignore file", async () => {
    expect(await inspect({ GIT_CONFIG_GLOBAL: "" })).toEqual({ status: "unsafe" });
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
    expect(await Effect.runPromise(plan.remove)).toBe(true);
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
    expect(await Effect.runPromise(repaired.remove)).toBe(true);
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
    expect(await Effect.runPromise(plan.remove)).toBe(true);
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
    expect(await Effect.runPromise(plan.remove)).toBe(false);
    expect(await inspect()).toMatchObject({ ownership: "modified", install: undefined, remove: undefined });
    expect(await readFile(file, "utf8")).toBe(edited);
  });

  test("refuses to overwrite a newly created ignore file after planning", async () => {
    const plan = await inspect();
    if (plan.status !== "inspected" || !plan.install) throw new Error("No install planned");
    await mkdir(join(home, ".config", "git"), { recursive: true });
    await writeFile(plan.path, "my-rule\n");
    expect(await Effect.runPromise(plan.install)).toBe(false);
    expect(await readFile(plan.path, "utf8")).toBe("my-rule\n");
  });

  test("does not let a config include in a project redirect setup to an unrelated host file", async () => {
    await mkdir(join(home, "repo", ".git"), { recursive: true });
    await writeFile(join(home, "repo", "settings"), "[core]\nexcludesFile = ~/.profile\n");
    await writeFile(join(home, ".gitconfig"), "[include]\npath = ~/repo/settings\n");
    expect(await inspect()).toEqual({ status: "unsafe" });
  });

  test.each([
    "[broken",
    "[core]\nexcludesFile = relative",
    "[core]\nexcludesFile = ~/../outside",
    "[core]\nexcludesFile = ~/.gitconfig",
    "[core]\nexcludesFile = ~/repo/.gitignore",
  ])("never falls back to the default on bad config or an unsafe target: %s", async (config) => {
    await mkdir(join(home, "repo", ".git"), { recursive: true });
    await writeFile(join(home, ".gitconfig"), config);
    expect(await inspect()).toEqual({ status: "unsafe" });
  });

  test.skipIf(process.platform === "win32")("refuses links in the destination path", async () => {
    await symlink(home, join(home, ".config"));
    expect(await inspect()).toEqual({ status: "unsafe" });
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
      expect(await inspect(env)).toEqual({ status: "unsafe" });
      await chmod(env.GIT_CONFIG_GLOBAL, 0o644);
      await chmod(join(home, "custom"), 0o666);
      expect(await inspect(env)).toEqual({ status: "unsafe" });
      await chmod(join(home, "custom"), 0o644);
      await chmod(home, 0o777);
      try {
        expect(await inspect(env)).toEqual({ status: "unsafe" });
      } finally {
        await chmod(home, 0o700);
      }
    },
  );
});
