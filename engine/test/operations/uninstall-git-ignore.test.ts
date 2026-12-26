import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { uninstall } from "../../src/operations/uninstall.ts";
import { planGitGlobalIgnore } from "../../src/services/git-global-ignore.ts";
import {
  makeDarwinDefaultUninstallRoots,
  makeUninstallRoots,
  sandboxUninstallOptions,
} from "./uninstall-support.ts";

test
  .skipIf(!Bun.which("git") || process.platform === "win32")
  .each(["read-only", "outside home", "symlink", "work tree"])(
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
      if (scenario === "work tree") {
        const initialized = Bun.spawnSync(["git", "init", "-q"], { cwd: roots.userConfRoot });
        expect(initialized.exitCode).toBe(0);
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
        expect((await Effect.runPromise(plan.install)).status).toBe("published");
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

test
  .skipIf(!Bun.which("git") || process.platform === "win32")
  .each(["config", "init", "check-ignore"] as const)(
  "purge protects a nested excludes file when Git %s fails",
  async (phase) => {
    const roots = makeUninstallRoots("lando-uninstall-git-protection-");
    const ignore = join(roots.userConfRoot, "ignore");
    const sentinel = join(roots.userConfRoot, "sentinel");
    const original = "# personal sentinel rule\n*.personal\n";
    const gitBin = join(roots.root, "bin");
    try {
      await mkdir(roots.userConfRoot);
      await mkdir(roots.userDataRoot);
      await mkdir(gitBin);
      await writeFile(join(roots.root, ".gitconfig"), "[core]\nexcludesFile = ~/config/ignore\n");
      await writeFile(ignore, original);
      await writeFile(sentinel, "other configuration");
      const git = Bun.which("git");
      if (!git) throw new Error("Git unavailable");
      await symlink(git, join(gitBin, "real-git"));
      await writeFile(
        join(gitBin, "git"),
        `#!/bin/sh\nif [ "$1" = "${phase}" ]; then exit 42; fi\nexec "\${0%/*}/real-git" "$@"\n`,
        { mode: 0o700 },
      );
      const options = sandboxUninstallOptions(roots, {
        env: { HOME: roots.root, PATH: `${gitBin}${delimiter}${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: "1" },
        yes: true,
        purge: true,
      });
      const run = (dryRun: boolean) =>
        Effect.runPromise(
          uninstall({ ...options, dryRun }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        );
      const preview = await run(true);
      const result = await run(false);
      expect(result.failed).toBe(false);
      expect(result.steps.find((step) => step.id === "git-global-ignore")).toMatchObject({
        status: "skipped",
        target: phase === "config" ? "Git global excludes file" : ignore,
        detail: "Could not verify the global Git ignore file. Review it manually.",
      });
      expect(await readFile(ignore, "utf8")).toBe(original);
      expect(preview.steps.find((step) => step.id === "user-conf-root")?.detail).toContain(
        phase === "config" ? roots.userConfRoot : ignore,
      );
      expect(existsSync(sentinel)).toBe(phase === "config");
      expect(existsSync(roots.userDataRoot)).toBe(false);
    } finally {
      await rm(roots.root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("git"))(
  "purge reports blocked cleanup on a combined data root and can retry with known Git excludes",
  async () => {
    const roots = makeDarwinDefaultUninstallRoots();
    const bin = join(roots.root, "empty-path");
    const git = join(roots.userConfRoot, "git");
    const file = join(git, "ignore");
    const data = join(roots.userDataRoot, "app-data.txt");
    try {
      expect(roots.userDataRoot).toBe(roots.userConfRoot);
      await mkdir(git, { recursive: true });
      await mkdir(bin);
      await writeFile(file, "*.personal\n");
      await writeFile(data, "test data");
      const options = sandboxUninstallOptions(roots, {
        env: { HOME: roots.root, PATH: bin, GIT_CONFIG_NOSYSTEM: "1" },
        yes: true,
        purge: true,
      });
      const run = (dryRun: boolean) =>
        Effect.runPromise(
          uninstall({ ...options, dryRun }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        );
      const preview = await run(true);
      expect(preview.steps.find((step) => step.id === "user-data-root")).toMatchObject({
        status: "manual",
        detail: expect.stringContaining("configuration and data share a directory"),
      });
      const result = await run(false);
      expect(result.failed).toBe(true);
      expect(result.steps.find((step) => step.id === "user-data-root")).toMatchObject({ outcome: "failed" });
      expect(await readFile(data, "utf8")).toBe("test data");
      expect(await readFile(file, "utf8")).toBe("*.personal\n");

      const retry = await Effect.runPromise(
        uninstall({
          ...options,
          env: {
            HOME: roots.root,
            XDG_CONFIG_HOME: roots.userConfRoot,
            PATH: process.env.PATH,
            GIT_CONFIG_NOSYSTEM: "1",
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          },
        }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      expect(retry.failed).toBe(false);
      expect(existsSync(data)).toBe(false);
      expect(await readFile(file, "utf8")).toBe("*.personal\n");
    } finally {
      await rm(roots.root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("git"))(
  "purge removes the config root when Git explicitly disables global excludes",
  async () => {
    const roots = makeUninstallRoots("lando-uninstall-git-disabled-");
    const env = {
      HOME: roots.root,
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    };
    try {
      await mkdir(roots.userConfRoot);
      await mkdir(roots.userDataRoot);
      await writeFile(join(roots.root, ".gitconfig"), "[core]\nexcludesFile =\n");
      await writeFile(join(roots.userConfRoot, "sentinel"), "Lando configuration");
      // Setup must still leave an explicit empty excludesFile alone.
      expect(
        await Effect.runPromise(planGitGlobalIgnore({ env, userDataRoot: roots.userDataRoot })),
      ).toMatchObject({
        status: "unsafe",
        reason: "disabled",
      });
      const result = await Effect.runPromise(
        uninstall(sandboxUninstallOptions(roots, { env, yes: true, purge: true })).pipe(
          Effect.provide(PrivateFileAccessService.layer),
        ),
      );
      expect(result.failed).toBe(false);
      expect(result.steps.find((step) => step.id === "git-global-ignore")?.status).toBe("skipped");
      expect(existsSync(roots.userConfRoot)).toBe(false);
    } finally {
      await rm(roots.root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("git") || process.platform === "win32")(
  "purge reports a directory-flush failure after removal as completed with a note",
  async () => {
    const roots = makeUninstallRoots("lando-uninstall-git-sync-");
    const env = {
      HOME: roots.root,
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    };
    const ignoreDir = join(roots.root, "gitconfig");
    const ignore = join(ignoreDir, "ignore");
    const original = "# mine\n";
    try {
      await mkdir(ignoreDir);
      await mkdir(roots.userDataRoot);
      await mkdir(roots.userConfRoot);
      await writeFile(ignore, original);
      await writeFile(join(roots.root, ".gitconfig"), `[core]\nexcludesFile = "${ignore}"\n`);
      const plan = await Effect.runPromise(planGitGlobalIgnore({ env, userDataRoot: roots.userDataRoot }));
      if (plan.status !== "inspected" || !plan.install) throw new Error("No install planned");
      expect((await Effect.runPromise(plan.install)).status).toBe("published");

      await chmod(ignoreDir, 0o300);

      const result = await Effect.runPromise(
        uninstall(sandboxUninstallOptions(roots, { env, yes: true, purge: true })).pipe(
          Effect.provide(PrivateFileAccessService.layer),
        ),
      );

      expect(result.failed).toBe(false);
      const step = result.steps.find((entry) => entry.id === "git-global-ignore");
      expect(step).toMatchObject({ status: "owned", outcome: "completed" });
      expect(step?.outcome === "completed" ? step.detail : "").toContain("already in place");
      expect(step?.outcome === "completed" ? step.detail : "").toContain("could not be flushed");
      expect(await readFile(ignore, "utf8")).toBe(original);
    } finally {
      await chmod(ignoreDir, 0o700).catch(() => undefined);
      await rm(roots.root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("git") || process.platform === "win32")(
  "purge reports a removal that cannot write as failed",
  async () => {
    const roots = makeUninstallRoots("lando-uninstall-git-failed-");
    const env = {
      HOME: roots.root,
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    };
    const ignoreDir = join(roots.root, "gitconfig");
    const ignore = join(ignoreDir, "ignore");
    try {
      await mkdir(ignoreDir);
      await mkdir(roots.userDataRoot);
      await mkdir(roots.userConfRoot);
      await writeFile(ignore, "# mine\n");
      await writeFile(join(roots.root, ".gitconfig"), `[core]\nexcludesFile = "${ignore}"\n`);
      const plan = await Effect.runPromise(planGitGlobalIgnore({ env, userDataRoot: roots.userDataRoot }));
      if (plan.status !== "inspected" || !plan.install) throw new Error("No install planned");
      expect((await Effect.runPromise(plan.install)).status).toBe("published");

      await chmod(ignoreDir, 0o500);

      const result = await Effect.runPromise(
        uninstall(sandboxUninstallOptions(roots, { env, yes: true, purge: true })).pipe(
          Effect.provide(PrivateFileAccessService.layer),
        ),
      );

      expect(result.failed).toBe(true);
      expect(result.steps.find((entry) => entry.id === "git-global-ignore")).toMatchObject({
        status: "owned",
        outcome: "failed",
        error: "Could not safely update the Git ignore file. Check access and retry purge.",
      });
      expect(await readFile(ignore, "utf8")).toContain(".lando.local.yml");
    } finally {
      await chmod(ignoreDir, 0o700).catch(() => undefined);
      await rm(roots.root, { recursive: true, force: true });
    }
  },
);
