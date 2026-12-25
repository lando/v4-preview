import { describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FileIoError, PluginAuthoringError } from "@lando/sdk/errors";
import { Effect, Exit, Fiber } from "effect";

import {
  preparePluginAuthoring,
  sdkVendorFileName,
  validatePluginAuthoring,
} from "../../src/plugins/authoring-kit";
import { SDK_MARKER_FILE } from "../../src/plugins/authoring-kit/catalog";
import { deterministicPackageTarball } from "../../src/plugins/authoring-kit/tarball";
import { createSourceKit, json, managedPackageJson, text } from "./fixtures/authoring-kit-fixture";

const failureOf = async <A>(
  effect: Effect.Effect<A, FileIoError | PluginAuthoringError>,
): Promise<PluginAuthoringError> => {
  const exit = await Effect.runPromiseExit(effect);
  if (exit._tag === "Success") throw new Error("Expected the authoring preparation to fail.");
  const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
  if (reason?._tag !== "Fail" || !(reason.error instanceof PluginAuthoringError))
    throw new Error("Expected a typed authoring failure.");
  return reason.error;
};

const waitFor = async (condition: () => Promise<boolean>): Promise<void> => {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (await condition()) return;
    await Bun.sleep(2);
  }
  throw new Error("The install never started.");
};

const temporary = async (prefix: string, body: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("plugin authoring refusals", () => {
  test("refuses an installed package that a later Lando would have replaced", async () => {
    // Given: a project prepared by one Lando, then used with a Lando that ships another version.
    await temporary("authoring-upgrade-", async (root) => {
      const older = createSourceKit();
      await writeFile(join(root, "package.json"), managedPackageJson(older));
      await Effect.runPromise(preparePluginAuthoring(root, { source: older.source }));
      const newer = createSourceKit({
        packages: [
          { name: "effect", version: "4.3.0" },
          { name: "@types/bun", version: "1.4.5" },
          { name: "typescript", version: "7.0.2" },
          { name: "@lando/sdk", version: "0.0.0" },
        ],
      });
      await writeFile(join(root, "package.json"), managedPackageJson(newer));

      // When
      const failure = await failureOf(preparePluginAuthoring(root, { source: newer.source }));

      // Then: the existing tree is refused, never deleted and replaced.
      expect(failure).toMatchObject({ packageName: "effect", expected: "4.3.0", actual: "4.2.1" });
      expect(await Bun.file(join(root, "node_modules/effect/package.json")).json()).toMatchObject({
        version: "4.2.1",
      });
      expect(await Bun.file(join(root, "node_modules/effect/index.js")).exists()).toBe(true);
    });
  });

  test("refuses a scoped parent directory that is a symbolic link", async () => {
    // Given: `node_modules/@lando` points outside the project.
    await temporary("authoring-scope-", async (root) => {
      const external = await mkdtemp(join(tmpdir(), "authoring-external-"));
      const kit = createSourceKit();
      try {
        await writeFile(join(root, "package.json"), managedPackageJson(kit));
        await mkdir(join(root, "node_modules"), { recursive: true });
        await mkdir(join(external, "sdk"));
        const marker = join(external, "sdk", SDK_MARKER_FILE);
        await writeFile(marker, "not JSON");
        await symlink(external, join(root, "node_modules/@lando"), "junction");

        // When
        const failure = await failureOf(preparePluginAuthoring(root, { source: kit.source }));

        // Then: nothing is read from or written through the link.
        expect(failure).toMatchObject({ packageName: "@lando" });
        expect(failure.message).toContain("symbolic link");
        expect(await Bun.file(marker).text()).toBe("not JSON");
      } finally {
        await rm(external, { recursive: true, force: true });
      }
    });
  });

  test("refuses a non-directory node_modules before inspecting its children", async () => {
    await temporary("authoring-not-directory-", async (root) => {
      const kit = createSourceKit();
      await writeFile(join(root, "package.json"), managedPackageJson(kit));
      await writeFile(join(root, "node_modules"), "keep me");

      const failure = await failureOf(preparePluginAuthoring(root, { source: kit.source }));

      expect(failure).toMatchObject({ packageName: "node_modules" });
      expect(await Bun.file(join(root, "node_modules")).text()).toBe("keep me");
    });
  });

  test("refuses a linked vendor directory instead of writing the archive through it", async () => {
    // Given: `vendor` is a link to a directory outside the project.
    await temporary("authoring-vendor-link-", async (root) => {
      const external = await mkdtemp(join(tmpdir(), "authoring-external-"));
      const kit = createSourceKit();
      try {
        await writeFile(join(root, "package.json"), managedPackageJson(kit));
        await symlink(external, join(root, "vendor"), "junction");

        // When
        const failure = await failureOf(preparePluginAuthoring(root, { source: kit.source }));

        // Then
        expect(failure.message).toContain("vendor");
        expect(await readdir(external)).toEqual([]);
      } finally {
        await rm(external, { recursive: true, force: true });
      }
    });
  });

  test("refuses a linked bin directory instead of writing the compiler shim through it", async () => {
    // Given: `node_modules/.bin` is a link to a directory outside the project.
    await temporary("authoring-bin-link-", async (root) => {
      const external = await mkdtemp(join(tmpdir(), "authoring-external-"));
      const kit = createSourceKit({ executables: ["nm/typescript/lib/tsc"] });
      try {
        await writeFile(join(root, "package.json"), managedPackageJson(kit));
        await mkdir(join(root, "node_modules"), { recursive: true });
        await symlink(external, join(root, "node_modules/.bin"), "junction");

        // When
        const failure = await failureOf(preparePluginAuthoring(root, { source: kit.source }));

        // Then
        expect(failure.message).toContain(".bin");
        expect(await readdir(external)).toEqual([]);
      } finally {
        await rm(external, { recursive: true, force: true });
      }
    });
  });

  test("refuses an edited vendored archive even when its marker still names the kit", async () => {
    // Given: a prepared project whose SDK declaration was edited inside the archive.
    await temporary("authoring-archive-edit-", async (root) => {
      const kit = createSourceKit();
      await writeFile(join(root, "package.json"), managedPackageJson(kit));
      await Effect.runPromise(preparePluginAuthoring(root, { source: kit.source }));
      const archive = deterministicPackageTarball(
        new Map([
          ["package.json", json({ name: "@lando/sdk", version: "0.0.0" })],
          ["src/index.ts", text("export const ok = true;\n")],
          ["dist/index.d.ts", text("export declare const ok: false;\n")],
          [SDK_MARKER_FILE, json({ schemaVersion: 1, digest: kit.sdkDigest })],
        ]),
      );
      await writeFile(join(root, "vendor", sdkVendorFileName(kit.sdkDigest)), archive);

      // When: the warm path is asked to reuse the project.
      const failure = await failureOf(preparePluginAuthoring(root, { source: kit.source }));

      // Then: the marker alone is not identity.
      expect(failure).toMatchObject({ packageName: "@lando/sdk", expected: kit.sdkDigest });
      expect(failure.message).toContain("identity");
    });
  });

  test("refuses declared pins that name other versions", async () => {
    // Given: a managed project whose Effect pin was changed by hand.
    await temporary("authoring-pins-", async (root) => {
      const kit = createSourceKit();
      await writeFile(
        join(root, "package.json"),
        managedPackageJson(kit, { devDependencies: { effect: "^3.0.0" } }),
      );

      // When
      const failure = await failureOf(preparePluginAuthoring(root, { source: kit.source }));

      // Then
      expect(failure).toMatchObject({ packageName: "effect", expected: "4.2.1", actual: "^3.0.0" });
      expect(failure.remediation).toContain("package.json");
    });
  });

  test("refuses a manifest that lost a declared pin", async () => {
    // Given: the TypeScript pin was deleted.
    await temporary("authoring-pin-missing-", async (root) => {
      const kit = createSourceKit();
      await writeFile(
        join(root, "package.json"),
        managedPackageJson(kit, { devDependencies: { effect: undefined } }),
      );

      // When
      const failure = await failureOf(preparePluginAuthoring(root, { source: kit.source }));

      // Then
      expect(failure).toMatchObject({ packageName: "effect" });
      expect(failure.message).toContain("does not declare");
    });
  });

  test("reports a malformed package.json instead of treating the project as unmanaged", async () => {
    // Given: a package.json that is not JSON.
    await temporary("authoring-malformed-", async (root) => {
      await writeFile(join(root, "package.json"), "{ nope");

      // When
      const failure = await failureOf(preparePluginAuthoring(root));

      // Then: the failure names the file rather than silently falling back.
      expect(failure.message).toContain("package.json");
      expect(failure.remediation).toContain("package.json");
    });
  });

  test("carries the expected SDK identity when the archive cannot be read", async () => {
    // Given: a project whose vendored archive is not an archive at all.
    await temporary("authoring-archive-garbage-", async (root) => {
      const kit = createSourceKit();
      await writeFile(join(root, "package.json"), managedPackageJson(kit));
      await mkdir(join(root, "vendor"), { recursive: true });
      await writeFile(join(root, "vendor", sdkVendorFileName(kit.sdkDigest)), "not an archive");

      // When
      const failure = await failureOf(preparePluginAuthoring(root, { source: kit.source }));

      // Then: the error names the identity it expected and never echoes the raw input.
      expect(failure).toMatchObject({ packageName: "@lando/sdk", expected: kit.sdkDigest });
      expect(failure.message).toContain("not a readable archive");
      expect(failure.message).not.toContain("not an archive");
    });
  });

  test("finishes its writes under the lock when the installer is interrupted", async () => {
    // Given: a managed project and an install long enough to interrupt mid-flight.
    await temporary("authoring-interrupt-", async (root) => {
      const kit = createSourceKit({ bulkFiles: 2_500 });
      await writeFile(join(root, "package.json"), managedPackageJson(kit));
      const nodeModules = join(root, "node_modules");

      // When: the installer is interrupted, and another command starts on the same project.
      const { exit, state } = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(preparePluginAuthoring(root, { source: kit.source }));
          yield* Effect.promise(() =>
            waitFor(async () =>
              (await readdir(nodeModules).catch(() => [])).some((entry) =>
                entry.startsWith(".lando-plugin-authoring.stage-"),
              ),
            ),
          );
          yield* Fiber.interrupt(fiber);
          const interrupted = yield* Fiber.await(fiber);
          const concurrent = yield* preparePluginAuthoring(root, { source: kit.source });
          return { exit: interrupted, state: concurrent };
        }),
      );

      // Then: the interrupted run reported interruption only, never a failed write, and left
      // no staging behind, so the command that waited on the lock found a warm project.
      const reasons = Exit.isFailure(exit) ? exit.cause.reasons : [];
      expect(reasons.every((reason) => reason._tag === "Interrupt")).toBe(true);
      expect(state).toMatchObject({ kind: "managed", changed: false });
      expect(await Bun.file(join(root, "node_modules/effect/bulk/2499.js")).exists()).toBe(true);
      expect(await Bun.file(join(root, "node_modules/@lando/sdk/package.json")).exists()).toBe(true);
      expect(
        (await readdir(nodeModules)).filter((entry) => entry.startsWith(".lando-plugin-authoring.stage-")),
      ).toEqual([]);
    });
  }, 60_000);

  test("refuses a manifest that lost the aliased override edge", async () => {
    // Given: the TypeScript 6 alias is no longer scoped to its dependency edge.
    await temporary("authoring-override-missing-", async (root) => {
      const kit = createSourceKit();
      await writeFile(
        join(root, "package.json"),
        managedPackageJson(kit, {
          overrides: { "@typescript/typescript6": { "@typescript/old": undefined } },
        }),
      );

      // When
      const failure = await failureOf(preparePluginAuthoring(root, { source: kit.source }));

      // Then
      expect(failure).toMatchObject({ packageName: "@typescript/old", expected: "npm:typescript@6.0.3" });
      expect(failure.message).toContain("overrides");
    });
  });

  test("refuses an override edge that names another version", async () => {
    // Given: the alias override was edited by hand.
    await temporary("authoring-override-pinned-", async (root) => {
      const kit = createSourceKit();
      await writeFile(
        join(root, "package.json"),
        managedPackageJson(kit, {
          overrides: { "@typescript/typescript6": { "@typescript/old": "npm:typescript@6.0.2" } },
        }),
      );

      // When
      const failure = await failureOf(preparePluginAuthoring(root, { source: kit.source }));

      // Then
      expect(failure).toMatchObject({
        packageName: "@typescript/old",
        expected: "npm:typescript@6.0.3",
        actual: "npm:typescript@6.0.2",
      });
    });
  });

  test("validates declared pins for a fresh distribution without writing anything", async () => {
    // Given: a managed project with no dependency tree and a hand-edited pin.
    await temporary("authoring-validate-pins-", async (root) => {
      const kit = createSourceKit();
      await writeFile(
        join(root, "package.json"),
        managedPackageJson(kit, { devDependencies: { typescript: "6.0.2" } }),
      );

      // When
      const failure = await failureOf(validatePluginAuthoring(root, { source: kit.source }));

      // Then
      expect(failure).toMatchObject({ packageName: "typescript", expected: "7.0.2", actual: "6.0.2" });
      expect(await lstat(join(root, "node_modules")).catch(() => undefined)).toBeUndefined();
    });
  });
});
