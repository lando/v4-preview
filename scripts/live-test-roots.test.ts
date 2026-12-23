import { expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { TEMP_ROOT_DIRECTORY_MARKER, TEST_ROOT_ENV_KEYS } from "@lando/engine/testing/temp-root-retirement";
import { resolveLandoRoots } from "@lando/paths";
import { MissingLiveTestBinaryError } from "./live-test-binary.ts";
import { runWithLiveTestRoots } from "./live-test-roots.ts";

const socketEnv = {
  LANDO_TEST_PODMAN_SOCKET: "/unused-fake.sock",
  LANDO_SHELL_PROFILE: "/caller-profile",
  GIT_CONFIG_GLOBAL: "/caller-gitconfig",
  XDG_CONFIG_HOME: "/caller-xdg",
  LANDO_SCENARIO_E2E_BINARY: process.execPath,
};
const prepared = async () => 0;

test("forwards TERM and waits for the test child before retiring", async () => {
  const exited = Promise.withResolvers<number>();
  const started = Promise.withResolvers<void>();
  const signals: unknown[] = [];
  const events: string[] = [];
  const run = runWithLiveTestRoots(
    { live: true, cwd: import.meta.dir, env: socketEnv },
    async (_env, track) => {
      track({
        kill: (signal) => {
          signals.push(signal);
        },
        exited: exited.promise,
        exitCode: null,
        signalCode: null,
      });
      started.resolve();
      return exited.promise;
    },
    async ({ directory }) => {
      events.push("retire");
      await rm(directory, { recursive: true, force: true });
      return { removed: [], retained: [], failed: [] };
    },
    prepared,
  );
  await started.promise;
  process.emit("SIGTERM", "SIGTERM");
  const beforeExit = [...events];
  events.push("reap");
  exited.resolve(0);
  expect(await run).toBe(143);
  expect(signals).toEqual(["SIGTERM"]);
  expect(beforeExit).toEqual([]);
  expect(events).toEqual(["reap", "retire"]);
});

test.each([
  ...TEST_ROOT_ENV_KEYS.map((key) => ({ ...socketEnv, [key]: "/caller-owned" })),
  { ...socketEnv, LANDO_CONFIG__USER_CACHE_ROOT: "/caller-owned" },
  { ...socketEnv, LANDO_TEST_USE_REAL_ROOTS: "1" },
  {},
])("does not take ownership with caller-owned roots or no live endpoint: %j", async (env) => {
  const exit = await runWithLiveTestRoots(
    { live: true, cwd: import.meta.dir, env },
    async (childEnv) => {
      expect(childEnv).toEqual(env);
      return 7;
    },
    async () => {
      throw new Error("Caller-owned roots must not be retired.");
    },
    async () => {
      throw new Error("Caller-owned roots must not be prepared.");
    },
  );
  expect(exit).toBe(7);
});

test.each([
  { name: "takes ownership when the data root names its platform default", sibling: false, owned: true },
  { name: "leaves a non-default data root to the caller", sibling: true, owned: false },
])("$name", async ({ sibling, owned }) => {
  const home = await mkdtemp(join(tmpdir(), "lando-live-home-"));
  try {
    const fakeHome = {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_DATA_HOME: join(home, "data"),
      APPDATA: join(home, "roaming"),
      LOCALAPPDATA: join(home, "local"),
    };
    const { userDataRoot } = resolveLandoRoots({
      env: { ...process.env, ...fakeHome },
      sources: { user: false, env: false },
    });
    const supplied = sibling ? `${userDataRoot}-other` : userDataRoot;
    const env = { ...socketEnv, ...fakeHome, LANDO_USER_DATA_ROOT: supplied };
    const steps: string[] = [];
    const exit = await runWithLiveTestRoots(
      { live: true, cwd: import.meta.dir, env },
      async (childEnv) => {
        steps.push("run");
        expect(childEnv.LANDO_USER_DATA_ROOT === supplied).toBe(!owned);
        return 0;
      },
      async ({ directory }) => {
        steps.push("retire");
        await rm(directory, { recursive: true, force: true });
        return { removed: [], retained: [], failed: [] };
      },
      async ({ env: ownedEnv, directory }) => {
        steps.push("prepare");
        expect(dirname(ownedEnv.LANDO_USER_DATA_ROOT ?? "")).toBe(directory);
        return 0;
      },
    );
    expect(exit).toBe(0);
    expect(steps).toEqual(owned ? ["prepare", "run", "retire"] : ["run"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("retires once and preserves the child error when launching or collecting tests throws", async () => {
  const childError = new Error("test child could not be collected");
  let retirements = 0;
  await expect(
    runWithLiveTestRoots(
      { live: true, cwd: import.meta.dir, env: socketEnv },
      async () => {
        throw childError;
      },
      async ({ directory }) => {
        retirements++;
        await rm(directory, { recursive: true, force: true });
        return { removed: [], retained: [], failed: [] };
      },
      prepared,
    ),
  ).rejects.toBe(childError);
  expect(retirements).toBe(1);
});

test.each([
  [0, false, 0],
  [7, false, 7],
  [0, true, 1],
  [7, true, 7],
] as const)("run exits %d with retirement failure=%p (combined status %d)", async (code, fails, combined) => {
  let reaped = false;
  let retirements = 0;
  const diagnostic = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const exit = await runWithLiveTestRoots(
      { live: true, cwd: import.meta.dir, env: socketEnv },
      async (env) => {
        expect(Object.isFrozen(env)).toBe(true);
        reaped = true;
        return code;
      },
      async ({ directory, env, endpoint }) => {
        try {
          expect(reaped).toBe(true);
          retirements++;
          expect(await readdir(directory)).toContain(TEMP_ROOT_DIRECTORY_MARKER);
          for (const key of TEST_ROOT_ENV_KEYS) expect(dirname(env[key] ?? "")).toBe(directory);
          expect(dirname(env.LANDO_SHELL_PROFILE ?? "")).toBe(directory);
          expect(dirname(env.GIT_CONFIG_GLOBAL ?? "")).toBe(directory);
          expect(dirname(env.XDG_CONFIG_HOME ?? "")).toBe(directory);
          expect(endpoint).toBe(socketEnv.LANDO_TEST_PODMAN_SOCKET);
          return {
            removed: [],
            retained: fails ? [{ target: "built image", reason: "in use" }] : [],
            failed: [],
          };
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
      prepared,
    );
    expect(exit).toBe(combined);
    expect(retirements).toBe(1);
    expect(diagnostic).toHaveBeenCalledTimes(fails ? 1 : 0);
    if (fails)
      expect(JSON.parse(diagnostic.mock.calls[0]?.[1] ?? "")).toMatchObject({
        testExitCode: code,
        endpoint: socketEnv.LANDO_TEST_PODMAN_SOCKET,
      });
  } finally {
    diagnostic.mockRestore();
  }
});

test("a failed root preparation skips the tests, still retires, and reports its status", async () => {
  let ran = false;
  const retirementTelemetry: (string | undefined)[] = [];
  const exit = await runWithLiveTestRoots(
    { live: true, cwd: import.meta.dir, env: { ...socketEnv, LANDO_CONFIG__TELEMETRY__ENABLED: "1" } },
    async () => {
      ran = true;
      return 0;
    },
    async ({ directory, env }) => {
      retirementTelemetry.push(env.LANDO_CONFIG__TELEMETRY__ENABLED);
      await rm(directory, { recursive: true, force: true });
      return { removed: [], retained: [], failed: [] };
    },
    async ({ env }) => {
      expect(env.LANDO_CONFIG__TELEMETRY__ENABLED).toBe("0");
      expect(env.LANDO_USER_DATA_ROOT).toBeDefined();
      return 3;
    },
  );
  expect(exit).toBe(3);
  expect(ran).toBe(false);
  expect(retirementTelemetry).toEqual(["0"]);
});

const mustNotRun = (step: string) => async (): Promise<never> => {
  throw new Error(`${step} must not run`);
};

test.each([
  {
    name: "a missing override",
    reason: "missing",
    binary: async (base: string) => join(base, "missing-lando"),
  },
  { name: "a directory override", reason: "directory", binary: async (base: string) => base },
  ...(process.platform === "win32"
    ? []
    : [
        {
          name: "a non-executable override",
          reason: "not-executable",
          binary: async (base: string) => {
            const file = join(base, "lando");
            await writeFile(file, "not executable");
            await chmod(file, 0o644);
            return file;
          },
        },
      ]),
  { name: "a missing default build", reason: "missing", binary: async () => undefined },
])("rejects $name before preparing, running, or retiring", async ({ reason, binary }) => {
  const base = await mkdtemp(join(tmpdir(), "lando-live-binary-"));
  try {
    const override = await binary(base);
    const path =
      override ?? resolve(base, process.platform === "win32" ? "core/dist/lando.exe" : "core/dist/lando");
    const { LANDO_SCENARIO_E2E_BINARY: _binary, ...env } = socketEnv;
    const error = await runWithLiveTestRoots(
      {
        live: true,
        cwd: base,
        env: override === undefined ? env : { ...env, LANDO_SCENARIO_E2E_BINARY: override },
      },
      mustNotRun("run"),
      mustNotRun("retire"),
      mustNotRun("prepare"),
    ).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(MissingLiveTestBinaryError);
    // The message names the checked path and marks when the override chose it.
    const source = override === undefined ? "" : " (LANDO_SCENARIO_E2E_BINARY)";
    expect(error).toMatchObject({ reason, path, message: expect.stringContaining(`${path}${source} `) });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("retire command with a missing binary exits 2 without posix_spawn and leaves the directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lando-live-retire-"));
  await mkdir(join(directory, "keep"), { recursive: true });
  const missing = join(directory, "missing-lando");
  const child = Bun.spawnSync({
    cmd: [process.execPath, join(import.meta.dir, "live-test-roots.ts"), "retire", directory],
    cwd: directory,
    env: {
      ...process.env,
      LANDO_TEST_PODMAN_SOCKET: "/unused-fake.sock",
      LANDO_SCENARIO_E2E_BINARY: missing,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    expect(child.exitCode).toBe(2);
    const stderr = child.stderr.toString();
    expect(stderr).toContain("(cd core && bun run build)");
    expect(stderr).toContain("LANDO_SCENARIO_E2E_BINARY");
    expect(stderr).not.toContain("posix_spawn");
    expect(stderr).not.toContain("ENOENT");
    expect(await readdir(directory)).toContain("keep");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const runRetireCommand = (directory: string, cwd: string, extra: readonly string[] = []) =>
  Bun.spawnSync({
    cmd: [process.execPath, join(import.meta.dir, "live-test-roots.ts"), "retire", directory, ...extra],
    cwd,
    env: {
      ...process.env,
      LANDO_TEST_PODMAN_SOCKET: "/unused-fake.sock",
      LANDO_SCENARIO_E2E_BINARY: process.execPath,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

test.each(["", "   ", "."])(
  "retire command rejects %j without deleting the working directory",
  async (directory) => {
    const cwd = await mkdtemp(join(tmpdir(), "lando-live-retire-cwd-"));
    await writeFile(join(cwd, "keep.txt"), "keep");
    try {
      const child = runRetireCommand(directory, cwd);
      expect(child.exitCode).toBe(directory.trim() === "" ? 2 : 1);
      const output = `${child.stdout.toString()}\n${child.stderr.toString()}`;
      expect(output).toContain(directory.trim() === "" ? "usage:" : "current working directory");
      expect(await readdir(cwd)).toEqual(["keep.txt"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test("retire command rejects extra arguments and unexpected directory contents", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lando-live-retire-unexpected-"));
  await mkdir(join(directory, "lando_user_data_root"));
  await writeFile(join(directory, "keep.txt"), "keep");
  try {
    const extra = runRetireCommand(directory, import.meta.dir, ["extra"]);
    expect(extra.exitCode).toBe(2);
    expect(extra.stderr.toString()).toContain("usage:");

    const unexpected = runRetireCommand(directory, import.meta.dir);
    expect(unexpected.exitCode).toBe(1);
    expect(unexpected.stdout.toString()).toContain("unexpected entries (keep.txt)");
    expect((await readdir(directory)).sort()).toEqual(["keep.txt", "lando_user_data_root"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
