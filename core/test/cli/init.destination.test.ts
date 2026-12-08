import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LANDOFILE_EDITOR_SCHEMA_URL } from "@lando/sdk/schema";

import { initAppWithOwnerOnlyFileAccess as initApp } from "../_support/private-file-access.ts";
import { withEnvVar } from "../_support/temp-cwd.ts";

const withTempDir = async <T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
  process.env.LANDO_USER_DATA_ROOT = join(dir, "lando-data");
  try {
    return await run(dir);
  } finally {
    if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
    else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
    await rm(dir, { recursive: true, force: true });
  }
};

const fileExists = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

describe("initApp destination + runPostInit", () => {
  test("rejects invalid installation config before creating the destination", async () => {
    await withTempDir("lando-init-invalid-config-", async (cwd) => {
      const path = join(cwd, "config.yml");
      const destination = join(cwd, "not-created");
      await Bun.write(path, "notes: |\n  not a root\n");
      await withEnvVar("LANDO_USER_CONF_ROOT", cwd, () =>
        withEnvVar("LANDO_USER_DATA_ROOT", "", async () => {
          await expect(
            initApp({
              cwd,
              destination,
              full: false,
              recipe: "empty",
              nonInteractive: true,
              runPostInit: false,
            }),
          ).rejects.toMatchObject({
            _tag: "ConfigError",
            path,
            remediation: expect.stringContaining("Edit"),
          });
          expect(await fileExists(join(destination, ".lando.yml"))).toBe(false);
        }),
      );
    });
  });

  test("creates a destination directory that does not exist yet", async () => {
    // The scaffold transaction locks a canonical app root, so `--name` /
    // `--destination` targets must be created before it prepares anything.
    await withTempDir("lando-init-missing-dest-", async (cwd) => {
      const result = await initApp({
        cwd,
        full: false,
        recipe: "lamp",
        name: "not-yet-created",
        nonInteractive: true,
        runPostInit: false,
      });

      expect(result.directory).toBe(join(cwd, "not-yet-created"));
      expect(await fileExists(join(cwd, "not-yet-created", ".lando.yml"))).toBe(true);
    });
  });

  test("renders into an explicit destination instead of <cwd>/<appName>", async () => {
    await withTempDir("lando-init-cwd-", async (cwd) => {
      await withTempDir("lando-init-dest-", async (destination) => {
        const result = await initApp({
          cwd,
          destination,
          full: false,
          recipe: "empty",
          name: "scratch-empty-abc123",
          nonInteractive: true,
          runPostInit: false,
        });

        expect(result.directory).toBe(destination);
        expect(await fileExists(join(destination, ".lando.yml"))).toBe(true);
        expect(await fileExists(join(cwd, "scratch-empty-abc123", ".lando.yml"))).toBe(false);
        const rendered = await readFile(join(destination, ".lando.yml"), "utf8");
        expect(rendered.startsWith(`# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}\n`)).toBe(
          true,
        );
        expect(rendered).toContain("name: scratch-empty-abc123");
      });
    });
  });

  test("runPostInit:false skips the recipe post-init actions", async () => {
    await withTempDir("lando-init-cwd-", async (cwd) => {
      await withTempDir("lando-init-dest-", async (destination) => {
        const result = await initApp({
          cwd,
          destination,
          full: false,
          recipe: "empty",
          name: "scratch-empty-def456",
          nonInteractive: true,
          runPostInit: false,
        });
        expect(result.postInit.executed).toEqual([]);
      });
    });
  });

  test("defaults the app name from the destination basename, not cwd", async () => {
    await withTempDir("lando-init-parent-dir-", async (cwd) => {
      const destination = join(cwd, "my-site");
      const result = await initApp({
        cwd,
        destination,
        full: false,
        recipe: "empty",
        yes: true,
        nonInteractive: true,
        runPostInit: false,
      });

      expect(result.appName).toBe("my-site");
      expect(result.directory).toBe(destination);
      const rendered = await readFile(join(destination, ".lando.yml"), "utf8");
      expect(rendered).toContain("name: my-site");
    });
  });
});
