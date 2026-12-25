import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FileIoError, PluginAuthoringError } from "@lando/sdk/errors";
import { Effect } from "effect";

import { preparePluginAuthoring } from "../../src/plugins/authoring-kit";
import { createSourceKit, managedPackageJson } from "./fixtures/authoring-kit-fixture";

const WINDOWS = process.platform === "win32";

const temporary = async (body: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "authoring-shim-"));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const failureOf = async (
  effect: Effect.Effect<unknown, FileIoError | PluginAuthoringError>,
): Promise<PluginAuthoringError> => {
  const exit = await Effect.runPromiseExit(effect);
  if (exit._tag === "Success") throw new Error("Expected the authoring preparation to fail.");
  const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
  if (reason?._tag !== "Fail" || !(reason.error instanceof PluginAuthoringError))
    throw new Error("Expected a typed authoring failure.");
  return reason.error;
};

const kitWithCompiler = () =>
  createSourceKit({
    packages: [
      { name: "effect", version: "4.2.1" },
      { name: "@types/bun", version: "1.4.5" },
      { name: "typescript", version: "7.0.2" },
      { name: "@lando/sdk", version: "0.0.0" },
    ],
    executables: ["nm/typescript/lib/tsc"],
  });

/** The name a package script resolves: `tsc` on POSIX, `tsc.cmd` on Windows. */
const shimPath = (root: string): string =>
  join(root, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");

describe("compiler shim disposition", () => {
  test.skipIf(WINDOWS)(
    "refuses a foreign non-executable shim without reading the payload or writing anything",
    async () => {
      await temporary(async (root) => {
        // Given: a POSIX `.bin/tsc` Lando did not write, without an executable bit.
        const kit = kitWithCompiler();
        let payloadReads = 0;
        await writeFile(join(root, "package.json"), managedPackageJson(kit));
        await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
        await writeFile(shimPath(root), "#!/bin/sh\nold runner\n");

        // When
        const failure = await failureOf(
          preparePluginAuthoring(root, {
            source: {
              ...kit.source,
              plan: {
                ...kit.source.plan,
                payload: async () => {
                  payloadReads += 1;
                  return kit.source.plan.payload();
                },
              },
            },
          }),
        );

        // Then: the refusal is tagged, the foreign file is untouched, and nothing was installed.
        expect(failure).toMatchObject({ _tag: "PluginAuthoringError", packageName: "tsc" });
        expect(failure.message).toContain(".bin");
        expect(failure.remediation).toContain("Remove");
        expect(await readFile(shimPath(root), "utf8")).toBe("#!/bin/sh\nold runner\n");
        expect(await readdir(join(root, "node_modules"))).toEqual([".bin"]);
        expect(payloadReads).toBe(0);
      });
    },
  );

  test("keeps a usable foreign shim exactly as it is", async () => {
    await temporary(async (root) => {
      // Given: `.bin/tsc` is a script the platform would already run, written by someone else.
      const kit = kitWithCompiler();
      await writeFile(join(root, "package.json"), managedPackageJson(kit));
      await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
      const script = WINDOWS ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n";
      await writeFile(shimPath(root), script);
      if (!WINDOWS) await chmod(shimPath(root), 0o755);

      // When
      const state = await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));

      // Then: it is accepted untouched and the project is installed around it.
      expect(state).toMatchObject({ kind: "managed" });
      expect(await readFile(shimPath(root), "utf8")).toBe(script);
      expect(await Bun.file(join(root, "node_modules/effect/package.json")).exists()).toBe(true);
    });
  });

  test("refuses a shim path occupied by a directory", async () => {
    await temporary(async (root) => {
      // Given: the shim's path is a directory.
      const kit = kitWithCompiler();
      await writeFile(join(root, "package.json"), managedPackageJson(kit));
      await mkdir(shimPath(root), { recursive: true });
      await writeFile(join(shimPath(root), "keep"), "keep");

      // When
      const failure = await failureOf(preparePluginAuthoring(root, { source: kit.source }));

      // Then: the occupant survives.
      expect(failure).toMatchObject({
        _tag: "PluginAuthoringError",
        packageName: WINDOWS ? "tsc.cmd" : "tsc",
      });
      expect(await readFile(join(shimPath(root), "keep"), "utf8")).toBe("keep");
    });
  });

  test.skipIf(WINDOWS)(
    "leaves a package manager's shim link alone, even before its target exists",
    async () => {
      await temporary(async (root) => {
        // Given: `.bin/tsc` links to a compiler that the preparation is about to install.
        const kit = kitWithCompiler();
        await writeFile(join(root, "package.json"), managedPackageJson(kit));
        await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
        await symlink(join("..", "typescript", "lib", "tsc"), shimPath(root));

        // When
        const state = await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));

        // Then: the link survives and preparation still succeeds.
        expect(state).toMatchObject({ kind: "managed" });
        expect((await lstat(shimPath(root))).isSymbolicLink()).toBe(true);
        expect(await readFile(shimPath(root), "utf8")).toBe("native");
      });
    },
  );

  test("refuses an unusable shim that appears while the lock is held", async () => {
    await temporary(async (root) => {
      // Given: the probe sees no shim, and an occupant appears before the install runs.
      const kit = kitWithCompiler();
      await writeFile(join(root, "package.json"), managedPackageJson(kit));
      const failure = await failureOf(
        preparePluginAuthoring(root, {
          source: {
            ...kit.source,
            plan: {
              ...kit.source.plan,
              payload: async () => {
                await mkdir(shimPath(root), { recursive: true });
                return kit.source.plan.payload();
              },
            },
          },
        }),
      );

      // Then: the install refuses instead of reporting success.
      expect(failure).toMatchObject({
        _tag: "PluginAuthoringError",
        packageName: WINDOWS ? "tsc.cmd" : "tsc",
      });
      expect((await lstat(shimPath(root))).isDirectory()).toBe(true);
    });
  });
});
