import { describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { uninstall } from "../../src/operations/uninstall.ts";
import { planGitGlobalIgnore } from "../../src/services/git-global-ignore.ts";
import { makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support.ts";

test.skipIf(!Bun.which("git") || process.platform === "win32").each(["read-only", "outside home", "symlink"])(
  "purge preserves personal rules in an uneditable global excludes file (%s)",
  async (scenario) => {
    const roots = makeUninstallRoots("lando-uninstall-git-");
    const home = scenario === "outside home" ? join(roots.root, "home") : roots.root;
    const link = join(roots.userConfRoot, "git");
    const dotfiles = join(home, "dotfiles", "git");
    const ignore = join(scenario === "symlink" ? link : roots.userConfRoot, "ignore");
    const original = "# mine\n*.personal\n";
    try {
      await mkdir(roots.userConfRoot);
      await mkdir(roots.userDataRoot);
      if (home !== roots.root) await mkdir(home);
      if (scenario === "symlink") {
        await mkdir(dotfiles, { recursive: true });
        await symlink(dotfiles, link);
      }
      await writeFile(join(home, ".gitconfig"), `[core]\nexcludesFile = "${ignore}"\n`);
      await writeFile(ignore, original);
      if (scenario === "read-only") await chmod(ignore, 0o400);
      const env = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };
      const options = sandboxUninstallOptions(roots, { env, yes: true, purge: true });
      const result = await Effect.runPromise(
        uninstall(options).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      expect(result.failed).toBe(false);
      if (scenario === "symlink") {
        expect(await readFile(join(dotfiles, "ignore"), "utf8")).toBe(original);
        expect(await readlink(link)).toBe(dotfiles);
      }
      expect(await readFile(ignore, "utf8")).toBe(original);
      expect(result.steps.find((step) => step.id === "git-global-ignore")?.status).toBe("skipped");
    } finally {
      await rm(roots.root, { recursive: true, force: true });
    }
  },
);

describe.skipIf(!Bun.which("git"))("uninstall global Git ignore rules", () => {
  test.each([
    ["preview", "owned"],
    ["keep-data", "skipped"],
    ["purge", "owned"],
    ["another install", "user-owned"],
    ["edited", "manual"],
    ["changed after planning", "owned"],
    ["inside config root", "owned"],
  ] as const)(
    "%s preserves all but the unchanged owned block on confirmed purge",
    async (scenario, status) => {
      const roots = makeUninstallRoots("lando-uninstall-git-");
      const env = {
        HOME: roots.root,
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      };
      const nested = scenario === "inside config root";
      const ignore = join(nested ? roots.userConfRoot : roots.root, "ignore");
      const original = ".lando.user.ts\n# mine\n";
      try {
        await mkdir(roots.userDataRoot);
        await mkdir(roots.userConfRoot);
        await writeFile(
          join(roots.root, ".gitconfig"),
          `[core]\nexcludesFile = ~/${nested ? "config/" : ""}ignore\n`,
        );
        await writeFile(ignore, original);
        const plan = await Effect.runPromise(
          planGitGlobalIgnore({
            env,
            userDataRoot: scenario === "another install" ? join(roots.root, "other") : roots.userDataRoot,
          }),
        );
        if (plan.status !== "inspected" || !plan.install) throw new Error("No install planned");
        expect(await Effect.runPromise(plan.install)).toBe(true);
        const installed = await readFile(ignore, "utf8");
        const edited = installed.replace(".lando.local.yml", "my-rule");
        if (scenario === "edited") await writeFile(ignore, edited);
        const options = sandboxUninstallOptions(roots, {
          env,
          dryRun: scenario === "preview",
          yes: true,
          purge: scenario !== "keep-data",
          keepData: scenario === "keep-data",
          cleanupDiscoveredApps: async () => {
            if (scenario === "changed after planning") await writeFile(ignore, edited);
          },
        });
        const result = await Effect.runPromise(
          uninstall(options).pipe(Effect.provide(PrivateFileAccessService.layer)),
        );
        const step = result.steps.find((entry) => entry.id === "git-global-ignore");
        expect(result.failed).toBe(false);
        expect(step?.status).toBe(status);
        if (scenario === "changed after planning") expect(step?.outcome).toBe("manual");
        const expected =
          nested || scenario === "purge"
            ? original
            : scenario === "edited" || scenario === "changed after planning"
              ? edited
              : installed;
        expect(await readFile(ignore, "utf8")).toBe(expected);
      } finally {
        await rm(roots.root, { recursive: true, force: true });
      }
    },
  );
});
