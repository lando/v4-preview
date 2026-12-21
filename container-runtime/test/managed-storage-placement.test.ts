import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managedStoragePlacement } from "../src/podman/managed-storage-placement.ts";

const withRoot = async (body: (root: string) => Promise<void>): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lando-storage-placement-"));
  try {
    await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const layout = (root: string) => {
  const dataRoot = join(root, "data");
  const runtimeDir = join(dataRoot, "runtime");
  return { dataRoot, runtimeDir, storageDir: join(runtimeDir, "storage") };
};

describe("managedStoragePlacement", () => {
  test("reports real runtime and storage directories with their real paths", () =>
    withRoot(async (root) => {
      const { dataRoot, runtimeDir, storageDir } = layout(root);
      mkdirSync(storageDir, { recursive: true });
      const placement = await managedStoragePlacement({ runtimeDir, userDataRoot: dataRoot });
      expect(placement).toEqual({
        runtime: { kind: "directory", path: runtimeDir, real: realpathSync(runtimeDir) },
        storage: { kind: "directory", path: storageDir, real: realpathSync(storageDir) },
      });
    }));

  test.each([
    ["runtime", "inside"],
    ["runtime", "outside"],
    ["storage", "inside"],
    ["storage", "outside"],
  ] as const)(
    "reports a non-dangling %s link toward a target %s the data root as relocated storage",
    (entry, where) =>
      withRoot(async (root) => {
        const { dataRoot, runtimeDir, storageDir } = layout(root);
        const target = where === "inside" ? join(dataRoot, "relocated") : join(root, "relocated");
        mkdirSync(target, { recursive: true });
        if (entry === "runtime") {
          mkdirSync(dataRoot, { recursive: true });
          symlinkSync(target, runtimeDir);
        } else {
          mkdirSync(runtimeDir, { recursive: true });
          symlinkSync(target, storageDir);
        }
        const placement = await managedStoragePlacement({ runtimeDir, userDataRoot: dataRoot });
        if (entry === "runtime") {
          expect(placement.runtime).toEqual({
            kind: "symlink",
            link: runtimeDir,
            target: realpathSync(target),
          });
          expect(placement.storage).toEqual({ kind: "absent" });
        } else {
          expect(placement.runtime).toEqual({
            kind: "directory",
            path: runtimeDir,
            real: realpathSync(runtimeDir),
          });
          expect(placement.storage).toEqual({
            kind: "symlink",
            link: storageDir,
            target: realpathSync(target),
          });
        }
      }),
  );

  test.each(["runtime", "storage"] as const)("reports a dangling %s link as dangling", (entry) =>
    withRoot(async (root) => {
      const { dataRoot, runtimeDir, storageDir } = layout(root);
      if (entry === "runtime") {
        mkdirSync(dataRoot, { recursive: true });
        symlinkSync(join(root, "missing-runtime"), runtimeDir);
      } else {
        mkdirSync(runtimeDir, { recursive: true });
        symlinkSync(join(root, "missing-storage"), storageDir);
      }
      const placement = await managedStoragePlacement({ runtimeDir, userDataRoot: dataRoot });
      if (entry === "runtime") {
        expect(placement.runtime).toEqual({ kind: "dangling", link: runtimeDir });
        expect(placement.storage).toEqual({ kind: "absent" });
      } else {
        expect(placement.runtime.kind).toBe("directory");
        expect(placement.storage).toEqual({ kind: "dangling", link: storageDir });
      }
    }),
  );

  test.each(["runtime", "storage"] as const)("reports a regular file at %s as unresolved", (entry) =>
    withRoot(async (root) => {
      const { dataRoot, runtimeDir, storageDir } = layout(root);
      if (entry === "runtime") {
        mkdirSync(dataRoot, { recursive: true });
        writeFileSync(runtimeDir, "not a directory");
      } else {
        mkdirSync(runtimeDir, { recursive: true });
        writeFileSync(storageDir, "not a directory");
      }
      const placement = await managedStoragePlacement({ runtimeDir, userDataRoot: dataRoot });
      if (entry === "runtime") {
        expect(placement.runtime).toEqual({ kind: "unresolved", path: runtimeDir });
        expect(placement.storage).toEqual({ kind: "absent" });
      } else {
        expect(placement.storage).toEqual({ kind: "unresolved", path: storageDir });
      }
    }),
  );

  test.skipIf(process.getuid?.() === 0)("reports an unreadable storage entry as unresolved", () =>
    withRoot(async (root) => {
      const { dataRoot, runtimeDir, storageDir } = layout(root);
      mkdirSync(storageDir, { recursive: true });
      chmodSync(runtimeDir, 0o000);
      try {
        const placement = await managedStoragePlacement({ runtimeDir, userDataRoot: dataRoot });
        expect(placement.storage.kind).toBe("unresolved");
        if (placement.storage.kind === "unresolved") expect(placement.storage.path).toBe(storageDir);
      } finally {
        chmodSync(runtimeDir, 0o700);
      }
    }),
  );

  test("resolves a data root reached through a link to real directories", () =>
    withRoot(async (root) => {
      const { dataRoot, runtimeDir, storageDir } = layout(root);
      mkdirSync(storageDir, { recursive: true });
      const linkedRoot = join(root, "data-link");
      symlinkSync(dataRoot, linkedRoot);
      const linkedRuntime = join(linkedRoot, "runtime");
      const placement = await managedStoragePlacement({
        runtimeDir: linkedRuntime,
        userDataRoot: linkedRoot,
      });
      expect(placement.runtime).toEqual({
        kind: "directory",
        path: linkedRuntime,
        real: realpathSync(runtimeDir),
      });
      expect(placement.storage).toEqual({
        kind: "directory",
        path: join(linkedRuntime, "storage"),
        real: realpathSync(storageDir),
      });
    }));

  test("reports an absent runtime and storage", () =>
    withRoot(async (root) => {
      const { dataRoot, runtimeDir } = layout(root);
      mkdirSync(dataRoot, { recursive: true });
      const placement = await managedStoragePlacement({ runtimeDir, userDataRoot: dataRoot });
      expect(placement).toEqual({ runtime: { kind: "absent" }, storage: { kind: "absent" } });
    }));
});
