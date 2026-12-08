import { expect, test } from "bun:test";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MIDDLE, withGitRecipeRepository } from "../_support/git-recipe-http.ts";

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;
test.skipIf(suppliedBinary === undefined)(
  "compiled CLI acquires a non-tip HTTP Git include and recipe without host git",
  async () => {
    if (suppliedBinary === undefined) throw new Error("Missing compiled CLI");
    if (Bun.which("git") === null) throw new Error("Host Git is required only to run the fixture server");
    await withGitRecipeRepository(async ({ root, server, repository }) => {
      const sha = repository.commits[1];
      if (sha === undefined) throw new Error("Missing middle fixture commit");
      const url = server.url("old.git");
      const app = join(root, "app");
      const emptyPath = join(root, "empty-path");
      await mkdir(app);
      await mkdir(emptyPath);
      await writeFile(
        join(app, ".lando.yml"),
        `name: git-include
runtime: 4
includes:
  - source: ${url}
    path: fragment.yml
    version: ${sha}
`,
      );
      const env = {
        ...process.env,
        HOME: root,
        PATH: emptyPath,
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
      };
      const run = async (args: readonly string[], cwd = app, cache = env.LANDO_USER_CACHE_ROOT) => {
        const proc = Bun.spawn({
          cmd: [resolve(suppliedBinary), ...args],
          cwd,
          env: { ...env, LANDO_USER_CACHE_ROOT: cache },
          timeout: 20_000,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        expect(code, stdout + stderr).toBe(0);
      };
      await run(["app:config", "--format=json"]);
      expect(Bun.YAML.parse(await Bun.file(join(app, ".lando.lock.yml")).text())).toMatchObject({
        includes: [{ resolved: sha, checksum: new Bun.CryptoHasher("sha256").update(MIDDLE).digest("hex") }],
      });
      expect(server.requests.filter((request) => request.method === "POST")).toHaveLength(1);
      const destination = join(root, "generated");
      await run(
        [
          "init",
          destination,
          "--source=git",
          `--url=${url}@${sha}`,
          "--name=git-recipe",
          "--no-interactive",
          "--yes",
          "--format=json",
        ],
        root,
        join(root, "recipe-cache"),
      );
      expect(Bun.YAML.parse(await Bun.file(join(destination, ".lando.yml")).text())).toMatchObject({
        name: "git-recipe",
        runtime: 4,
        services: { cache: { type: "redis" } },
      });
      expect(
        server.requests.filter((request) => request.method === "POST").map((request) => request.path),
      ).toEqual(["/remote.git/git-upload-pack", "/remote.git/git-upload-pack"]);
    });
  },
  30_000,
);

test.skipIf(suppliedBinary === undefined)(
  "compiled CLI rejects an implicit include challenge without invoking host Git",
  async () => {
    if (suppliedBinary === undefined) throw new Error("Missing compiled CLI");
    const root = await mkdtemp(join(tmpdir(), "lando-include-no-helper-"));
    const marker = join(root, "host-git-invoked");
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        requests += 1;
        return new Response("Authorization required", { status: 401 });
      },
    });
    try {
      const bin = join(root, "bin");
      await mkdir(bin);
      await writeFile(
        join(bin, "git"),
        `#!/bin/sh
: > "${marker}"
exit 5
`,
        { mode: 0o700 },
      );
      await writeFile(
        join(root, ".lando.yml"),
        `name: guarded-git-include
runtime: 4
includes:
  - source: ${server.url.origin}/private.git
    path: fragment.yml
`,
      );
      const proc = Bun.spawn({
        cmd: [resolve(suppliedBinary), "app:config", "--format=json"],
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          PATH: bin,
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
        },
        timeout: 20_000,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(code, stdout + stderr).not.toBe(0);
      expect(stdout + stderr).toContain("LandofileIncludeError");
      expect(requests).toBe(1);
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(suppliedBinary === undefined)(
  "compiled CLI names host Git when an SSH recipe needs it and Git is absent",
  async () => {
    if (suppliedBinary === undefined) throw new Error("Missing compiled CLI");
    const root = await mkdtemp(join(tmpdir(), "lando-ssh-no-git-"));
    try {
      const emptyPath = join(root, "empty-path");
      await mkdir(emptyPath);
      const proc = Bun.spawn({
        cmd: [
          resolve(suppliedBinary),
          "init",
          join(root, "generated"),
          "--source=git",
          "--url=ssh://git@git.invalid/recipes.git",
          "--no-interactive",
          "--yes",
          "--format=json",
        ],
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          PATH: emptyPath,
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
        },
        timeout: 20_000,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(code, stdout + stderr).not.toBe(0);
      expect(stdout).toContain("RecipeSourceError");
      expect(stdout).toContain("Host Git is required for this source but was not found.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
