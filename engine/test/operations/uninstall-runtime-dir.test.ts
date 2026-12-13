import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { defaultRemoveRuntimeDir } from "../../src/operations/uninstall-runtime-dir.ts";
import { UninstallRuntimeDirError } from "../../src/operations/uninstall-runtime-error.ts";

const runtimeBaseUnavailableError = () =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation: "setup",
    message: "private runtime base unavailable",
    remediation: "Restore an owner-only runtime base.",
  });

const fixture = (options: { readonly populateStorage?: boolean } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "lando-purge-private-"));
  const runtimeDir = join(root, "runtime");
  const privateDir = join(root, "session", "lando-0123456789abcdef");
  mkdirSync(join(runtimeDir, "bin"), { recursive: true });
  writeFileSync(join(runtimeDir, "bin", "podman"), "fixture");
  if (options.populateStorage ?? true) {
    mkdirSync(join(runtimeDir, "storage"));
    writeFileSync(join(runtimeDir, "storage", "storage.lock"), "");
  }
  return {
    root,
    runtimeDir,
    privateDir,
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
};

test("purge prepares private XDG for each unshare and removes only that session directory after the runtime", async () => {
  using f = fixture();
  const foreignDir = join(f.root, "session", "lando-ffffffffffffffff");
  mkdirSync(foreignDir, { recursive: true });
  let prepared = 0;
  const targets: string[] = [];
  const paused: string[] = [];
  await defaultRemoveRuntimeDir(f.runtimeDir, {
    hostEnv: { HOME: "/home/fixture", CONTAINER_HOST: "unix:///hostile.sock", LANG: "C" },
    resolvePrivateRuntimeDir: async () => f.privateDir,
    preparePrivateRuntimeDir: async () => {
      prepared += 1;
      mkdirSync(f.privateDir, { recursive: true, mode: 0o700 });
      return f.privateDir;
    },
    terminate: async () => undefined,
    unshareRm: async (_command, args, env) => {
      expect(existsSync(f.privateDir)).toBe(true);
      expect(env?.XDG_RUNTIME_DIR).toBe(f.privateDir);
      expect(env?.HOME).toBe("/home/fixture");
      expect(env?.CONTAINER_HOST).toBeUndefined();
      const target = args.at(-1);
      if (target === undefined) throw new Error("missing unshare target");
      targets.push(target);
    },
    terminatePause: async (path) => {
      expect(existsSync(f.runtimeDir)).toBe(false);
      expect(existsSync(path)).toBe(true);
      paused.push(path);
    },
  });
  expect(prepared).toBe(2);
  expect(targets).toEqual([join(f.runtimeDir, "storage"), f.runtimeDir]);
  expect(paused).toEqual([f.privateDir]);
  expect(existsSync(f.privateDir)).toBe(false);
  expect(existsSync(foreignDir)).toBe(true);
});

test("purge refuses a managed unshare when the private runtime directory cannot be prepared", async () => {
  using f = fixture();
  const failure = runtimeBaseUnavailableError();
  let spawned = false;
  const error = await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      throw failure;
    },
    terminate: async () => undefined,
    unshareRm: async () => {
      spawned = true;
    },
    terminatePause: async () => {
      throw new Error("must preserve pause when purge has not happened");
    },
  }).catch((cause: unknown) => cause);
  expect(error).toBe(failure);
  expect(spawned).toBe(false);
  expect(existsSync(f.runtimeDir)).toBe(true);
});

test.each(["absent", "empty", "absent-with-service-log"] as const)(
  "purge removes runtime with podman when storage is %s without preparing private dir or spawning unshare",
  async (dirState) => {
    using f = fixture({ populateStorage: false });
    if (dirState === "empty") {
      mkdirSync(join(f.runtimeDir, "storage"));
    } else if (dirState === "absent-with-service-log") {
      mkdirSync(join(f.runtimeDir, "run"), { recursive: true });
      writeFileSync(join(f.runtimeDir, "run", "service.log"), "setup failed\n");
    }
    let prepared = 0;
    let spawned = false;
    await defaultRemoveRuntimeDir(f.runtimeDir, {
      resolvePrivateRuntimeDir: async () => undefined,
      preparePrivateRuntimeDir: async () => {
        prepared += 1;
        return f.privateDir;
      },
      terminate: async () => undefined,
      unshareRm: async () => {
        spawned = true;
      },
      terminatePause: async () => {
        throw new Error("no private runtime dir should be terminated when none was prepared");
      },
    });
    expect(prepared).toBe(0);
    expect(spawned).toBe(false);
    expect(existsSync(f.runtimeDir)).toBe(false);
  },
);

test("purge still fails closed when storage is absent and removeTree leaves runtime behind", async () => {
  using f = fixture({ populateStorage: false });
  const error = await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      throw new Error("must not prepare private runtime dir when storage is absent");
    },
    terminate: async () => undefined,
    removeTree: async () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
    terminatePause: async () => {},
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(UninstallRuntimeDirError);
  expect(existsSync(f.runtimeDir)).toBe(true);
});

const lstatExists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

test("purge still refuses when storage is an uninspectable non-symlink file and private runtime dir cannot be prepared", async () => {
  using f = fixture({ populateStorage: false });
  writeFileSync(join(f.runtimeDir, "storage"), "not a directory");
  const failure = runtimeBaseUnavailableError();
  let spawned = false;
  const error = await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      throw failure;
    },
    terminate: async () => undefined,
    unshareRm: async () => {
      spawned = true;
    },
    terminatePause: async () => {
      throw new Error("must preserve pause when purge has not happened");
    },
  }).catch((cause: unknown) => cause);
  expect(error).toBe(failure);
  expect(spawned).toBe(false);
  expect(existsSync(f.runtimeDir)).toBe(true);
});

const symlinkRuntimeFixture = (options: { readonly dangling?: boolean } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "lando-purge-symlink-runtime-"));
  const externalRuntime = join(root, options.dangling ? "missing-external-runtime" : "external-runtime");
  const runtimeDir = join(root, "data", "runtime");
  const privateDir = join(root, "session", "lando-0123456789abcdef");
  if (!options.dangling) {
    mkdirSync(join(externalRuntime, "bin"), { recursive: true });
    writeFileSync(join(externalRuntime, "bin", "podman"), "external-podman");
    mkdirSync(join(externalRuntime, "storage"), { recursive: true });
    writeFileSync(join(externalRuntime, "storage", "storage.lock"), "external-lock");
  }
  mkdirSync(join(root, "data"), { recursive: true });
  symlinkSync(externalRuntime, runtimeDir);
  return {
    root,
    externalRuntime,
    runtimeDir,
    privateDir,
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
};

test("purge unlinks symlinked runtime/ without touching external target or running unshare", async () => {
  using f = symlinkRuntimeFixture();
  mkdirSync(f.privateDir, { recursive: true, mode: 0o700 });

  let prepared = 0;
  let spawned = false;
  const terminated: string[] = [];
  const paused: string[] = [];
  await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => f.privateDir,
    preparePrivateRuntimeDir: async () => {
      prepared += 1;
      return f.privateDir;
    },
    terminate: async (dir) => {
      terminated.push(dir);
    },
    unshareRm: async () => {
      spawned = true;
    },
    terminatePause: async (dir) => {
      paused.push(dir);
    },
  });
  expect(prepared).toBe(0);
  expect(spawned).toBe(false);
  expect(lstatExists(f.runtimeDir)).toBe(false);
  expect(existsSync(f.externalRuntime)).toBe(true);
  expect(existsSync(join(f.externalRuntime, "bin", "podman"))).toBe(true);
  expect(existsSync(join(f.externalRuntime, "storage", "storage.lock"))).toBe(true);
  expect(terminated).toEqual([f.runtimeDir, f.runtimeDir]);
  expect(paused).toEqual([f.privateDir]);
  expect(existsSync(f.privateDir)).toBe(false);
});

test("purge unlinks a dangling runtime/ symlink cleanly without preparing private dir or spawning unshare", async () => {
  using f = symlinkRuntimeFixture({ dangling: true });
  let prepared = 0;
  let spawned = false;
  expect(lstatExists(f.runtimeDir)).toBe(true);
  expect(existsSync(f.runtimeDir)).toBe(false);
  await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      prepared += 1;
      return f.privateDir;
    },
    terminate: async () => undefined,
    unshareRm: async () => {
      spawned = true;
    },
    terminatePause: async () => {
      throw new Error("no private runtime dir should be terminated when none was resolved");
    },
  });
  expect(prepared).toBe(0);
  expect(spawned).toBe(false);
  expect(lstatExists(f.runtimeDir)).toBe(false);
});

test("purge fails closed if unlinking a symlinked runtime/ leaves the symlink behind", async () => {
  using f = symlinkRuntimeFixture();
  const error = await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      throw new Error("must not prepare private runtime dir for symlinked runtime");
    },
    terminate: async () => undefined,
    removeTree: async () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
    terminatePause: async () => {},
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(UninstallRuntimeDirError);
  expect((error as UninstallRuntimeDirError).path).toBe(f.runtimeDir);
  expect((error as UninstallRuntimeDirError).remediation).not.toContain("unshare rm");
  expect(lstatExists(f.runtimeDir)).toBe(true);
  expect(existsSync(join(f.externalRuntime, "bin", "podman"))).toBe(true);
});

test.each(["live-target", "dangling-target"] as const)(
  "purge removes runtime/ with symlinked storage (%s) without touching external storage or running unshare",
  async (scenario) => {
    using f = fixture({ populateStorage: false });
    const externalStorage = join(f.root, "external-storage");
    if (scenario === "live-target") {
      mkdirSync(externalStorage, { recursive: true });
      writeFileSync(join(externalStorage, "storage.lock"), "external-lock");
    }
    symlinkSync(externalStorage, join(f.runtimeDir, "storage"));

    let prepared = 0;
    let spawned = false;
    await defaultRemoveRuntimeDir(f.runtimeDir, {
      resolvePrivateRuntimeDir: async () => undefined,
      preparePrivateRuntimeDir: async () => {
        prepared += 1;
        return f.privateDir;
      },
      terminate: async () => undefined,
      unshareRm: async () => {
        spawned = true;
      },
      terminatePause: async () => {
        throw new Error("no private runtime dir should be terminated when none was prepared");
      },
    });
    expect(prepared).toBe(0);
    expect(spawned).toBe(false);
    expect(lstatExists(f.runtimeDir)).toBe(false);
    if (scenario === "live-target") {
      expect(existsSync(externalStorage)).toBe(true);
      expect(existsSync(join(externalStorage, "storage.lock"))).toBe(true);
    }
  },
);
