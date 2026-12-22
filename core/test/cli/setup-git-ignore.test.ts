import { afterEach, beforeEach, test as bunTest, describe, expect } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { chmod, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { safeTempBase } from "@lando/paths/testing";
import { MessageWarnEvent } from "@lando/sdk/events";
import { EventService, ProcessRunner } from "@lando/sdk/services";
import { Effect, Exit, Schema, Stream } from "effect";
import {
  gitIgnoreWriteWarning,
  runGitIgnoreSetupStep,
} from "../../src/cli/commands/setup/setup-git-ignore-step.ts";

const temp = safeTempBase();
const test = bunTest.skipIf(temp.skipReason !== undefined);

let home = "";

const environment = () => ({
  HOME: home,
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
});

const runStep = async (env: Readonly<Record<string, string>> = {}, runner?: ProcessRunner["Service"]) => {
  const warnings: MessageWarnEvent[] = [];
  const events = EventService.of({
    publish: (event) =>
      Effect.sync(() => {
        if (Schema.is(MessageWarnEvent)(event)) warnings.push(event);
      }),
    subscribe: () => Stream.empty,
    subscribeQueue: Effect.die("unused subscription queue"),
    waitFor: () => Effect.die("unused event wait"),
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.die("unused event wait"),
    query: () => Effect.succeed([]),
  });
  const step = runGitIgnoreSetupStep({ ...environment(), ...env }, join(home, "data")).pipe(
    Effect.provideService(EventService, events),
  );
  const exit = await Effect.runPromiseExit(
    runner === undefined ? step : step.pipe(Effect.provideService(ProcessRunner, runner)),
  );
  return { exit, warnings };
};

const runnerAfterCheckIgnore = (action: () => void) => {
  const base = BunProcessRunner.service;
  let raced = false;
  return ProcessRunner.of({
    ...base,
    run: (input) =>
      base.run(input).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (!raced && input.args.includes("check-ignore")) {
              raced = true;
              action();
            }
          }),
        ),
      ),
  });
};

const initRepo = (dir: string) => {
  const result = Bun.spawnSync(["git", "init", "-q"], { cwd: dir, env: environment() });
  expect(result.exitCode).toBe(0);
};

beforeEach(async () => {
  if (temp.skipReason !== undefined) return;
  home = await temp.mkdtemp("lando-setup-git-ignore-");
});
afterEach(async () => {
  if (home !== "") await rm(home, { recursive: true, force: true });
  home = "";
});

describe.skipIf(!Bun.which("git"))("setup global Git ignore warning", () => {
  test("warns nonfatally with the unsafe target reason and path", async () => {
    await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = relative\n");

    const { exit, warnings } = await runStep();

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
      context: { reason: "relative-path", path: "relative" },
    });
    expect(warnings[0]?.remediation).toContain("Set core.excludesFile to an absolute path");
  });

  test.skipIf(process.platform === "win32")(
    "warns with the offending ignore file and its group/world-write remedy",
    async () => {
      const ignore = join(home, "custom");
      await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/custom\n");
      await writeFile(ignore, "*.log\n");
      await chmod(ignore, 0o666);

      const { exit, warnings } = await runStep();

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
        context: { reason: "world-writable", path: ignore },
      });
      expect(warnings[0]?.remediation).toContain(`chmod o-w '${ignore}'`);
    },
  );

  const managedRules = ".lando.local.yml\n.lando.local.ts\n.lando.user.yml\n.lando.user.ts\n";

  test.skipIf(process.platform === "win32")(
    "stays silent for a symlinked ignore file that covers every rule",
    async () => {
      const target = join(home, "dotfiles", "git", "ignore");
      const link = join(home, ".config", "git", "ignore");
      await mkdir(join(home, "dotfiles", "git"), { recursive: true });
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(target, managedRules);
      await symlink(target, link);

      const { exit, warnings } = await runStep();

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(warnings).toEqual([]);
    },
  );

  test.skipIf(process.platform === "win32")(
    "warns with missing rules and the resolved target for a symlinked ignore file",
    async () => {
      const target = join(home, "dotfiles", "git", "ignore");
      const link = join(home, ".config", "git", "ignore");
      await mkdir(join(home, "dotfiles", "git"), { recursive: true });
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(target, "*.log\n");
      await symlink(target, link);
      const resolvedTarget = await realpath(target);

      const { exit, warnings } = await runStep();

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
        context: {
          reason: "symlink",
          path: link,
          targetPath: resolvedTarget,
          missing: ".lando.local.yml, .lando.local.ts, .lando.user.yml, .lando.user.ts",
        },
      });
      expect(warnings[0]?.context?.mode).toBeUndefined();
      expect(warnings[0]?.body).not.toContain(resolvedTarget);
      expect(warnings[0]?.remediation).toContain(`'${resolvedTarget}'`);
      expect(warnings[0]?.remediation).toContain(".lando.local.yml");
      expect(warnings[0]?.remediation).not.toContain("real directory");
    },
  );

  test.skipIf(process.platform === "win32")(
    "keeps the offending config source in path and mode and names the readable ignore file as targetPath",
    async () => {
      const config = join(home, "global");
      const ignore = join(home, ".config", "git", "ignore");
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(ignore, "*.log\n");
      await writeFile(config, "[core]\nexcludesFile = ~/.config/git/ignore\n");
      await chmod(config, 0o666);

      const { exit, warnings } = await runStep({ GIT_CONFIG_GLOBAL: config });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
        context: {
          reason: "world-writable",
          path: config,
          mode: "0666",
          targetPath: ignore,
          missing: ".lando.local.yml, .lando.local.ts, .lando.user.yml, .lando.user.ts",
        },
      });
      expect(warnings[0]?.body).not.toContain(ignore);
      expect(warnings[0]?.remediation).toContain(config);
      expect(warnings[0]?.remediation).toContain(`'${ignore}'`);
      expect(warnings[0]?.remediation).toContain(".lando.local.yml");
    },
  );

  test.skipIf(process.platform === "win32")(
    "reports a config source directory in path and mode and names the included file in the message",
    async () => {
      const shared = join(home, "shared");
      const included = join(shared, "extra.gitconfig");
      const ignore = join(home, "custom");
      await mkdir(shared);
      await writeFile(included, "[core]\nexcludesFile = ~/custom\n");
      await writeFile(ignore, "*.log\n");
      await chmod(shared, 0o777);
      await writeFile(join(home, ".gitconfig"), `[include]\npath = ${included}\n`);
      const sharedReal = await realpath(shared);
      const includedReal = await realpath(included);
      const ignoreReal = await realpath(ignore);

      const { exit, warnings } = await runStep();

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
        context: {
          reason: "world-writable",
          path: sharedReal,
          mode: "0777",
          targetPath: ignoreReal,
          missing: ".lando.local.yml, .lando.local.ts, .lando.user.yml, .lando.user.ts",
        },
      });
      expect(warnings[0]?.body).toContain(includedReal);
      expect(warnings[0]?.body).toContain(sharedReal);
      expect(warnings[0]?.remediation).toContain(`chmod o-w '${sharedReal}'`);
      expect(warnings[0]?.remediation).not.toContain(`chmod o-w '${includedReal}'`);
      expect(warnings[0]?.remediation).toContain(`'${ignoreReal}'`);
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
      const sharedReal = await realpath(shared);

      const { exit, warnings } = await runStep();

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
        context: { reason: "world-writable", path: sharedReal, mode: "0777" },
      });
      expect(warnings[0]?.context?.targetPath).toBeUndefined();
      expect(warnings[0]?.context?.missing).toBeUndefined();
      expect(warnings[0]?.remediation).toContain(`chmod o-w '${sharedReal}'`);
    },
  );

  test.skipIf(process.platform === "win32")(
    "stays silent for a home-as-repo ignore file that covers every rule",
    async () => {
      const target = join(home, ".config", "git", "ignore");
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(target, managedRules);
      initRepo(home);

      const { exit, warnings } = await runStep();

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(warnings).toEqual([]);
    },
  );

  test.skipIf(process.platform === "win32")(
    "leads with hand editing the target for a home-as-repo ignore file missing rules",
    async () => {
      const target = join(home, ".config", "git", "ignore");
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await writeFile(target, ".lando.local.yml\n");
      initRepo(home);
      const targetReal = await realpath(target);
      const homeReal = await realpath(home);
      const missing = ".lando.local.ts, .lando.user.yml, .lando.user.ts";

      const { exit, warnings } = await runStep();

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
        context: {
          reason: "inside-git-worktree",
          path: homeReal,
          targetPath: targetReal,
          missing,
        },
      });
      const remediation = warnings[0]?.remediation ?? "";
      expect(
        remediation.startsWith(
          `Add the missing global Git ignore rules to '${targetReal}' by hand: ${missing}.`,
        ),
      ).toBe(true);
      expect(remediation).toContain(`the Git work tree at '${homeReal}' contains it`);
      expect(remediation).not.toContain("core.excludesFile");
      expect(remediation.match(/Add the missing global Git ignore rules/gu)).toHaveLength(1);
      expect(remediation).not.toContain("Lando does not edit");
    },
  );

  test.skipIf(process.platform === "win32")(
    "offers hand editing and relocating core.excludesFile for a repo inside home",
    async () => {
      const repo = join(home, "repo");
      const ignore = join(repo, "ignore");
      await mkdir(repo);
      initRepo(repo);
      await writeFile(ignore, "*.log\n");
      await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/repo/ignore\n");
      const repoReal = await realpath(repo);
      const ignoreReal = await realpath(ignore);
      const missing = ".lando.local.yml, .lando.local.ts, .lando.user.yml, .lando.user.ts";

      const { exit, warnings } = await runStep();

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(warnings).toHaveLength(1);
      const remediation = warnings[0]?.remediation ?? "";
      expect(
        remediation.startsWith(
          `Add the missing global Git ignore rules to '${ignoreReal}' by hand: ${missing}.`,
        ),
      ).toBe(true);
      expect(remediation).toContain(`the Git work tree at '${repoReal}' contains it`);
      expect(remediation).toContain(
        "Alternatively, point core.excludesFile outside that Git work tree and rerun.",
      );
      expect(remediation.match(/Add the missing global Git ignore rules/gu)).toHaveLength(1);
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
      const repoReal = await realpath(repo);
      const includeReal = await realpath(include);
      const ignoreReal = await realpath(ignore);
      const missing = ".lando.local.yml, .lando.local.ts, .lando.user.yml, .lando.user.ts";

      const { exit, warnings } = await runStep();

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
        context: {
          reason: "inside-git-worktree",
          path: repoReal,
          targetPath: ignoreReal,
          missing,
        },
      });
      const remediation = warnings[0]?.remediation ?? "";
      expect(
        remediation.startsWith(
          `Move the Git config file '${includeReal}' out of the Git work tree at '${repoReal}', or stop including it, so Lando can manage your global Git ignore file.`,
        ),
      ).toBe(true);
      expect(remediation).toContain(
        `Alternatively, add the missing global Git ignore rules to '${ignoreReal}' by hand: ${missing}.`,
      );
      expect(remediation).not.toContain("contains it");
      expect(remediation).not.toContain("core.excludesFile");
      expect(remediation.match(/Move the Git config file/gu)).toHaveLength(1);
      expect(remediation.match(/stop including it/gu)).toHaveLength(1);
      expect(remediation.match(/Alternatively, add the missing/gu)).toHaveLength(1);
      expect(warnings[0]?.body).toContain(
        `the Git config file '${includeReal}' sits in '${repoReal}', which is inside a Git work tree`,
      );
    },
  );

  test.each([
    ["relative XDG_CONFIG_HOME", { XDG_CONFIG_HOME: "relative-xdg" }, "XDG_CONFIG_HOME", "relative-xdg"],
    ["relative HOME", { HOME: "relative-home" }, "HOME", "relative-home"],
    ["empty GIT_CONFIG_GLOBAL", { GIT_CONFIG_GLOBAL: "" }, "GIT_CONFIG_GLOBAL", undefined],
  ] as const)("names %s in the relative-path remedy", async (_label, env, setting, expectedPath) => {
    const { exit, warnings } = await runStep(env);

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.context).toMatchObject({
      reason: "relative-path",
      ...(expectedPath === undefined ? {} : { path: expectedPath }),
    });
    const remediation = warnings[0]?.remediation ?? "";
    expect(remediation).toContain(`Set ${setting} to an absolute path`);
    expect(remediation).not.toContain("core.excludesFile");
  });

  test("stays silent when the user explicitly disables global excludes", async () => {
    await mkdir(join(home, "repo", ".git"), { recursive: true });
    await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile =\n");

    const { exit, warnings } = await runStep();

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(warnings).toEqual([]);
  });

  test("stays silent when Git is absent from PATH", async () => {
    const empty = join(home, "empty-path");
    await mkdir(empty);

    const { exit, warnings } = await runStep({ PATH: empty });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(warnings).toEqual([]);
    expect(await Bun.file(join(home, ".config", "git", "ignore")).exists()).toBe(false);
  });

  test("warns with commit-refused when the ignore file changes before the write commits", async () => {
    const ignore = join(home, "custom");
    await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/custom\n");
    const runner = runnerAfterCheckIgnore(() => writeFileSync(ignore, "my rule\n"));

    const { exit, warnings } = await runStep({}, runner);

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
      context: { reason: "commit-refused", path: ignore },
    });
    expect(warnings[0]?.body).toContain("left it unchanged");
    expect(warnings[0]?.remediation).toContain("changed");
  });

  test.skipIf(process.platform === "win32")(
    "keeps a typed revalidation refusal with its reason, path, mode, and remedy",
    async () => {
      const ignore = join(home, "custom");
      await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/custom\n");
      await writeFile(ignore, "*.log\n");
      const runner = runnerAfterCheckIgnore(() => chmodSync(ignore, 0o666));

      const { exit, warnings } = await runStep({}, runner);

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
        context: { reason: "world-writable", path: ignore, mode: "0666" },
      });
      expect(warnings[0]?.body).toContain("no longer safe to write");
      expect(warnings[0]?.body).toContain("left it unchanged");
      expect(warnings[0]?.remediation).toContain(`chmod o-w '${ignore}'`);
    },
  );

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports an I/O failure distinctly from a concurrent edit",
    async () => {
      const ignore = join(home, "custom");
      await writeFile(join(home, ".gitconfig"), "[core]\nexcludesFile = ~/custom\n");
      const runner = runnerAfterCheckIgnore(() => chmodSync(home, 0o500));
      try {
        const { exit, warnings } = await runStep({}, runner);

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatchObject({
          code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
          context: { reason: "write-failed", path: ignore },
        });
        expect(warnings[0]?.body).toContain("could not write");
        expect(warnings[0]?.body).toContain("left it unchanged");
        expect(warnings[0]?.body).not.toContain("changed before Lando");
        expect(await Bun.file(ignore).exists()).toBe(false);
      } finally {
        await chmod(home, 0o700);
      }
    },
  );

  test("a directory-sync failure after publication does not claim the file was left unchanged", () => {
    const warning = gitIgnoreWriteWarning({ status: "sync-failed", path: "/tmp/ignored" }, (value) => value);

    expect(warning).toMatchObject({
      code: "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN",
      context: { reason: "sync-failed", path: "/tmp/ignored" },
    });
    expect(warning.message).toContain("already updated");
    expect(warning.message).not.toContain("left it unchanged");
    expect(warning.remediation).not.toContain("unchanged");
  });

  test("quotes the redacted path, not the raw path, in the warning remedy", () => {
    const warning = gitIgnoreWriteWarning(
      { status: "failed", reason: "write-failed", path: "/tmp/raw" },
      () => "<home'x>/custom",
    );

    expect(warning.remediation).toContain("'<home'\\''x>/custom'");
    expect(warning.remediation).not.toContain("'<home'x>/custom'");
  });
});
