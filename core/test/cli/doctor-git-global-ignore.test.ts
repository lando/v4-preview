import { afterEach, beforeEach, test as bunTest, describe, expect } from "bun:test";
import { chmod, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { safeTempBase } from "@lando/paths/testing";
import { PathsService } from "@lando/sdk/services";
import { Effect } from "effect";
import { gitGlobalIgnoreDoctor } from "../../src/cli/commands/doctor-git-global-ignore.ts";

const temp = safeTempBase();
const test = bunTest.skipIf(temp.skipReason !== undefined);

let home = "";
let homeReal = "";
let outside = "";

const environment = () => ({
  HOME: home,
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
});

const doctor = (env: Readonly<Record<string, string>> = {}) =>
  Effect.runPromise(
    gitGlobalIgnoreDoctor({ ...environment(), ...env }, (value) =>
      value.replaceAll(homeReal, "<home>").replaceAll(home, "<home>"),
    ).pipe(
      Effect.provideService(
        PathsService,
        makeLandoPaths({
          userDataRoot: join(home, "data"),
          userConfRoot: join(home, "conf"),
          userCacheRoot: join(home, "cache"),
        }),
      ),
    ),
  );

const initRepo = (dir: string) => {
  const result = Bun.spawnSync(["git", "init", "-q"], { cwd: dir, env: environment() });
  expect(result.exitCode).toBe(0);
};

beforeEach(async () => {
  if (temp.skipReason !== undefined) return;
  home = await temp.mkdtemp("lando-doctor-git-ignore-");
  homeReal = await realpath(home);
  outside = await temp.mkdtemp("lando-doctor-git-outside-");
});
afterEach(async () => {
  if (home !== "") await rm(home, { recursive: true, force: true });
  if (outside !== "") await rm(outside, { recursive: true, force: true });
  home = "";
  outside = "";
});

describe.skipIf(!Bun.which("git"))("git-global-ignore doctor check", () => {
  test.each([
    ["[core]\nexcludesFile = relative\n", "relative-path", "relative"],
    ["[core]\nexcludesFile = ~/.gitconfig\n", "protected-path", "<home>/.gitconfig"],
  ] as const)("reports %s with its structured reason path and solution", async (config, reason, path) => {
    await writeFile(join(home, ".gitconfig"), config);

    const findings = await doctor();

    expect(findings).toEqual([
      expect.objectContaining({
        name: "git-global-ignore",
        status: "warn",
        recovery: "manual",
        context: { reason, path },
      }),
    ]);
    expect(findings[0]?.solutions[0]?.description).not.toBe("");
    if (reason === "relative-path")
      expect(findings[0]?.solutions[0]?.description).toContain(
        "Set core.excludesFile to an absolute path; 'relative' is relative.",
      );
    expect(JSON.stringify(findings)).not.toContain(home);
  });

  test("reports an unsafe Git configuration as config-unsafe without inventing a path", async () => {
    await writeFile(join(home, ".gitconfig"), "[broken\n");

    const findings = await doctor();

    expect(findings[0]).toMatchObject({
      status: "warn",
      context: { reason: "config-unsafe" },
    });
    expect(findings[0]?.context.path).toBeUndefined();
    expect(findings[0]?.solutions[0]?.description).toContain("git config --global --list");
  });

  test("reports an excludes file outside home with its redacted path", async () => {
    const ignore = join(outside, "ignore");
    await writeFile(ignore, "*.log\n");
    await writeFile(join(home, ".gitconfig"), `[core]\nexcludesFile = ${ignore}\n`);

    const findings = await doctor();

    expect(findings[0]).toMatchObject({
      status: "warn",
      context: { reason: "outside-home", path: ignore },
    });
    expect(findings[0]?.solutions[0]?.description).toContain("core.excludesFile");
  });

  test.skipIf(process.platform === "win32")(
    "reports a symlinked destination component and its redacted path",
    async () => {
      await symlink(home, join(home, ".config"));

      const findings = await doctor();

      expect(findings[0]).toMatchObject({
        status: "warn",
        context: { reason: "symlink", path: "<home>/.config" },
      });
      expect(findings[0]?.solutions[0]?.description).toContain("real directory");
    },
  );

  test.skipIf(process.platform === "win32")(
    "reports a world-writable ignore file with its redacted path, mode, and remedy",
    async () => {
      const ignore = join(home, "custom");
      await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/custom\n");
      await writeFile(ignore, "*.log\n");
      await chmod(ignore, 0o666);

      const findings = await doctor();

      expect(findings[0]).toMatchObject({
        status: "warn",
        subject: "<home>/custom",
        context: { reason: "world-writable", path: "<home>/custom", mode: "0666" },
      });
      expect(findings[0]?.solutions[0]?.description).toContain("chmod o-w");
      expect(findings[0]?.solutions[0]?.description).toContain("<home>/custom");
      expect(JSON.stringify(findings)).not.toContain(home);
    },
  );

  test.skipIf(process.platform === "win32")(
    "quotes the redacted path rather than the raw path in its remedy",
    async () => {
      const ignore = join(home, "custom");
      await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/custom\n");
      await writeFile(ignore, "*.log\n");
      await chmod(ignore, 0o666);
      const findings = await Effect.runPromise(
        gitGlobalIgnoreDoctor(environment(), (value) => value.replaceAll(home, "<home'x>")).pipe(
          Effect.provideService(
            PathsService,
            makeLandoPaths({
              userDataRoot: join(home, "data"),
              userConfRoot: join(home, "conf"),
              userCacheRoot: join(home, "cache"),
            }),
          ),
        ),
      );

      const description = findings[0]?.solutions[0]?.description ?? "";
      expect(description).toContain("'<home'\\''x>/custom'");
      expect(description).not.toContain("'<home'x>/custom'");
    },
  );

  test.skipIf(process.platform === "win32")(
    "reports a read-only ignore file with its mode and remedy",
    async () => {
      const ignore = join(home, "custom");
      await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/custom\n");
      await writeFile(ignore, "*.log\n");
      await chmod(ignore, 0o400);

      const findings = await doctor();

      expect(findings[0]).toMatchObject({
        status: "warn",
        context: { reason: "read-only", path: "<home>/custom", mode: "0400" },
      });
      expect(findings[0]?.solutions[0]?.description).toContain("writable");
    },
  );

  const managedRules = ".lando.local.yml\n.lando.local.ts\n.lando.user.yml\n.lando.user.ts\n";

  test.skipIf(process.platform === "win32")(
    "passes for a symlinked ignore file that covers every rule",
    async () => {
      const target = join(home, "dotfiles", "git", "ignore");
      const link = join(home, ".config", "git", "ignore");
      await mkdir(join(home, "dotfiles", "git"), { recursive: true });
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(target, managedRules);
      await symlink(target, link);

      const findings = await doctor();

      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        name: "git-global-ignore",
        status: "pass",
        context: {
          reason: "symlink",
          path: "<home>/.config/git/ignore",
          targetPath: "<home>/dotfiles/git/ignore",
          managed: "no",
        },
      });
      expect(findings[0]?.context.mode).toBeUndefined();
    },
  );

  test.skipIf(process.platform === "win32")(
    "warns for a symlinked ignore file missing rules and names the resolved target",
    async () => {
      const target = join(home, "dotfiles", "git", "ignore");
      const link = join(home, ".config", "git", "ignore");
      await mkdir(join(home, "dotfiles", "git"), { recursive: true });
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(target, "*.log\n");
      await symlink(target, link);

      const findings = await doctor();

      expect(findings[0]).toMatchObject({
        name: "git-global-ignore",
        status: "warn",
        recovery: "manual",
        subject: "<home>/dotfiles/git/ignore",
        context: {
          reason: "symlink",
          path: "<home>/.config/git/ignore",
          targetPath: "<home>/dotfiles/git/ignore",
          managed: "no",
          missing: ".lando.local.yml, .lando.local.ts, .lando.user.yml, .lando.user.ts",
        },
      });
      expect(findings[0]?.context.mode).toBeUndefined();
      const description = findings[0]?.solutions[0]?.description ?? "";
      expect(description).toContain("'<home>/dotfiles/git/ignore'");
      expect(description).toContain(".lando.local.yml");
      expect(description).not.toContain("real directory");
    },
  );

  test("passes for an ignore file inside a Git work tree that covers every rule", async () => {
    const repo = join(home, "repo");
    const ignore = join(repo, "ignore");
    await mkdir(repo);
    initRepo(repo);
    await writeFile(ignore, managedRules);
    await writeFile(join(home, "global"), "[core]\nexcludesFile = ~/repo/ignore\n");

    const findings = await doctor({ GIT_CONFIG_GLOBAL: join(home, "global") });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      status: "pass",
      context: {
        reason: "inside-git-worktree",
        path: "<home>/repo",
        targetPath: "<home>/repo/ignore",
        managed: "no",
      },
    });
    expect(findings[0]?.context.mode).toMatch(/^0[0-7]{3}$/u);
  });

  test.skipIf(process.platform === "win32")(
    "warns for an unmanaged ignore file missing rules while keeping the offending parent in path",
    async () => {
      const repo = join(home, "repo");
      const ignore = join(repo, "ignore");
      await mkdir(repo);
      initRepo(repo);
      await writeFile(ignore, "*.log\n");
      await writeFile(join(home, "global"), "[core]\nexcludesFile = ~/repo/ignore\n");

      const findings = await doctor({ GIT_CONFIG_GLOBAL: join(home, "global") });

      expect(findings[0]).toMatchObject({
        status: "warn",
        subject: "<home>/repo/ignore",
        context: {
          reason: "inside-git-worktree",
          path: "<home>/repo",
          targetPath: "<home>/repo/ignore",
          managed: "no",
          missing: ".lando.local.yml, .lando.local.ts, .lando.user.yml, .lando.user.ts",
        },
      });
      expect(findings[0]?.context.mode).toMatch(/^0[0-7]{3}$/u);
      const description = findings[0]?.solutions[0]?.description ?? "";
      expect(
        description.startsWith(
          "Add the missing global Git ignore rules to '<home>/repo/ignore' by hand: .lando.local.yml, .lando.local.ts, .lando.user.yml, .lando.user.ts.",
        ),
      ).toBe(true);
      expect(description).toContain("the Git work tree at '<home>/repo' contains it");
      expect(description).toContain(
        "Alternatively, point core.excludesFile outside that Git work tree and rerun.",
      );
      expect(description.match(/Add the missing global Git ignore rules/gu)).toHaveLength(1);
    },
  );

  test.skipIf(process.platform === "win32")(
    "moves or stops including an included config file inside a work tree before hand editing",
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
      const missing = ".lando.local.yml, .lando.local.ts, .lando.user.yml, .lando.user.ts";

      const findings = await doctor();

      expect(findings[0]).toMatchObject({
        status: "warn",
        subject: "<home>/.config/git/ignore",
        context: {
          reason: "inside-git-worktree",
          path: "<home>/repo",
          targetPath: "<home>/.config/git/ignore",
          managed: "no",
          missing,
        },
      });
      const description = findings[0]?.solutions[0]?.description ?? "";
      expect(
        description.startsWith(
          "Lando won't edit your global Git ignore file because the Git config file '<home>/repo/include.gitconfig' sits in '<home>/repo', which is inside a Git work tree.",
        ),
      ).toBe(true);
      expect(description).toContain(
        "Move the Git config file '<home>/repo/include.gitconfig' out of the Git work tree at '<home>/repo', or stop including it, so Lando can manage your global Git ignore file.",
      );
      expect(description).toContain(
        `Alternatively, add the missing global Git ignore rules to '<home>/.config/git/ignore' by hand: ${missing}.`,
      );
      expect(description).not.toContain("contains it");
      expect(description).not.toContain("core.excludesFile");
      expect(description.match(/Move the Git config file/gu)).toHaveLength(1);
      expect(description.match(/stop including it/gu)).toHaveLength(1);
      expect(description.match(/Alternatively, add the missing/gu)).toHaveLength(1);
    },
  );

  test.skipIf(process.platform === "win32")(
    "leads with hand editing for a home-as-repo ignore file missing rules",
    async () => {
      const ignore = join(home, ".config", "git", "ignore");
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(ignore, ".lando.local.yml\n");
      initRepo(home);
      const missing = ".lando.local.ts, .lando.user.yml, .lando.user.ts";

      const findings = await doctor();

      expect(findings[0]).toMatchObject({
        status: "warn",
        subject: "<home>/.config/git/ignore",
        context: {
          reason: "inside-git-worktree",
          path: "<home>",
          targetPath: "<home>/.config/git/ignore",
          managed: "no",
          missing,
        },
      });
      const description = findings[0]?.solutions[0]?.description ?? "";
      expect(
        description.startsWith(
          `Add the missing global Git ignore rules to '<home>/.config/git/ignore' by hand: ${missing}.`,
        ),
      ).toBe(true);
      expect(description).toContain("the Git work tree at '<home>' contains it");
      expect(description).not.toContain("core.excludesFile");
      expect(description.match(/Add the missing global Git ignore rules/gu)).toHaveLength(1);
      expect(description).not.toContain("Lando does not edit");
    },
  );

  test.each([
    ["relative XDG_CONFIG_HOME", { XDG_CONFIG_HOME: "relative-xdg" }, "XDG_CONFIG_HOME", "relative-xdg"],
    ["relative HOME", { HOME: "relative-home" }, "HOME", "relative-home"],
    ["empty GIT_CONFIG_GLOBAL", { GIT_CONFIG_GLOBAL: "" }, "GIT_CONFIG_GLOBAL", undefined],
  ] as const)("names %s in the relative-path solution", async (_label, env, setting, expectedPath) => {
    const findings = await doctor(env);

    expect(findings[0]).toMatchObject({
      status: "warn",
      context: {
        reason: "relative-path",
        ...(expectedPath === undefined ? {} : { path: expectedPath }),
      },
    });
    const description = findings[0]?.solutions[0]?.description ?? "";
    expect(description).toContain(`Set ${setting} to an absolute path`);
    expect(description).not.toContain("core.excludesFile");
  });

  test.skipIf(process.platform === "win32")(
    "keeps an unsafe config source in path and mode and names the readable ignore file as targetPath",
    async () => {
      const config = join(home, "global");
      const ignore = join(home, ".config", "git", "ignore");
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(ignore, "*.log\n");
      await writeFile(config, "[core]\nexcludesFile = ~/.config/git/ignore\n");
      await chmod(config, 0o666);

      const findings = await doctor({ GIT_CONFIG_GLOBAL: config });

      expect(findings[0]).toMatchObject({
        status: "warn",
        subject: "<home>/.config/git/ignore",
        context: {
          reason: "world-writable",
          path: "<home>/global",
          mode: "0666",
          targetPath: "<home>/.config/git/ignore",
          managed: "no",
          missing: ".lando.local.yml, .lando.local.ts, .lando.user.yml, .lando.user.ts",
        },
      });
      const description = findings[0]?.solutions[0]?.description ?? "";
      expect(description).toContain("'<home>/global'");
      expect(description).toContain("'<home>/.config/git/ignore'");
      expect(description).toContain(".lando.local.yml");
    },
  );

  test.skipIf(process.platform === "win32")(
    "reports a config source directory in path and mode and names the included file in its remedy",
    async () => {
      const shared = join(home, "shared");
      const included = join(shared, "extra.gitconfig");
      const ignore = join(home, "custom");
      await mkdir(shared);
      await writeFile(included, "[core]\nexcludesFile = ~/custom\n");
      await writeFile(ignore, "*.log\n");
      await chmod(shared, 0o777);
      await writeFile(join(home, ".gitconfig"), `[include]\npath = ${included}\n`);

      const findings = await doctor();

      expect(findings[0]).toMatchObject({
        status: "warn",
        subject: "<home>/custom",
        context: {
          reason: "world-writable",
          path: "<home>/shared",
          mode: "0777",
          targetPath: "<home>/custom",
          managed: "no",
          missing: ".lando.local.yml, .lando.local.ts, .lando.user.yml, .lando.user.ts",
        },
      });
      const description = findings[0]?.solutions[0]?.description ?? "";
      expect(description).toContain("'<home>/shared/extra.gitconfig'");
      expect(description).toContain("chmod o-w '<home>/shared'");
      expect(description).not.toContain("chmod o-w '<home>/shared/extra.gitconfig'");
      expect(description).toContain("'<home>/custom'");
    },
  );

  test.skipIf(process.platform === "win32")(
    "reports the directory in path and mode for the ignore file's own ancestry",
    async () => {
      const shared = join(home, "shared");
      const ignore = join(shared, "ignore");
      await mkdir(shared);
      await writeFile(ignore, "*.log\n");
      await chmod(shared, 0o777);
      await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/shared/ignore\n");

      const findings = await doctor();

      expect(findings[0]).toMatchObject({
        status: "warn",
        context: { reason: "world-writable", path: "<home>/shared", mode: "0777" },
      });
      expect(findings[0]?.context?.targetPath).toBeUndefined();
      expect(findings[0]?.context?.missing).toBeUndefined();
      expect(findings[0]?.solutions[0]?.description).toContain("chmod o-w '<home>/shared'");
    },
  );

  test.skipIf(process.platform === "win32")("keeps the refusal for a FIFO ignore target", async () => {
    if (Bun.which("mkfifo") === null) return;
    const fifo = join(home, "fifo");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/fifo\n");

    const findings = await doctor();

    expect(findings[0]).toMatchObject({
      status: "warn",
      context: { reason: "not-regular-file", path: "<home>/fifo" },
    });
    expect(findings[0]?.context.managed).toBeUndefined();
    expect(findings[0]?.context.missing).toBeUndefined();
  });

  test.skipIf(process.platform === "win32")(
    "passes for a home-as-repo ignore file that covers every rule",
    async () => {
      const ignore = join(home, ".config", "git", "ignore");
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(ignore, managedRules);
      initRepo(home);

      const findings = await doctor();

      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        status: "pass",
        context: {
          reason: "inside-git-worktree",
          path: "<home>",
          targetPath: "<home>/.config/git/ignore",
          managed: "no",
        },
      });
    },
  );

  test("reports an explicitly disabled excludes file as disabled", async () => {
    await mkdir(join(home, "repo", ".git"), { recursive: true });
    await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile =\n");

    const findings = await doctor();

    expect(findings[0]).toMatchObject({
      status: "warn",
      context: { reason: "disabled" },
    });
    expect(findings[0]?.solutions[0]?.description).toContain("empty value");
  });
});
