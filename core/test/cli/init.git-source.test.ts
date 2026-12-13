import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { RecipeManifestValidationError } from "@lando/sdk/errors";
import { parseInitSourceFlags } from "../../src/cli/commands/init-source.ts";
import { withGitRecipeRepository } from "../_support/git-recipe-http.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(repoRoot, "core/bin/lando.ts");

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-init-git-source-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runCli = async (args: ReadonlyArray<string>, cwd: string): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd: [process.execPath, cliEntry, ...args],
    cwd,
    env: { ...process.env, LANDO_USER_DATA_ROOT: join(cwd, "lando-data") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

describe("lando init git source parsing", () => {
  test("shared parser maps --source=git --url --path into InitAppOptions fields", () => {
    expect(
      parseInitSourceFlags({ source: "git", url: "https://example.test/repo.git", path: "packages/foo" }),
    ).toEqual({ source: "git", url: "https://example.test/repo.git", path: "packages/foo" });
  });

  test("implicit Git accepts --path as an override of the inline subdirectory", () => {
    expect(
      parseInitSourceFlags({
        recipe: "https://example.test/repo.git@main#example",
        path: "packages/foo",
      }),
    ).toEqual({ source: "git", url: "https://example.test/repo.git", ref: "main", path: "packages/foo" });
  });

  test.each([
    [{ package: "demo", url: "foo" }, "--package"],
    [{ url: "foo", path: "example", id: "demo" }, "--url"],
    [{ path: "example", id: "demo", checksum: "sha256:abcd" }, "--id"],
    [{ source: " ", checksum: "sha256:abcd" }, "--checksum"],
  ] as const)("implicit Git rejects source-only flags %j at parsing", (flags, source) => {
    expect(() => parseInitSourceFlags({ recipe: "git+file:///missing.git@main#example", ...flags })).toThrow(
      expect.objectContaining({ _tag: "RecipeSourceError", kind: "unsupported-source", source }),
    );
  });

  test("shared parser rejects --source=git without --url with one message", () => {
    expect(() => parseInitSourceFlags({ source: "git" })).toThrow(
      "lando init --source=git requires --url=<git-url>.",
    );
  });

  test("source entry reports the shared --source=git missing --url message", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["init", "--source=git", "--no-interactive"], dir);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("lando init --source=git requires --url=<git-url>.");
    });
  });
});

describe("lando init git source native CLI dispatch", () => {
  test("dispatch under a $bunfs root URL reports the --source=git missing --url message", async () => {
    const { runCli } = await import("../../src/cli/run.ts");
    const writes: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr) as typeof process.stderr.write;
    const previousExitCode = process.exitCode;
    try {
      (process.stderr as unknown as { write: typeof process.stderr.write }).write = ((
        chunk: string | Uint8Array,
      ) => {
        writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        return true;
      }) as typeof process.stderr.write;
      process.exitCode = undefined;
      await runCli({
        argv: ["init", "--source=git", "--no-interactive"],
        rootUrl: "file:///$bunfs/lando.ts",
      });
      expect(process.exitCode as number | undefined).toBe(1);
      expect(writes.join("")).toContain("lando init --source=git requires --url=<git-url>.");
    } finally {
      (process.stderr as unknown as { write: typeof process.stderr.write }).write = originalWrite;
      process.exitCode = previousExitCode ?? 0;
    }
  });

  test("initApp rejects invalid git config before writing", async () => {
    await withTempCwd(async (dir) => {
      const { initAppWithOwnerOnlyFileAccess: initApp } = await import("../_support/private-file-access.ts");
      const { makeGitRecipeTransport, withRecipeSources } = await import(
        "../_support/recipe-source-session.ts"
      );
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = join(dir, "data");
      try {
        await withRecipeSources(
          {
            root: join(dir, "sources"),
            git: makeGitRecipeTransport({
              commitSha: "a".repeat(40),
              manifest:
                "id: git-recipe\ntitle: Git Recipe\ndescription: Parsed before render.\nversion: 0.0.1\nconfig: invalid\n",
            }),
          },
          async ({ session, store }) => {
            try {
              await initApp({
                cwd: dir,
                source: "git",
                url: "https://example.test/recipe.git",
                name: "git-app",
                nonInteractive: true,
                sources: session,
                recipeSourceStore: store,
              });
              throw new Error("expected initApp to reject invalid config");
            } catch (error) {
              expect(error).toBeInstanceOf(RecipeManifestValidationError);
              if (!(error instanceof RecipeManifestValidationError)) throw error;
              expect(error.source).toContain("recipe.yml");
            }
          },
        );
        expect(await Bun.file(join(dir, "git-app", ".lando.yml")).exists()).toBe(false);
      } finally {
        if (previousDataRoot === undefined) process.env.LANDO_USER_DATA_ROOT = undefined;
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });
});

describe.skipIf(Bun.which("git") === null)("lando init git source stale fallback", () => {
  test("JSON output reports a cached-commit fallback as a coded warning", async () => {
    await withGitRecipeRepository(async ({ root, server, repository }) => {
      const tip = repository.commits[2];
      if (tip === undefined) throw new Error("Missing tip fixture commit");
      const url = server.url("remote.git");
      const env = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !/^(?:https?|all|no)_proxy$/iu.test(name)),
        ),
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
      };
      const init = async (name: string) => {
        const proc = Bun.spawn({
          cmd: [
            process.execPath,
            cliEntry,
            "init",
            join(root, name),
            "--source=git",
            `--url=${url}@main`,
            `--name=${name}`,
            "--yes",
            "--format=json",
          ],
          cwd: root,
          env,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        expect(code, stdout + stderr).toBe(0);
        return JSON.parse(stdout);
      };

      expect((await init("fresh")).warnings).toEqual([]);
      server.failWith(503);
      expect((await init("stale")).warnings).toEqual([
        {
          code: "LANDO_RECIPE_SOURCE_STALE",
          message: `Could not refresh git recipe ${url}@main; using cached commit ${tip}.`,
          remediation: expect.any(String),
          context: { source: url, ref: "main", commit: tip },
        },
      ]);
    });
  });
});
