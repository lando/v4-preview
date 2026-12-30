import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { symlink } from "node:fs/promises";
import { join, sep } from "node:path";
import { Effect } from "effect";
import { inspectGitWorktree } from "../src/worktree-inspection.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const run = Effect.runPromise;

describe.skipIf(Bun.which("git") === null)("inert effective config", () => {
  test("uses content settings from a Git listing with an unknown scope", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "tracked", "one\n");
      await f.file(repo, "ignore-list", "extra\n");
      f.commit(repo);
      await f.file(repo, "extra", "ignored\n");
      f.git(repo, "config", "core.excludesFile", "ignore-list");
      const runner = f.host.runner;
      const host = {
        ...f.host,
        runner: {
          ...runner,
          run: (request: Parameters<typeof runner.run>[0]) =>
            runner.run(request).pipe(
              Effect.map((result) =>
                request.args.includes("--show-scope") && request.args.includes("--list")
                  ? {
                      ...result,
                      stdout: result.stdout.replace(/(^|\0)local\0(?=core\.excludesfile\n)/u, "$1unknown\0"),
                    }
                  : result,
              ),
            ),
        },
      };

      const pin = await run(pinGitWorktree(host, repo));
      expect((await run(inspectGitWorktree(host, pin))).ignored).toEqual(["extra"]);
    }));

  test("applies matching global gitdir and branch includes but not nonmatching includes", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "tracked", "one\n");
      f.commit(repo);
      await f.file(
        f.home,
        ".gitconfig",
        [
          `[includeIf "gitdir:${join(repo, ".git").split(sep).join("/")}"]`,
          "  path = gitdir-settings",
          '[includeIf "onbranch:main"]',
          "  path = branch-settings",
          '[includeIf "onbranch:other"]',
          "  path = other-settings",
          "",
        ].join("\n"),
      );
      await f.file(f.home, "gitdir-settings", "[core]\nexcludesFile = ~/gitdir-ignore\n");
      await f.file(f.home, "branch-settings", "[core]\nattributesFile = ~/branch-attributes\n");
      await f.file(f.home, "other-settings", "[core]\nexcludesFile = ~/other-ignore\n");
      await f.file(f.home, "gitdir-ignore", "matching\n");
      await f.file(f.home, "branch-attributes", "tracked text eol=lf\n");
      await f.file(f.home, "other-ignore", "nonmatching\n");
      await f.file(repo, "tracked", "one\r\n");
      await f.file(repo, "matching", "ignored\n");
      await f.file(repo, "nonmatching", "untracked\n");

      const pin = await run(pinGitWorktree(f.host, repo));
      expect(await run(inspectGitWorktree(f.host, pin))).toMatchObject({
        changed: [],
        ignored: ["matching"],
        untracked: ["nonmatching"],
      });
    }));

  test("applies repository includes in load order without activating included filters", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "tracked", "line\n");
      f.commit(repo);
      await f.file(repo, "tracked", "line\r\n");
      await f.file(repo, ".gitattributes", "tracked filter=marker\n");
      const assertInert = await f.hostile(repo);
      const command = f.git(repo, "config", "filter.marker.clean");
      f.git(repo, "config", "--unset", "filter.marker.clean");
      f.git(repo, "config", "core.autocrlf", "false");
      await f.file(repo, ".git/included", `[core]\nautocrlf = true\n[filter "marker"]\nclean = ${command}\n`);
      f.git(repo, "config", "include.path", "included");

      const pin = await run(pinGitWorktree(f.host, repo));
      expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual([]);
      await assertInert();
    }));

  test("rejects a checkout redirect introduced through repository or worktree config includes", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "tracked", "one\n");
      f.commit(repo);
      f.git(repo, "config", "extensions.worktreeConfig", "true");
      const pin = await run(pinGitWorktree(f.host, repo));
      await f.file(repo, ".git/redirect", "[core]\nworktree = ../..\n");
      for (const scope of ["--local", "--worktree"]) {
        f.git(repo, "config", scope, "include.path", "redirect");
        await expect(run(inspectGitWorktree(f.host, pin))).rejects.toMatchObject({
          reason: "git-redirected",
        });
        f.git(repo, "config", scope, "--unset", "include.path");
      }
    }));

  test("uses the last excludes setting and resolves its relative path from the checkout root", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "tracked", "one\n");
      await f.file(repo, "local-ignore", "local-only\n");
      await f.file(repo, "worktree-ignore", "worktree-only\n");
      f.commit(repo);
      await f.file(f.xdg, "git/ignore", "default-only\n");
      await f.file(f.home, ".gitconfig", "[core]\nexcludesFile = ~/global-ignore\n");
      await f.file(f.home, "global-ignore", "global-only\n");
      f.git(repo, "config", "core.excludesFile", "local-ignore");
      f.git(repo, "config", "extensions.worktreeConfig", "true");
      f.git(repo, "config", "--worktree", "core.excludesFile", "worktree-ignore");
      for (const name of ["default-only", "global-only", "local-only", "worktree-only"])
        await f.file(repo, name, "one\n");

      const pin = await run(pinGitWorktree(f.host, repo));
      expect(await run(inspectGitWorktree(f.host, pin))).toMatchObject({
        ignored: ["worktree-only"],
        untracked: ["default-only", "global-only", "local-only"],
      });
    }));

  test.for(["empty string", "/dev/null", "link to /dev/null"] as const)(
    "treats %s as empty excludes and attributes instead of using the XDG defaults",
    (setting, { skip }) => {
      if (setting !== "empty string" && process.platform === "win32") {
        skip("This case requires the POSIX null device.");
        return;
      }
      return withGitFixture(async (f) => {
        const repo = await f.init("source");
        f.git(repo, "config", "core.autocrlf", "false");
        await f.file(repo, "tracked", "one\n");
        f.commit(repo);
        await f.file(f.xdg, "git/ignore", "extra\n");
        await f.file(f.xdg, "git/attributes", "tracked text eol=lf\n");
        await f.file(repo, "tracked", "one\r\n");
        await f.file(repo, "extra", "untracked\n");
        if (setting === "link to /dev/null") await symlink("/dev/null", join(f.home, "null-link"));
        const path =
          setting === "empty string" ? "" : setting === "/dev/null" ? setting : "../home/null-link";
        f.git(repo, "config", "core.excludesFile", path);
        f.git(repo, "config", "core.attributesFile", path);
        const pin = await run(pinGitWorktree(f.host, repo));

        expect(await run(inspectGitWorktree(f.host, pin))).toMatchObject({
          changed: ["tracked"],
          ignored: [],
          untracked: ["extra"],
        });
      });
    },
  );

  test.skipIf(process.platform === "win32").for(["core.excludesFile", "core.attributesFile"] as const)(
    "refuses a non-null character device configured as %s",
    (key) =>
      withGitFixture(async (f) => {
        const repo = await f.init("source");
        await f.file(repo, "tracked", "one\n");
        f.commit(repo);
        f.git(repo, "config", key, "/dev/zero");
        const pin = await run(pinGitWorktree(f.host, repo));

        await expect(run(inspectGitWorktree(f.host, pin))).rejects.toMatchObject({
          reason: "git-redirected",
        });
      }),
  );
});
