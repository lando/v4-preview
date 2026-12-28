import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { resolveManagedRuntimeDir } from "@lando/container-runtime/podman/managed-runtime-dir";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { UninstallRelocatedStorageError } from "../../src/install/relocated-storage-refusal.ts";
import { UninstallResourceCleanupError } from "../../src/install/uninstall-cleanup-error.ts";
import { makePrepareUninstallCleanup } from "../../src/install/uninstall-discovery.ts";
import {
  MANAGED_VERSION_PROBE_TIMEOUT_MS,
  type UninstallRuntime,
  type UninstallRuntimeSeams,
  availableUninstallRuntimes,
  defaultRuntimeExec,
  formatRuntimeProbeCause,
  runUninstallRuntime,
  uninstallRuntimes,
} from "../../src/install/uninstall-runtime.ts";

const inspectScript = `process.stdout.write(JSON.stringify({
  argv: process.argv.slice(1),
  env: {
    LANDO_USER_DATA_ROOT: process.env.LANDO_USER_DATA_ROOT,
    CONTAINER_HOST: process.env.CONTAINER_HOST,
    CONTAINERS_CONF_OVERRIDE: process.env.CONTAINERS_CONF_OVERRIDE,
    HOME: process.env.HOME,
    CONTAINERS_CONF: process.env.CONTAINERS_CONF,
    CONTAINERS_REGISTRIES_CONF: process.env.CONTAINERS_REGISTRIES_CONF,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    DISABLE_HC_SYSTEMD: process.env.DISABLE_HC_SYSTEMD,
    LANDO_MANAGED_CONFIG_REVISION: process.env.LANDO_MANAGED_CONFIG_REVISION,
    PATH: process.env.PATH,
  },
}));`;

const failedScript = `process.stdout.write("probe marker\\n"); process.exitCode = 7;`;

const privateRuntimeDir = "/tmp/lando-test-private-runtime";

const fixture = (script: string) => {
  const root = mkdtempSync(join(tmpdir(), "lando runtime adapter "));
  const data = join(root, "data root");
  const config = join(data, "runtime", "config");
  const bin = join(data, "runtime", "bin");
  const runtimeDir = join(data, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  const overlay = {
    CONTAINERS_CONF: join(config, "containers.conf"),
    CONTAINERS_REGISTRIES_CONF: join(config, "registries.conf"),
    XDG_CONFIG_HOME: config,
    DISABLE_HC_SYSTEMD: "true",
    LANDO_MANAGED_CONFIG_REVISION: "2-native-init",
    PATH: bin,
  };
  const prepareCalls: string[] = [];
  const runtime: UninstallRuntime = {
    cmd: process.execPath,
    providerId: "lando",
    managedSpawn: "linux",
    runtimeDir,
    endpoint: privateRuntimeDir,
    argsPrefix: ["--eval", script, "--", "prefix marker"],
    env: overlay,
  };
  const seams: UninstallRuntimeSeams = {
    hostEnv: {
      HOME: "/home/fixture",
      CONTAINER_HOST: "unix:///hostile.sock",
      CONTAINERS_CONF_OVERRIDE: "/hostile/override.conf",
      LANDO_USER_DATA_ROOT: data,
      PATH: "/usr/bin",
    },
    prepareRuntimeDir: (dir) => {
      prepareCalls.push(dir);
      return Effect.succeed(privateRuntimeDir);
    },
  };
  return {
    runtime,
    overlay,
    seams,
    bin,
    runtimeDir,
    prepareCalls,
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
};

test("default runtime adapter preserves argv, managed child env, and stdout", async () => {
  using f = fixture(inspectScript);
  const args = ["app with spaces", 'quote"inside', ""];

  const result = await runUninstallRuntime(defaultRuntimeExec, f.runtime, { args }, f.seams);

  expect(JSON.parse(result.stdout)).toEqual({
    argv: ["prefix marker", ...args],
    env: {
      LANDO_USER_DATA_ROOT: undefined,
      CONTAINER_HOST: undefined,
      CONTAINERS_CONF_OVERRIDE: undefined,
      HOME: "/home/fixture",
      CONTAINERS_CONF: f.overlay.CONTAINERS_CONF,
      CONTAINERS_REGISTRIES_CONF: f.overlay.CONTAINERS_REGISTRIES_CONF,
      XDG_CONFIG_HOME: f.overlay.XDG_CONFIG_HOME,
      XDG_RUNTIME_DIR: privateRuntimeDir,
      DISABLE_HC_SYSTEMD: "true",
      LANDO_MANAGED_CONFIG_REVISION: "2-native-init",
      PATH: `${f.bin}${delimiter}/usr/bin`,
    },
  });
  expect(f.prepareCalls).toEqual([f.runtimeDir]);
}, 10_000);

test("default runtime adapter preserves nonzero exit and captured stdout", async () => {
  using f = fixture(failedScript);

  const failure = await runUninstallRuntime(
    defaultRuntimeExec,
    f.runtime,
    {
      args: ["request marker"],
    },
    f.seams,
  ).then(
    () => new Error("expected runtime child to fail"),
    (cause: unknown) => cause,
  );

  expect(failure).toBeInstanceOf(Error);
  if (!(failure instanceof Error)) throw failure;
  expect((failure as Error & { code?: number }).code).toBe(7);
  expect((failure as Error & { stdout?: string }).stdout).toBe("probe marker\n");
  expect(f.prepareCalls).toEqual([f.runtimeDir]);
}, 10_000);

test("runUninstallRuntime prepares the private runtime dir before every managed Linux spawn", async () => {
  using f = fixture(inspectScript);
  const order: string[] = [];
  const exec = async () => {
    order.push("exec");
    return { stdout: "{}" };
  };
  const seams: UninstallRuntimeSeams = {
    ...f.seams,
    prepareRuntimeDir: (dir) => {
      order.push(`prepare:${dir}`);
      return Effect.succeed(privateRuntimeDir);
    },
  };

  await runUninstallRuntime(exec, f.runtime, { args: ["ps"] }, seams);

  expect(order).toEqual([`prepare:${f.runtimeDir}`, "exec"]);
});

test("connection spawn strips redirects and never applies Linux config overlay", async () => {
  const hostEnv = {
    HOME: "/home/fixture",
    PATH: "/usr/bin",
    CONTAINER_HOST: "unix:///hostile.sock",
    CONTAINERS_CONF_OVERRIDE: "/evil.conf",
    _PODMAN_PAUSE: "1",
  };
  const runtime: UninstallRuntime = {
    cmd: process.execPath,
    providerId: "lando",
    managedSpawn: "connection",
    endpoint: "fixture-vm",
    argsPrefix: ["--eval", inspectScript, "--", "conn"],
  };
  const prepareCalls: string[] = [];
  const result = await runUninstallRuntime(
    defaultRuntimeExec,
    runtime,
    { args: [] },
    {
      hostEnv,
      prepareRuntimeDir: (dir) => {
        prepareCalls.push(dir);
        return Effect.succeed(privateRuntimeDir);
      },
    },
  );
  const env = JSON.parse(result.stdout).env as Record<string, string | undefined>;
  expect(env.CONTAINER_HOST).toBeUndefined();
  expect(env.CONTAINERS_CONF_OVERRIDE).toBeUndefined();
  expect(env.CONTAINERS_CONF).toBeUndefined();
  expect(env.XDG_CONFIG_HOME).toBeUndefined();
  expect(env.XDG_RUNTIME_DIR).toBeUndefined();
  expect(env.DISABLE_HC_SYSTEMD).toBeUndefined();
  expect(env.HOME).toBe("/home/fixture");
  expect(env.PATH).toBe("/usr/bin");
  expect(prepareCalls).toEqual([]);
}, 10_000);

test("uninstallRuntimes uses connection spawn on darwin and win32, linux only on linux", () => {
  const root = "/tmp/lando-uninstall-runtimes-root";
  const linux = uninstallRuntimes(root, "linux", { PATH: "/usr/bin" });
  const darwin = uninstallRuntimes(root, "darwin", { PATH: "/usr/bin", CONTAINER_HOST: "x" });
  const win32 = uninstallRuntimes(root, "win32", { PATH: "/usr/bin", CONTAINER_HOST: "x" });
  expect([linux, darwin, win32].map((runtimes) => runtimes.map(({ providerId }) => providerId))).toEqual([
    ["lando"],
    ["lando"],
    ["lando"],
  ]);
  const [managedLinux] = linux;
  const [managedDarwin] = darwin;
  const [managedWin] = win32;
  if (managedLinux === undefined || managedDarwin === undefined || managedWin === undefined)
    throw new Error("managed runtime fixture missing");
  expect(managedLinux.managedSpawn).toBe("linux");
  expect(managedLinux.runtimeDir).toBeDefined();
  expect(managedLinux.argsPrefix[0]).toBe("--root");
  expect(managedLinux.env?.CONTAINERS_CONF).toContain("containers.conf");
  expect(managedDarwin.managedSpawn).toBe("connection");
  expect(managedDarwin.runtimeDir).toBeUndefined();
  expect(managedDarwin.env).toBeUndefined();
  expect(managedDarwin.argsPrefix).toEqual(["--connection", "lando-root"]);
  expect(managedWin.managedSpawn).toBe("connection");
  expect(managedWin.runtimeDir).toBeUndefined();
  expect(managedWin.env).toBeUndefined();
  expect(managedWin.argsPrefix).toEqual(["--connection", "lando-root"]);
  expect(managedWin.cmd.endsWith("podman.exe")).toBe(true);
});

test("a missing runtime tree is not prepared or spawned", async () => {
  using f = fixture(inspectScript);
  rmSync(f.runtimeDir, { recursive: true, force: true });
  const exec = async () => {
    throw new Error("missing runtime tree must not be spawned");
  };

  await expect(runUninstallRuntime(exec, f.runtime, { args: ["--version"] }, f.seams)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(f.prepareCalls).toEqual([]);
});

test.skipIf(process.platform !== "linux")(
  "a missing runtime tree under default seams does not create a private runtime dir",
  async () => {
    const root = makeProcessTestDir("lando-uninstall-missing-tree-");
    const userDataRoot = join(root, "data");
    mkdirSync(userDataRoot, { recursive: true });
    const runtimeDir = makeLandoPaths({ userDataRoot }).runtimeDir;
    const privateDir = await Effect.runPromise(resolveManagedRuntimeDir(runtimeDir));
    const exec = async () => ({ stdout: "podman" });
    try {
      await runUninstallRuntime(
        exec,
        {
          cmd: join(runtimeDir, "bin", "podman"),
          providerId: "lando",
          managedSpawn: "linux",
          runtimeDir,
          endpoint: join(runtimeDir, "run", "podman.sock"),
          argsPrefix: [],
        },
        { args: ["--version"] },
      ).catch(() => undefined);
      expect(typeof privateDir).toBe("string");
      if (typeof privateDir === "string") expect(existsSync(privateDir)).toBe(false);
    } finally {
      if (typeof privateDir === "string" && existsSync(privateDir)) rmdirSync(privateDir);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("cleanup passes prepared XDG_RUNTIME_DIR and injected host env to every managed spawn", async () => {
  const root = makeProcessTestDir("lando-uninstall-seams-");
  const userDataRoot = join(root, "data");
  const userCacheRoot = join(root, "cache");
  const runtimeDir = makeLandoPaths({ userDataRoot }).runtimeDir;
  mkdirSync(join(runtimeDir, "bin"), { recursive: true });
  writeFileSync(join(runtimeDir, "bin", "podman"), "fixture");
  mkdirSync(join(runtimeDir, "storage"), { recursive: true });
  writeFileSync(join(runtimeDir, "storage", "storage.lock"), "");
  const privateDir = join(root, "injected-xdg");
  const calls: Array<{ readonly args: readonly string[]; readonly env?: NodeJS.ProcessEnv }> = [];
  const exec = async (
    _file: string,
    args: readonly string[],
    options: { readonly env?: NodeJS.ProcessEnv },
  ) => {
    calls.push({
      args: [...args],
      ...(options.env === undefined ? {} : { env: options.env }),
    });
    if (args.includes("--version")) return { stdout: "podman" };
    if (args.includes("df"))
      return {
        stdout: JSON.stringify([
          { Type: "Containers", Total: 0 },
          { Type: "Local Volumes", Total: 0 },
        ]),
      };
    return { stdout: "" };
  };
  try {
    await (
      await makePrepareUninstallCleanup([], exec, "linux", {
        hostEnv: { HOME: "/home/injected", PATH: "/usr/bin" },
        prepareRuntimeDir: () => Effect.succeed(privateDir),
      })(userDataRoot, userCacheRoot)
    ).cleanup();
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.env?.XDG_RUNTIME_DIR).toBe(privateDir);
      expect(call.env?.HOME).toBe("/home/injected");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["reused", "replaced", "verified"] as const)(
  "requires a root-owned receipt and a live VM match before using lando-root: %s",
  async (scenario) => {
    const root = makeProcessTestDir("lando-uninstall-vm-");
    const state = join(root, "providers", "provider-lando");
    mkdirSync(state, { recursive: true });
    writeFileSync(
      join(state, "setup-state.json"),
      JSON.stringify({
        machine: { name: "lando", createdByLando: scenario !== "reused", createdAt: "recorded" },
      }),
    );
    const calls: string[][] = [];
    try {
      const result = availableUninstallRuntimes({
        userDataRoot: root,
        platform: "darwin",
        exec: async (_file, args) => {
          calls.push([...args]);
          return {
            stdout:
              args[0] === "machine"
                ? JSON.stringify([
                    { Created: scenario === "replaced" ? "new" : "recorded", State: "stopped" },
                  ])
                : "podman",
          };
        },
      });
      if (scenario === "replaced")
        await expect(result).rejects.toMatchObject({ _tag: "UninstallResourceCleanupError" });
      else {
        const runtimes = await result;
        expect(runtimes).toHaveLength(scenario === "verified" ? 1 : 0);
        if (scenario === "verified") expect(runtimes[0]?.machineState).toBe("stopped");
      }
      expect(calls).toEqual(
        scenario === "reused"
          ? []
          : [
              ["machine", "inspect", "lando"],
              ...(scenario === "verified" ? [["--connection", "lando-root", "--version"]] : []),
            ],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

const withTempDir = async (prefix: string, body: (root: string) => Promise<void>): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const expectRejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => new Error("expected rejection"),
    (cause: unknown) => cause,
  );

test.each(["helpers-only", "empty-storage"] as const)(
  "Linux runtime dir with %s and no podman is skipped without preparing private dir",
  (scenario) =>
    withTempDir(`lando-uninstall-${scenario}-`, async (root) => {
      const userDataRoot = join(root, "data");
      const runtimeDir = makeLandoPaths({ userDataRoot }).runtimeDir;
      if (scenario === "helpers-only") {
        mkdirSync(join(runtimeDir, "bin"), { recursive: true });
        mkdirSync(join(runtimeDir, "config"), { recursive: true });
        mkdirSync(join(runtimeDir, "run"), { recursive: true });
        writeFileSync(join(runtimeDir, "bin", "nft"), "helper");
        writeFileSync(join(runtimeDir, "config", "containers.conf"), "[engine]\n");
        writeFileSync(join(runtimeDir, "run", "service.log"), "setup failed\n");
      } else {
        mkdirSync(join(runtimeDir, "storage"), { recursive: true });
      }
      const execCalls: string[][] = [];
      const prepareCalls: string[] = [];
      const runtimes = await availableUninstallRuntimes({
        userDataRoot,
        platform: "linux",
        exec: async (_file, args) => {
          execCalls.push([...args]);
          throw new Error(`${scenario} runtime must not be spawned`);
        },
        seams: {
          prepareRuntimeDir: (dir) => {
            prepareCalls.push(dir);
            return Effect.fail(new Error("XDG_RUNTIME_DIR unavailable"));
          },
        },
      });
      expect(runtimes).toEqual([]);
      expect(execCalls).toEqual([]);
      expect(prepareCalls).toEqual([]);
    }),
);

test("Linux runtime dir with non-empty storage and missing podman fails closed without preparing private dir", () =>
  withTempDir("lando-uninstall-missing-podman-", async (root) => {
    const userDataRoot = join(root, "data");
    const runtimeDir = makeLandoPaths({ userDataRoot }).runtimeDir;
    mkdirSync(join(runtimeDir, "storage"), { recursive: true });
    writeFileSync(join(runtimeDir, "storage", "storage.lock"), "");
    const execCalls: string[][] = [];
    const prepareCalls: string[] = [];
    const failure = await expectRejection(
      availableUninstallRuntimes({
        userDataRoot,
        platform: "linux",
        exec: async (_file, args) => {
          execCalls.push([...args]);
          return { stdout: "podman" };
        },
        seams: {
          prepareRuntimeDir: (dir) => {
            prepareCalls.push(dir);
            return Effect.succeed(join(root, "private-xdg"));
          },
        },
      }),
    );
    expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
    expect(failure).toMatchObject({
      _tag: "UninstallResourceCleanupError",
      message:
        "Cannot inspect existing managed runtime storage because its Podman binary is missing; preserve storage and state.",
    });
    expect(execCalls).toEqual([]);
    expect(prepareCalls).toEqual([]);
  }));

test("Linux dangling symlinked storage is absent storage with no spawn or prepare", () =>
  withTempDir("lando-uninstall-storage-dangling-symlink-", async (root) => {
    const userDataRoot = join(root, "data");
    const runtimeDir = makeLandoPaths({ userDataRoot }).runtimeDir;
    const storageDir = join(runtimeDir, "storage");
    mkdirSync(runtimeDir, { recursive: true });
    symlinkSync(join(root, "missing-external-storage"), storageDir);
    const execCalls: string[][] = [];
    const prepareCalls: string[] = [];
    const runtimes = await availableUninstallRuntimes({
      userDataRoot,
      platform: "linux",
      exec: async (_file, args) => {
        execCalls.push([...args]);
        return { stdout: "podman" };
      },
      seams: {
        prepareRuntimeDir: (dir) => {
          prepareCalls.push(dir);
          return Effect.succeed(join(root, "private-xdg"));
        },
      },
    });
    expect(runtimes).toEqual([]);
    expect(execCalls).toEqual([]);
    expect(prepareCalls).toEqual([]);
  }));

test("Linux runtime dir with regular-file storage fails closed without preparing private dir", () =>
  withTempDir("lando-uninstall-storage-file-", async (root) => {
    const userDataRoot = join(root, "data");
    const runtimeDir = makeLandoPaths({ userDataRoot }).runtimeDir;
    const storageDir = join(runtimeDir, "storage");
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(storageDir, "not a directory");
    const execCalls: string[][] = [];
    const prepareCalls: string[] = [];
    const failure = await expectRejection(
      availableUninstallRuntimes({
        userDataRoot,
        platform: "linux",
        exec: async (_file, args) => {
          execCalls.push([...args]);
          return { stdout: "podman" };
        },
        seams: {
          prepareRuntimeDir: (dir) => {
            prepareCalls.push(dir);
            return Effect.succeed(join(root, "private-xdg"));
          },
        },
      }),
    );
    expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
    expect(failure).toMatchObject({
      _tag: "UninstallResourceCleanupError",
      message: "Cannot inspect managed runtime storage; preserve storage and state.",
    });
    expect(execCalls).toEqual([]);
    expect(prepareCalls).toEqual([]);
  }));

test.each(["symlinked-runtime", "symlinked-storage"] as const)(
  "Linux %s pointing to a real directory is refused as relocated storage with zero spawns",
  (kind) =>
    withTempDir(`lando-uninstall-${kind}-`, async (root) => {
      const userDataRoot = join(root, "data");
      mkdirSync(userDataRoot, { recursive: true });
      const runtimeDir = makeLandoPaths({ userDataRoot }).runtimeDir;
      let target: string;
      if (kind === "symlinked-runtime") {
        const realRuntime = join(root, "relocated-runtime");
        mkdirSync(join(realRuntime, "bin"), { recursive: true });
        mkdirSync(join(realRuntime, "storage"), { recursive: true });
        writeFileSync(join(realRuntime, "bin", "podman"), "fixture");
        writeFileSync(join(realRuntime, "storage", "storage.lock"), "");
        symlinkSync(realRuntime, runtimeDir);
        target = realRuntime;
      } else {
        const relocatedStorage = join(userDataRoot, "relocated-storage");
        mkdirSync(relocatedStorage, { recursive: true });
        writeFileSync(join(relocatedStorage, "storage.lock"), "");
        mkdirSync(join(runtimeDir, "bin"), { recursive: true });
        writeFileSync(join(runtimeDir, "bin", "podman"), "fixture");
        symlinkSync(relocatedStorage, join(runtimeDir, "storage"));
        target = relocatedStorage;
      }
      const execCalls: string[][] = [];
      const prepareCalls: string[] = [];
      const failure = await expectRejection(
        availableUninstallRuntimes({
          userDataRoot,
          platform: "linux",
          exec: async (_file, args) => {
            execCalls.push([...args]);
            return { stdout: "podman" };
          },
          seams: {
            prepareRuntimeDir: (dir) => {
              prepareCalls.push(dir);
              return Effect.succeed(privateRuntimeDir);
            },
          },
        }),
      );
      expect(failure).toBeInstanceOf(UninstallRelocatedStorageError);
      expect(failure).toMatchObject({
        _tag: "UninstallRelocatedStorageError",
        entry: kind === "symlinked-runtime" ? "runtime" : "storage",
        link: kind === "symlinked-runtime" ? runtimeDir : join(runtimeDir, "storage"),
        target,
        dataRoot: userDataRoot,
      });
      expect(execCalls).toEqual([]);
      expect(prepareCalls).toEqual([]);
    }),
);

test("dangling symlinked runtime/ is not managed storage with no spawn or prepare", () =>
  withTempDir("lando-uninstall-dangling-runtime-", async (root) => {
    const userDataRoot = join(root, "data");
    mkdirSync(userDataRoot, { recursive: true });
    symlinkSync(join(root, "missing-runtime"), makeLandoPaths({ userDataRoot }).runtimeDir);
    const execCalls: string[][] = [];
    const prepareCalls: string[] = [];
    const runtimes = await availableUninstallRuntimes({
      userDataRoot,
      platform: "linux",
      exec: async (_file, args) => {
        execCalls.push([...args]);
        return { stdout: "podman" };
      },
      seams: {
        prepareRuntimeDir: (dir) => {
          prepareCalls.push(dir);
          return Effect.succeed(privateRuntimeDir);
        },
      },
    });
    expect(runtimes).toEqual([]);
    expect(execCalls).toEqual([]);
    expect(prepareCalls).toEqual([]);
  }));

test("runUninstallRuntime on a partial Linux runtime without podman fails ENOENT without preparing private dir", () =>
  withTempDir("lando-uninstall-partial-run-", async (root) => {
    const runtimeDir = join(root, "data", "runtime");
    mkdirSync(join(runtimeDir, "bin"), { recursive: true });
    writeFileSync(join(runtimeDir, "bin", "nft"), "helper");
    const prepareCalls: string[] = [];
    const execCalls: string[][] = [];
    const runtime: UninstallRuntime = {
      cmd: join(runtimeDir, "bin", "podman"),
      providerId: "lando",
      managedSpawn: "linux",
      runtimeDir,
      endpoint: join(runtimeDir, "run", "podman.sock"),
      argsPrefix: [],
    };
    await expect(
      runUninstallRuntime(
        async (_file, args) => {
          execCalls.push([...args]);
          return { stdout: "" };
        },
        runtime,
        { args: ["--version"] },
        {
          prepareRuntimeDir: (dir) => {
            prepareCalls.push(dir);
            return Effect.succeed(privateRuntimeDir);
          },
        },
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(prepareCalls).toEqual([]);
    expect(execCalls).toEqual([]);
  }));

test("availableUninstallRuntimes prepares private runtime dir once on Linux and preserves prepare error message", () =>
  withTempDir("lando-uninstall-prepare-once-", async (root) => {
    const userDataRoot = join(root, "data");
    const runtimeDir = makeLandoPaths({ userDataRoot }).runtimeDir;
    mkdirSync(join(runtimeDir, "bin"), { recursive: true });
    writeFileSync(join(runtimeDir, "bin", "podman"), "fixture");
    mkdirSync(join(runtimeDir, "storage"), { recursive: true });
    writeFileSync(join(runtimeDir, "storage", "storage.lock"), "");
    const prepareCalls: string[] = [];
    const runtimes = await availableUninstallRuntimes({
      userDataRoot,
      platform: "linux",
      exec: async () => ({ stdout: "podman" }),
      seams: {
        prepareRuntimeDir: (dir) => {
          prepareCalls.push(dir);
          return Effect.succeed(privateRuntimeDir);
        },
      },
    });
    expect(runtimes).toHaveLength(1);
    expect(prepareCalls).toEqual([runtimeDir]);

    const failure = await expectRejection(
      availableUninstallRuntimes({
        userDataRoot,
        platform: "linux",
        exec: async () => {
          throw new Error("exec must not run when private runtime dir fails");
        },
        seams: {
          prepareRuntimeDir: () => Effect.fail(new Error("no /run/user")),
        },
      }),
    );
    expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
    expect(failure).toMatchObject({ _tag: "UninstallResourceCleanupError" });
    expect((failure as UninstallResourceCleanupError).message).toContain(
      "Cannot prepare the private runtime directory",
    );
    expect((failure as UninstallResourceCleanupError).message).not.toContain(
      "Cannot query installed runtime",
    );

    const rejected = await expectRejection(
      availableUninstallRuntimes({
        userDataRoot,
        platform: "linux",
        exec: async () => {
          throw new Error("exec must not run when private runtime dir fails");
        },
        seams: {
          prepareRuntimeDir: () =>
            Effect.fail(
              new ProviderUnavailableError({
                providerId: "lando",
                operation: "setup",
                message: "Rootless Podman requires a private runtime directory base for your session.",
                remediation:
                  "Make '/run/user/1000' not writable by its group with `chmod g-w '/run/user/1000'`. Then rerun `lando setup` or the command you were running.",
                details: {
                  prerequisite: "xdg-runtime-dir",
                  candidates: [{ path: "/run/user/1000", reason: "shared-group-writable", mode: "0775" }],
                },
              }),
            ),
        },
      }),
    );
    expect(rejected).toBeInstanceOf(UninstallResourceCleanupError);
    expect((rejected as UninstallResourceCleanupError).message).toContain("chmod g-w '/run/user/1000'");
    expect((rejected as UninstallResourceCleanupError).message).not.toContain("mode 0700");
  }));

test("runUninstallRuntime passes the host environment to private runtime dir preparation", async () => {
  using f = fixture(inspectScript);
  let seenEnv: Readonly<Record<string, string | undefined>> | undefined;
  const hostEnv = { PATH: "/usr/bin", XDG_RUNTIME_DIR: "/host/xdg" };
  await runUninstallRuntime(
    async () => ({ stdout: "" }),
    { ...f.runtime },
    { args: ["--version"] },
    {
      hostEnv,
      prepareRuntimeDir: (_dir, seams) => {
        seenEnv = seams?.env;
        return Effect.succeed(privateRuntimeDir);
      },
    },
  );
  expect(seenEnv).toEqual(hostEnv);
});

test.each([
  ["win32", "Windows"],
  ["darwin", "macOS"],
] as const)(
  "connection spawn on %s reports missing machine binary even when a runtime/ directory exists on disk",
  (platform, label) =>
    withTempDir(`lando-uninstall-conn-${platform}-`, async (root) => {
      const state = join(root, "providers", "provider-lando");
      mkdirSync(state, { recursive: true });
      writeFileSync(
        join(state, "setup-state.json"),
        JSON.stringify({ machine: { name: "lando", createdByLando: true, createdAt: "recorded" } }),
      );
      mkdirSync(join(root, "runtime", "storage"), { recursive: true });
      writeFileSync(join(root, "runtime", "storage", "storage.lock"), "");
      const failure = await expectRejection(
        availableUninstallRuntimes({
          userDataRoot: root,
          platform,
          exec: async () => {
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          },
        }),
      );
      expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
      expect(failure).toMatchObject({
        _tag: "UninstallResourceCleanupError",
        message: `Cannot inspect the recorded ${label} managed machine because its Podman binary is missing; preserve its machine and state.`,
      });
    }),
);

test
  .skipIf(process.platform !== "linux")
  .each(["partial-runtime", "non-empty-storage-missing-podman"] as const)(
  "availableUninstallRuntimes under default Linux seams never creates a private runtime dir when %s",
  (scenario) =>
    withTempDir(`lando-uninstall-default-seams-${scenario}-`, async (root) => {
      const userDataRoot = join(root, "data");
      const runtimeDir = makeLandoPaths({ userDataRoot }).runtimeDir;
      mkdirSync(join(runtimeDir, "bin"), { recursive: true });
      writeFileSync(join(runtimeDir, "bin", "nft"), "helper");
      if (scenario === "non-empty-storage-missing-podman") {
        mkdirSync(join(runtimeDir, "storage"), { recursive: true });
        writeFileSync(join(runtimeDir, "storage", "storage.lock"), "");
      }
      const privateDir = await Effect.runPromise(resolveManagedRuntimeDir(runtimeDir));
      try {
        const outcome = await availableUninstallRuntimes({
          userDataRoot,
          platform: "linux",
          exec: async () => {
            throw new Error("must not spawn podman");
          },
        }).then(
          (runtimes) => ({ ok: true as const, runtimes }),
          (cause: unknown) => ({ ok: false as const, cause }),
        );
        if (scenario === "partial-runtime") {
          expect(outcome).toEqual({ ok: true, runtimes: [] });
        } else {
          expect(outcome.ok).toBe(false);
          if (!outcome.ok) {
            expect(outcome.cause).toBeInstanceOf(UninstallResourceCleanupError);
          }
        }
        if (typeof privateDir === "string") expect(existsSync(privateDir)).toBe(false);
      } finally {
        if (typeof privateDir === "string" && existsSync(privateDir)) rmdirSync(privateDir);
      }
    }),
);

test("formatRuntimeProbeCause classifies timeouts, signals, nonzero exits, spawn errors, and fallbacks", () => {
  expect(formatRuntimeProbeCause({ killed: true, signal: "SIGTERM" }, 15_000)).toBe(
    "timed out after 15000 ms (SIGTERM)",
  );
  expect(formatRuntimeProbeCause({ killed: true, signal: "SIGKILL" }, 15_000)).toBe(
    "timed out after 15000 ms (SIGKILL)",
  );
  expect(formatRuntimeProbeCause({ killed: true, signal: null }, 15_000)).toBe(
    "timed out after 15000 ms (SIGTERM)",
  );
  expect(formatRuntimeProbeCause(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }), 15_000)).toBe(
    "timed out after 15000 ms (SIGTERM)",
  );
  expect(formatRuntimeProbeCause({ killed: false, signal: "SIGSEGV" }, 15_000)).toBe(
    "terminated by signal SIGSEGV",
  );
  expect(
    formatRuntimeProbeCause(
      { killed: false, signal: "SIGABRT", stderr: "fatal: corrupt binary\nstack trace" },
      15_000,
    ),
  ).toBe("terminated by signal SIGABRT: fatal: corrupt binary");
  expect(formatRuntimeProbeCause({ signal: "SIGKILL" }, 15_000)).toBe("terminated by signal SIGKILL");
  expect(formatRuntimeProbeCause({ code: 125, stderr: "first line\nsecond line" }, 15_000)).toBe(
    "exited 125: first line",
  );
  expect(
    formatRuntimeProbeCause({ code: 125, stderr: "\n  \n", stdout: "  stdout detail \nmore" }, 15_000),
  ).toBe("exited 125: stdout detail");
  expect(formatRuntimeProbeCause({ code: 125 }, 15_000)).toBe("exited 125");
  expect(formatRuntimeProbeCause({ code: "EACCES" }, 15_000)).toBe("spawn failed (EACCES)");
  expect(formatRuntimeProbeCause(new Error("  unexpected error  "), 15_000)).toBe("unexpected error");
  expect(formatRuntimeProbeCause(new Error("   "), 15_000)).toBe("unknown error");
});

const probeFailureCases = [
  {
    name: "timeout",
    cause: Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM" }),
    expected: "timed out after 15000 ms (SIGTERM)",
  },
  {
    name: "signal-crash",
    cause: Object.assign(new Error("Command failed"), { killed: false, signal: "SIGSEGV" }),
    expected: "terminated by signal SIGSEGV",
  },
  {
    name: "nonzero-exit",
    cause: Object.assign(new Error("Command failed"), {
      code: 125,
      stderr: "first line\nsecond line",
    }),
    expected: "exited 125: first line",
  },
  {
    name: "spawn-failure",
    cause: Object.assign(new Error("spawn EACCES"), { code: "EACCES" }),
    expected: "spawn failed (EACCES)",
  },
] as const;

test.each(probeFailureCases)(
  "availableUninstallRuntimes uses 15_000 ms version probe timeout and surfaces classified cause on Linux: $name",
  ({ cause, expected }) =>
    withTempDir("lando-uninstall-probe-linux-", async (root) => {
      const userDataRoot = join(root, "data");
      const runtimeDir = makeLandoPaths({ userDataRoot }).runtimeDir;
      const podmanBin = join(runtimeDir, "bin", "podman");
      mkdirSync(join(runtimeDir, "bin"), { recursive: true });
      writeFileSync(podmanBin, "fixture");
      mkdirSync(join(runtimeDir, "storage"), { recursive: true });
      writeFileSync(join(runtimeDir, "storage", "storage.lock"), "");

      const seenTimeouts: number[] = [];
      const failure = await expectRejection(
        availableUninstallRuntimes({
          userDataRoot,
          platform: "linux",
          exec: async (_file, _args, options) => {
            seenTimeouts.push(options.timeout);
            throw cause;
          },
          seams: { prepareRuntimeDir: () => Effect.succeed(privateRuntimeDir) },
        }),
      );
      expect(MANAGED_VERSION_PROBE_TIMEOUT_MS).toBe(15_000);
      expect(seenTimeouts).toEqual([MANAGED_VERSION_PROBE_TIMEOUT_MS]);
      expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
      expect((failure as UninstallResourceCleanupError).message).toBe(
        `Cannot query installed runtime ${podmanBin} (${expected}); preserve runtime storage and retry.`,
      );
    }),
);

test.each(probeFailureCases)(
  "availableUninstallRuntimes uses 15_000 ms version probe timeout and surfaces classified cause on connection: $name",
  ({ cause, expected }) =>
    withTempDir("lando-uninstall-probe-conn-", async (root) => {
      const state = join(root, "providers", "provider-lando");
      mkdirSync(state, { recursive: true });
      writeFileSync(
        join(state, "setup-state.json"),
        JSON.stringify({ machine: { name: "lando", createdByLando: true, createdAt: "recorded" } }),
      );
      const podmanBin = join(makeLandoPaths({ userDataRoot: root }).runtimeBinDir, "podman");

      const versionTimeouts: number[] = [];
      const failure = await expectRejection(
        availableUninstallRuntimes({
          userDataRoot: root,
          platform: "darwin",
          exec: async (_file, args, options) => {
            if (args[0] === "machine") {
              return { stdout: JSON.stringify([{ Created: "recorded" }]) };
            }
            versionTimeouts.push(options.timeout);
            throw cause;
          },
        }),
      );
      expect(versionTimeouts).toEqual([MANAGED_VERSION_PROBE_TIMEOUT_MS]);
      expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
      expect((failure as UninstallResourceCleanupError).message).toBe(
        `Cannot query installed runtime ${podmanBin} (${expected}); preserve runtime storage and retry.`,
      );
    }),
);
