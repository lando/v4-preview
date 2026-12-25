import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeManagedFileBatches } from "@lando/managed-file/batch";
import { LANDOFILE_EDITOR_SCHEMA_URL } from "@lando/sdk/schema";
import { Effect } from "effect";

import {
  initAppWithOwnerOnlyFileAccess as initApp,
  ownerOnlyFileAccess,
} from "../_support/private-file-access.ts";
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

describe("initApp destination", () => {
  test("rejects invalid installation config before creating the destination", async () => {
    await withTempDir("lando-init-invalid-config-", async (cwd) => {
      const path = join(cwd, "config.yml");
      const destination = join(cwd, "not-created");
      await Bun.write(path, "notes:\n\tinvalid: not a root\n");
      await withEnvVar("LANDO_USER_CONF_ROOT", cwd, () =>
        withEnvVar("LANDO_USER_DATA_ROOT", "", async () => {
          await expect(
            initApp({
              cwd,
              destination,
              recipe: "empty",
              nonInteractive: true,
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
        recipe: "lamp",
        name: "not-yet-created",
        nonInteractive: true,
      });

      expect(result.directory).toBe(join(cwd, "not-yet-created"));
      expect(await fileExists(join(cwd, "not-yet-created", ".lando.yml"))).toBe(true);
    });
  });

  test("starts over in an emptied folder without bringing back an interrupted run's files", async () => {
    await withTempDir("lando-init-emptied-", async (cwd) => {
      const destination = join(cwd, "site");
      const userDataRoot = join(cwd, "state");
      await mkdir(destination);
      const interrupted = makeManagedFileBatches({
        journalRoot: () => userDataRoot,
        privateFileAccess: ownerOnlyFileAccess,
        checkpoint: (point) => (point === "after-mutation" ? Effect.fail("interrupted") : Effect.void),
      });
      const stopped = await Effect.runPromiseExit(
        interrupted.run({
          appRoot: destination,
          operations: ["old-a.txt", "old-b.txt"].map((path) => ({ kind: "create", path, content: path })),
        }),
      );
      expect(stopped._tag).toBe("Failure");
      expect(await readdir(destination)).toEqual(["old-a.txt"]);
      await rm(join(destination, "old-a.txt"));

      await initApp({ cwd, destination, userDataRoot, recipe: "empty", name: "site", nonInteractive: true });

      expect(await readdir(destination)).toEqual([".lando.yml"]);
      expect(await Effect.runPromise(interrupted.pending(destination))).toBeNull();
    });
  });

  test("removes a killed create's leftovers from a folder that holds nothing else", async () => {
    await withTempDir("lando-init-leftovers-", async (cwd) => {
      const destination = join(cwd, "site");
      await mkdir(join(destination, `.lando-create-${randomUUID()}`, "docs"), { recursive: true });
      await initApp({
        cwd,
        destination,
        userDataRoot: join(cwd, "state"),
        recipe: "empty",
        name: "site",
        nonInteractive: true,
      });
      expect(await readdir(destination)).toEqual([".lando.yml"]);
    });
  });

  test("renders into an explicit destination instead of <cwd>/<appName>", async () => {
    await withTempDir("lando-init-cwd-", async (cwd) => {
      await withTempDir("lando-init-dest-", async (destination) => {
        const result = await initApp({
          cwd,
          destination,
          recipe: "empty",
          name: "my-empty-app",
          nonInteractive: true,
        });

        expect(result.directory).toBe(destination);
        expect(await fileExists(join(destination, ".lando.yml"))).toBe(true);
        expect(await fileExists(join(cwd, "my-empty-app", ".lando.yml"))).toBe(false);
        const rendered = await readFile(join(destination, ".lando.yml"), "utf8");
        expect(rendered.startsWith(`# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}\n`)).toBe(
          true,
        );
        expect(rendered).toContain("name: my-empty-app");
      });
    });
  });

  test("accepts a scratch id only in that scratch app's managed root", async () => {
    await withTempDir("lando-init-scratch-root-", async (cwd) => {
      const id = "scratch-empty-abc123";
      const scratchDir = join(cwd, "lando-data", "scratch");
      const init = (destination: string, name: string) =>
        initApp({ cwd, destination, recipe: "empty", name, nonInteractive: true });

      for (const [destination, name] of [
        [join(cwd, id, "root"), id],
        [join(scratchDir, "scratch-other-abc123", "root"), id],
        [join(cwd, "site"), "global"],
      ] as const) {
        await expect(init(destination, name)).rejects.toMatchObject({ _tag: "AppIdReservedError" });
        expect(await fileExists(join(destination, ".lando.yml"))).toBe(false);
      }

      expect((await init(join(scratchDir, id, "root"), id)).appName).toBe(id);
    });
  });

  test("defaults the app name from the destination basename, not cwd", async () => {
    await withTempDir("lando-init-parent-dir-", async (cwd) => {
      const destination = join(cwd, "my-site");
      const result = await initApp({
        cwd,
        destination,
        recipe: "empty",
        yes: true,
        nonInteractive: true,
      });

      expect(result.appName).toBe("my-site");
      expect(result.directory).toBe(destination);
      const rendered = await readFile(join(destination, ".lando.yml"), "utf8");
      expect(rendered).toContain("name: my-site");
    });
  });
});
