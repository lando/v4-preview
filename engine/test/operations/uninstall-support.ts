import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import type { UninstallOptions } from "../../src/operations/uninstall.ts";
import {
  type RemoveRuntimeDirDeps,
  defaultRemoveRuntimeDir,
} from "../../src/operations/uninstall-runtime-dir.ts";

export const privateRuntimeTestDeps = (runtimeDir: string): RemoveRuntimeDirDeps => {
  const privateDir = join(dirname(runtimeDir), "test-session-runtime");
  return {
    resolvePrivateRuntimeDir: async () => privateDir,
    preparePrivateRuntimeDir: async () => {
      mkdirSync(privateDir, { recursive: true, mode: 0o700 });
      return privateDir;
    },
    terminatePause: async () => undefined,
  };
};

export const makeUninstallRoots = (prefix = "lando-uninstall-") => {
  const root = makeProcessTestDir(prefix);
  return {
    root,
    userDataRoot: join(root, "data"),
    userCacheRoot: join(root, "cache"),
    userConfRoot: join(root, "config"),
    shellProfilePath: join(root, ".profile"),
  };
};

/** An installed `lando` with the install record that proves uninstall owns it. */
export const installLando = (roots: ReturnType<typeof makeUninstallRoots>, directory?: string) => {
  const paths = makeLandoPaths(roots);
  const binary = join(directory ?? paths.binDir, process.platform === "win32" ? "lando.exe" : "lando");
  const record = paths.installRecordFile;
  for (const path of [binary, record]) mkdirSync(dirname(path), { recursive: true });
  const bytes = Buffer.from("Lando executable");
  writeFileSync(binary, bytes, { mode: 0o755 });
  writeFileSync(
    record,
    JSON.stringify({
      version: 1,
      data: {
        executable: {
          path: binary,
          builds: [
            {
              sha256: createHash("sha256").update(bytes).digest("hex"),
              size: bytes.length,
              version: "4.2.0",
            },
          ],
        },
        shellProfiles: [],
      },
    }),
  );
  return { binary, record };
};

/** macOS default roots under a sandbox home, where the config and data roots are one directory. */
export const makeDarwinDefaultUninstallRoots = (prefix = "lando-uninstall-darwin-") => {
  const roots = makeUninstallRoots(prefix);
  const { userConfRoot, userDataRoot, userCacheRoot } = makeLandoPaths({
    platform: "darwin",
    home: roots.root,
    env: {},
    sources: { user: false, env: false },
  }).roots;
  return { ...roots, userConfRoot, userDataRoot, userCacheRoot };
};

export const sandboxUninstallOptions = (
  roots: ReturnType<typeof makeUninstallRoots>,
  extra: UninstallOptions = {},
): UninstallOptions => ({
  userDataRoot: roots.userDataRoot,
  userCacheRoot: roots.userCacheRoot,
  userConfRoot: roots.userConfRoot,
  shellProfilePath: roots.shellProfilePath,
  reportFallbackDir: roots.root,
  listDiscoveredApps: async () => [],
  remove: (path) =>
    path === join(roots.userDataRoot, "runtime")
      ? defaultRemoveRuntimeDir(path, privateRuntimeTestDeps(path))
      : rm(path, { recursive: true, force: true }),
  ...extra,
});

export const writeManagedVolumeTree = (runtimeDir: string): string => {
  const file = join(runtimeDir, "storage", "volumes", "app-mariadb-data", "_data", "ibdata1");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "mariadb-data");
  return file;
};

export const writeFakeManagedPodman = (binDir: string, scriptBody: string): string => {
  mkdirSync(binDir, { recursive: true });
  const podman = join(binDir, "podman");
  writeFileSync(podman, scriptBody, { mode: 0o755 });
  return podman;
};
