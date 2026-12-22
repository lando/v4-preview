import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANAGED_RUNTIME_BUNDLE_MARKER } from "@lando/container-runtime/podman/managed-status";
import { Effect } from "effect";
import {
  managedCatatonitNoticesDir,
  managedCatatonitPath,
  runtimeRecipeIncludesNativeInitHelper,
} from "../src/catatonit-pins.ts";
import { ensureManagedCatatonit } from "../src/catatonit-provision.ts";
import { RUNTIME_BUNDLE_MANIFEST } from "../src/runtime-bundle.ts";
import { catatonitFixture, installCatatonitFixture, staticElf } from "./fixtures/catatonit.ts";
import { TEST_INSTALLED_RUNTIME_VERSION } from "./support/installed-runtime-fixture.ts";

const withRoot = async (run: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-catatonit-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const markInstalled = async (runtimeBinDir: string, version: string) => {
  await mkdir(runtimeBinDir, { recursive: true, mode: 0o700 });
  await writeFile(join(runtimeBinDir, MANAGED_RUNTIME_BUNDLE_MARKER), `${version}\n`);
};

describe("verified managed native init", () => {
  test("every runtime from the first helper-bearing payload on ships the helper", () => {
    expect(["0.1.7", "0.1.8", "0.1.9", "0.1.10"].map(runtimeRecipeIncludesNativeInitHelper)).toEqual([
      false,
      true,
      true,
      true,
    ]);
    expect(runtimeRecipeIncludesNativeInitHelper(RUNTIME_BUNDLE_MANIFEST.runtimeVersion)).toBe(true);
  });

  test("accepts a helper-bearing installation with verified helper and notices", () =>
    withRoot(async (root) => {
      const fixture = catatonitFixture();
      await markInstalled(root, TEST_INSTALLED_RUNTIME_VERSION);
      await installCatatonitFixture(root, fixture);
      await Effect.runPromise(
        ensureManagedCatatonit({ runtimeBinDir: root, arch: "x64", package: fixture.pkg }),
      );
      expect(new Uint8Array(await readFile(managedCatatonitPath(root)))).toEqual(new Uint8Array(fixture.elf));
    }));

  test("supports an owner-controlled runtime under a symlinked home directory", () =>
    withRoot(async (root) => {
      const fixture = catatonitFixture();
      await mkdir(join(root, "home"));
      await symlink(join(root, "home"), join(root, "home-link"));
      const runtimeBinDir = join(root, "home-link", "bin");
      await markInstalled(runtimeBinDir, TEST_INSTALLED_RUNTIME_VERSION);
      await installCatatonitFixture(runtimeBinDir, fixture);
      await Effect.runPromise(ensureManagedCatatonit({ runtimeBinDir, arch: "x64", package: fixture.pkg }));
    }));

  test("a 0.1.7 installation requires setup even with a verified helper on disk", () =>
    withRoot(async (root) => {
      const fixture = catatonitFixture();
      await markInstalled(root, "0.1.7");
      await installCatatonitFixture(root, fixture);
      const result = await Effect.runPromise(
        Effect.result(ensureManagedCatatonit({ runtimeBinDir: root, arch: "x64", package: fixture.pkg })),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.remediation).toContain("lando setup");
      }
    }));

  test("unknown and unmarked installations fail setup-required", () =>
    withRoot(async (root) => {
      const fixture = catatonitFixture();
      await markInstalled(root, "0.1.6");
      const unknown = await Effect.runPromise(
        Effect.result(ensureManagedCatatonit({ runtimeBinDir: root, arch: "x64", package: fixture.pkg })),
      );
      expect(unknown._tag).toBe("Failure");
      await rm(join(root, MANAGED_RUNTIME_BUNDLE_MARKER));
      const unmarked = await Effect.runPromise(
        Effect.result(ensureManagedCatatonit({ runtimeBinDir: root, arch: "x64", package: fixture.pkg })),
      );
      expect(unmarked._tag).toBe("Failure");
      if (unmarked._tag === "Failure") expect(unmarked.failure.remediation).toContain("lando setup");
      expect(await readdir(root)).toEqual([]);
    }));

  test("missing runtimeBinDir fails without creating the directory", () =>
    withRoot(async (root) => {
      const fixture = catatonitFixture();
      const missingDir = join(root, "runtime", "bin");
      const result = await Effect.runPromise(
        Effect.result(
          ensureManagedCatatonit({ runtimeBinDir: missingDir, arch: "x64", package: fixture.pkg }),
        ),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure.remediation).toContain("lando setup");
      expect(existsSync(join(root, "runtime"))).toBe(false);
    }));

  test("rejects a package pin for the wrong host architecture", () =>
    withRoot(async (root) => {
      const fixture = catatonitFixture(staticElf(183));
      await markInstalled(root, TEST_INSTALLED_RUNTIME_VERSION);
      const result = await Effect.runPromise(
        Effect.result(
          ensureManagedCatatonit({
            runtimeBinDir: root,
            arch: "x64",
            package: { ...fixture.pkg, elfMachine: 183 },
          }),
        ),
      );
      expect(result._tag).toBe("Failure");
    }));

  for (const damage of ["corrupt", "missing", "mode", "setuid", "symlink"] as const) {
    test(`helper-bearing ${damage} helper fails setup-required without repair`, () =>
      withRoot(async (root) => {
        const fixture = catatonitFixture();
        await markInstalled(root, TEST_INSTALLED_RUNTIME_VERSION);
        await installCatatonitFixture(root, fixture);
        const target = managedCatatonitPath(root);
        switch (damage) {
          case "corrupt":
            await writeFile(target, "bad");
            break;
          case "missing":
            await rm(target);
            break;
          case "mode":
            await chmod(target, 0o644);
            break;
          case "setuid":
            await chmod(target, 0o4755);
            break;
          case "symlink":
            await rm(target);
            await symlink(join(root, "foreign"), target);
            break;
        }
        const result = await Effect.runPromise(
          Effect.result(ensureManagedCatatonit({ runtimeBinDir: root, arch: "x64", package: fixture.pkg })),
        );
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure.remediation).toContain("lando setup");
        if (damage === "corrupt") expect(await readFile(target, "utf8")).toBe("bad");
        if (damage === "symlink") expect((await lstat(target)).isSymbolicLink()).toBe(true);
      }));
  }

  test("helper-bearing valid helper with missing or tampered notices fails setup-required", () =>
    withRoot(async (root) => {
      const fixture = catatonitFixture();
      await markInstalled(root, TEST_INSTALLED_RUNTIME_VERSION);
      await installCatatonitFixture(root, fixture);
      await rm(managedCatatonitNoticesDir(root), { recursive: true, force: true });
      const missing = await Effect.runPromise(
        Effect.result(ensureManagedCatatonit({ runtimeBinDir: root, arch: "x64", package: fixture.pkg })),
      );
      expect(missing._tag).toBe("Failure");
      await installCatatonitFixture(root, fixture);
      await writeFile(join(managedCatatonitNoticesDir(root), "COPYING"), "tampered\n");
      const tampered = await Effect.runPromise(
        Effect.result(ensureManagedCatatonit({ runtimeBinDir: root, arch: "x64", package: fixture.pkg })),
      );
      expect(tampered._tag).toBe("Failure");
      if (tampered._tag === "Failure") expect(tampered.failure.remediation).toContain("lando setup");
    }));

  test("refuses a symlinked installation directory", () =>
    withRoot(async (root) => {
      const fixture = catatonitFixture();
      const link = join(root, "bin");
      await symlink(root, link);
      await markInstalled(root, TEST_INSTALLED_RUNTIME_VERSION);
      const result = await Effect.runPromise(
        Effect.result(ensureManagedCatatonit({ runtimeBinDir: link, arch: "x64", package: fixture.pkg })),
      );
      expect(result._tag).toBe("Failure");
    }));
});
