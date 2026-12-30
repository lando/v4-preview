import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { PodmanApiClient } from "@lando/container-runtime/engine-api";
import { privateRuntimeDirName } from "@lando/container-runtime/podman/managed-invocation";
import {
  type ManagedRuntimeDirFsSeam,
  resolveManagedRuntimeBase,
} from "@lando/container-runtime/podman/managed-runtime-base";
import { prepareManagedRuntimeDir } from "@lando/container-runtime/podman/managed-runtime-dir";
import { IdleRuntimeGuard } from "@lando/container-runtime/runtime-provider";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { RetryPolicy } from "@lando/sdk/probe";
import { Cause, Duration, Effect, Exit } from "effect";
import { ensureRuntime } from "../src/ensure-runtime.ts";
import {
  type PodmanServiceRunner,
  RuntimeLaunchError,
  buildPodmanServiceArgs,
  makeSystemPodmanServiceRunner,
  podmanServiceLogPath,
} from "../src/podman-service-runner.ts";
import { RootlessPrerequisiteError } from "../src/rootless-preflight.ts";
import {
  writeLaunchState as persistLaunchState,
  recordedLaunchMatchesSpec,
} from "../src/runtime-launch-state.ts";
import {
  IntelMacUnsupportedError,
  type PodmanMachineRunner,
  type PodmanMachineStatus,
} from "../src/setup.ts";
import {
  TEST_INSTALLED_RUNTIME_VERSION,
  allPrereqs,
  installLinuxRuntimeFixture,
} from "./support/installed-runtime-fixture.ts";

const unavailable = () =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation: "podman-api",
    message: "unreachable",
    remediation: "test remediation",
  });

const reachableApi = (): PodmanApiClient => ({
  info: Effect.succeed({}),
  ping: Effect.succeed(undefined),
  request: () => Effect.succeed({ status: 200, body: "[]" }),
});
const unreachableApi = (): PodmanApiClient => ({
  info: Effect.fail(unavailable()),
  ping: Effect.fail(unavailable()),
});

const fastReadinessPolicy: RetryPolicy = {
  maxAttempts: 3,
  delay: Duration.millis(1),
  timeout: Duration.millis(50),
};

const expectMissingFile = async (path: string) => {
  await readFile(path, "utf8").then(
    () => {
      throw new Error(`Expected ${path} to be missing`);
    },
    () => undefined,
  );
};
const apiReachableAfterMachineAction = (calls: string[]): PodmanApiClient => ({
  info: Effect.gen(function* () {
    if (calls.includes("start")) return {};
    return yield* Effect.fail(unavailable());
  }),
  ping: Effect.gen(function* () {
    if (calls.includes("start")) return;
    return yield* Effect.fail(unavailable());
  }),
});

const apiReachableAfterAttempts = (failUntil: number): { api: PodmanApiClient; attempts: () => number } => {
  let attempts = 0;
  return {
    api: {
      info: Effect.suspend(() => {
        attempts += 1;
        return attempts > failUntil ? Effect.succeed({}) : Effect.fail(unavailable());
      }),
      ping: Effect.suspend(() => {
        attempts += 1;
        return attempts > failUntil ? Effect.succeed(undefined) : Effect.fail(unavailable());
      }),
    },
    attempts: () => attempts,
  };
};

type Call =
  | ["launch", string]
  | ["isAlive", number]
  | ["isServiceProcess", number, string]
  | ["findMatching", string]
  | ["findManaged", string]
  | ["terminate", number];

const apiReachableAfterLaunch = (calls: Call[]): PodmanApiClient => ({
  info: Effect.gen(function* () {
    if (calls.some((call) => call[0] === "launch")) return {};
    return yield* Effect.fail(unavailable());
  }),
  ping: Effect.gen(function* () {
    if (calls.some((call) => call[0] === "launch")) return;
    return yield* Effect.fail(unavailable());
  }),
});

const serviceRunner = (
  calls: Call[],
  alive: boolean,
  serviceProcess = alive,
  options?: {
    readonly findMatchingPids?: ReadonlyArray<number>;
    readonly findManagedPids?: ReadonlyArray<number>;
  },
): PodmanServiceRunner => ({
  launch: (spec) =>
    Effect.sync(() => {
      calls.push(["launch", JSON.stringify(spec.args)]);
      return 9999;
    }),
  isAlive: (pid) =>
    Effect.sync(() => {
      calls.push(["isAlive", pid]);
      return alive;
    }),
  isServiceProcess: (pid, spec) =>
    Effect.sync(() => {
      calls.push(["isServiceProcess", pid, JSON.stringify(spec.args)]);
      return serviceProcess;
    }),
  ...(options?.findMatchingPids === undefined
    ? {}
    : {
        findMatchingServicePids: (spec) =>
          Effect.sync(() => {
            calls.push(["findMatching", JSON.stringify(spec.args)]);
            return options.findMatchingPids ?? [];
          }),
      }),
  ...(options?.findManagedPids === undefined
    ? {}
    : {
        findManagedServicePids: (spec) =>
          Effect.sync(() => {
            calls.push(["findManaged", JSON.stringify(spec.args)]);
            return options.findManagedPids ?? [];
          }),
      }),
  terminate: (pid) =>
    Effect.sync(() => {
      calls.push(["terminate", pid]);
    }),
});

const serviceRunnerWritingLog = (calls: Call[], output: string): PodmanServiceRunner => ({
  launch: (spec) =>
    Effect.promise(async () => {
      calls.push(["launch", JSON.stringify(spec.args)]);
      await writeFile(podmanServiceLogPath(spec.socketPath), output);
      return 9999;
    }),
  isAlive: () => Effect.succeed(false),
  isServiceProcess: () => Effect.succeed(false),
  terminate: () => Effect.void,
});

const failingLaunchRunner = (error: RuntimeLaunchError): PodmanServiceRunner => ({
  launch: () => Effect.fail(error),
  isAlive: () => Effect.succeed(false),
  isServiceProcess: () => Effect.succeed(false),
  terminate: () => Effect.void,
});

const throwingLaunchRunner = (): PodmanServiceRunner => ({
  launch: () =>
    Effect.sync(() => {
      throw new Error("host service launch must not be called");
    }),
  isAlive: () =>
    Effect.sync(() => {
      throw new Error("host service isAlive must not be called");
    }),
  isServiceProcess: () =>
    Effect.sync(() => {
      throw new Error("host service isServiceProcess must not be called");
    }),
  terminate: () =>
    Effect.sync(() => {
      throw new Error("host service terminate must not be called");
    }),
});

const machineRunner = (status: PodmanMachineStatus, calls: string[]): PodmanMachineRunner => ({
  inspect: Effect.sync(() => {
    calls.push("inspect");
    return status;
  }),
  create: Effect.sync(() => calls.push("create")).pipe(Effect.asVoid),
  start: Effect.sync(() => calls.push("start")).pipe(Effect.asVoid),
  stop: Effect.sync(() => calls.push("stop")).pipe(Effect.asVoid),
  upgrade: Effect.sync(() => calls.push("upgrade")).pipe(Effect.asVoid),
  teardown: Effect.sync(() => calls.push("teardown")).pipe(Effect.asVoid),
});

/** Deterministic private runtime dir so ensure + builder share one value (no real FS). */
const PRIVATE_RUNTIME_DIR = "/private/test-runtime";

/** Longest user data root that still fits the managed socket under the 107-byte Unix path cap. */
const MANAGED_SOCKET_PATH_MAX_BYTES = 107;
const MANAGED_SOCKET_PATH_SUFFIX = "/runtime/run/podman.sock";
// 107 - byteLength("/runtime/run/podman.sock") === 83 (not 84: the leading slash is part of the join suffix).
const maxDataRootBytes = MANAGED_SOCKET_PATH_MAX_BYTES - Buffer.byteLength(MANAGED_SOCKET_PATH_SUFFIX);

const paths = (dir: string) => ({
  podmanBin: join(dir, "bin", "podman"),
  storageDir: join(dir, "storage"),
  runRoot: join(dir, "run"),
  configDir: join(dir, "config"),
  socketPath: join(dir, "podman.sock"),
  pidPath: join(dir, "podman.pid"),
  privateRuntimeDir: PRIVATE_RUNTIME_DIR,
});

const installedPaths = async (dir: string, version?: string) => {
  const p = paths(dir);
  await installLinuxRuntimeFixture(join(dir, "bin"), version);
  return p;
};

const canonicalEnv = (p: ReturnType<typeof paths>) => buildPodmanServiceArgs(p).env;

interface CandidateNode {
  readonly present: boolean;
  readonly gid: number;
  readonly mode: number;
}
interface CandidateStates {
  readonly runUser: CandidateNode;
  readonly xdg: CandidateNode;
}

/**
 * A runtime base fs seam whose two candidate results flip after resolution has statted both,
 * so a second resolution during preparation would pick a different base.
 */
const makeMutableRuntimeBaseFs = (input: {
  readonly uid: number;
  readonly xdgPath: string;
  readonly initial: CandidateStates;
  readonly next: CandidateStates;
  readonly events: string[];
}): ManagedRuntimeDirFsSeam & {
  readonly armed: () => boolean;
  readonly candidateStats: () => number;
  readonly mutations: string[];
} => {
  const runUserPath = `/run/user/${input.uid}`;
  const nodes = new Map<string, { uid: number; gid: number; mode: number }>();
  const mutations: string[] = [];
  let candidateStats = 0;
  let armed = false;
  const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  const candidate = (path: string): CandidateNode | undefined => {
    if (path === runUserPath) return armed ? input.next.runUser : input.initial.runUser;
    if (path === input.xdgPath) return armed ? input.next.xdg : input.initial.xdg;
    return undefined;
  };
  return {
    armed: () => armed,
    candidateStats: () => candidateStats,
    mutations,
    realpath: (path) => Effect.succeed(path),
    stat: (path) =>
      Effect.try({
        try: () => {
          const node = candidate(path);
          if (path === runUserPath || path === input.xdgPath) {
            input.events.push(`stat:${path}`);
            candidateStats += 1;
            if (candidateStats >= 2) armed = true;
          }
          if (node === undefined || !node.present) throw missing();
          return {
            isDirectory: true,
            isSymbolicLink: false,
            uid: input.uid,
            gid: node.gid,
            mode: node.mode,
          };
        },
        catch: (cause) => cause,
      }),
    lstat: (path) =>
      Effect.try({
        try: () => {
          const node = nodes.get(path);
          if (node === undefined) throw missing();
          return {
            isDirectory: true,
            isSymbolicLink: false,
            uid: node.uid,
            gid: node.gid,
            mode: node.mode,
          };
        },
        catch: (cause) => cause,
      }),
    mkdir: (path, options) =>
      Effect.sync(() => {
        mutations.push(`mkdir:${path}`);
        nodes.set(path, { uid: input.uid, gid: input.uid, mode: options.mode });
      }),
    chmod: (path, mode) =>
      Effect.sync(() => {
        mutations.push(`chmod:${path}`);
        const node = nodes.get(path);
        if (node !== undefined) nodes.set(path, { ...node, mode });
      }),
  };
};

const testGroupPasswd = ["root:x:0:0:root:/root:/bin/bash", "ada:x:1000:1000:Ada:/home/ada:/bin/bash"].join(
  "\n",
);
const testGroupDatabase = ["root:x:0:", "ada:x:1000:", "users:x:100:"].join("\n");
const testPrivateGroupHost: PrivateGroupHost = {
  exists: () => false,
  run: () => undefined,
  readPasswd: () => testGroupPasswd,
  readGroup: () => testGroupDatabase,
};

const terminatedPidSet = (calls: ReadonlyArray<Call>): number[] =>
  [...new Set(calls.flatMap((call) => (call[0] === "terminate" ? [call[1]] : [])))].sort((a, b) => a - b);

const launchCount = (calls: ReadonlyArray<Call>): number =>
  calls.filter((call) => call[0] === "launch").length;

const expectRefusedMutation = (calls: ReadonlyArray<Call>) => {
  expect(terminatedPidSet(calls)).toEqual([]);
  expect(launchCount(calls)).toBe(0);
};

const expectPersistedPid = async (p: ReturnType<typeof paths>, pid: number) => {
  expect(await readFile(p.pidPath, "utf8")).toBe(String(pid));
};

const expectPersistedLaunchState = async (
  p: ReturnType<typeof paths>,
  pid: number,
  runtimeBundleVersion: string = TEST_INSTALLED_RUNTIME_VERSION,
) => {
  await expectPersistedPid(p, pid);
  expect(JSON.parse(await readFile(`${p.pidPath}.launch.json`, "utf8"))).toEqual({
    pid,
    env: canonicalEnv(p),
    runtimeBundleVersion,
  });
};

const writeLaunchState = (p: ReturnType<typeof paths>, pid: number, runtimeBundleVersion?: string) =>
  writeFile(
    `${p.pidPath}.launch.json`,
    JSON.stringify({
      pid,
      env: canonicalEnv(p),
      ...(runtimeBundleVersion === undefined ? {} : { runtimeBundleVersion }),
    }),
  );

describe("ensureRuntime", () => {
  test.each([
    {
      label: "running",
      inventory: [{ State: "running" }],
      expect: { kind: "refuse-known" as const, runningContainers: 1 },
    },
    {
      label: "paused",
      inventory: [{ State: "paused" }],
      expect: { kind: "refuse-known" as const, runningContainers: 1 },
    },
    {
      label: "mixed-running-paused-exited",
      inventory: [{ State: "running" }, { State: "paused" }, { State: "exited" }],
      expect: { kind: "refuse-known" as const, runningContainers: 2 },
    },
    {
      label: "list-failure",
      inventory: "fail" as const,
      expect: { kind: "refuse-unknown" as const },
    },
    {
      label: "exited",
      inventory: [{ State: "exited" }],
      expect: { kind: "relaunch" as const },
    },
  ])("private XDG transition with $label containers", async ({ inventory, expect: outcome }) => {
    const dir = await mkdtemp(join(tmpdir(), "lando-xdg-transition-"));
    try {
      const p = await installedPaths(dir);
      const calls: Call[] = [];
      await writeFile(p.pidPath, "4321");
      await writeFile(
        `${p.pidPath}.launch.json`,
        JSON.stringify({ pid: 4321, env: { ...canonicalEnv(p), XDG_RUNTIME_DIR: "/old/runtime" } }),
      );
      const result = await Effect.runPromise(
        ensureRuntime({
          ...p,
          platform: "linux",
          serviceRunner: serviceRunner(calls, true),
          podmanApi: {
            ...reachableApi(),
            request: () =>
              inventory === "fail"
                ? Effect.fail(unavailable())
                : Effect.succeed({ status: 200, body: JSON.stringify(inventory) }),
          },
        }).pipe(Effect.result),
      );
      if (outcome.kind === "relaunch") {
        expect(result._tag).toBe("Success");
        expect(terminatedPidSet(calls)).toEqual([4321]);
        expect(launchCount(calls)).toBe(1);
        await expectPersistedLaunchState(p, 9999);
        return;
      }
      expect(result._tag).toBe("Failure");
      expectRefusedMutation(calls);
      if (result._tag !== "Failure") return;
      expect(result.failure.remediation).toBe("Run `lando poweroff`, then rerun the command.");
      expect(result.failure.message).toContain("keeps");
      if (outcome.kind === "refuse-known") {
        expect(result.failure.details).toEqual({ runningContainers: outcome.runningContainers });
        expect(result.failure.message).toContain(`${outcome.runningContainers} containers`);
        expect(result.failure.message).toContain("still running or paused");
      } else {
        // Unknown inventory: describe the read failure; do not invent a known count.
        expect(result.failure.details).toBeUndefined();
        expect(result.failure.message).toContain("could not read the previous runtime's container inventory");
        expect(result.failure.message).not.toMatch(/\d+ containers/);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses to replace a live daemon from another private dir when its API is down", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-xdg-transition-"));
    try {
      const p = await installedPaths(dir);
      const calls: Call[] = [];
      await writeFile(p.pidPath, "4321");
      await writeFile(
        `${p.pidPath}.launch.json`,
        JSON.stringify({ pid: 4321, env: { ...canonicalEnv(p), XDG_RUNTIME_DIR: "/old/runtime" } }),
      );
      const result = await Effect.runPromise(
        ensureRuntime({
          ...p,
          platform: "linux",
          serviceRunner: serviceRunner(calls, true),
          podmanApi: {
            ...reachableApi(),
            ping: Effect.fail(unavailable()),
            request: () => Effect.fail(unavailable()),
          },
        }).pipe(Effect.result),
      );
      expect(result._tag).toBe("Failure");
      expectRefusedMutation(calls);
      if (result._tag === "Failure") {
        expect(result.failure.remediation).toBe("Run `lando poweroff`, then rerun the command.");
        expect(result.failure.details).toBeUndefined();
        expect(result.failure.message).toContain("could not read the previous runtime's container inventory");
        expect(result.failure.message).toContain("keeps");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a newly accepted private-group /run/user base still guards live containers from the old XDG dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-xdg-transition-preferred-"));
    try {
      const p = await installedPaths(dir);
      const calls: Call[] = [];
      const uid = 1000;
      const preferredBase = `/run/user/${uid}`;
      const passwd = ["root:x:0:0:root:/root:/bin/bash", `ada:x:${uid}:${uid}:Ada:/home/ada:/bin/bash`].join(
        "\n",
      );
      const group = ["root:x:0:", `ada:x:${uid}:`].join("\n");
      const accountHost: PrivateGroupHost = {
        exists: () => false,
        run: () => undefined,
        readPasswd: () => passwd,
        readGroup: () => group,
      };
      const fs: ManagedRuntimeDirFsSeam = {
        realpath: (path) => Effect.succeed(path),
        stat: (path) =>
          path === preferredBase
            ? Effect.succeed({ isDirectory: true, uid, gid: uid, mode: 0o40775 })
            : Effect.fail(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
        mkdir: () => Effect.void,
        chmod: () => Effect.void,
      };
      const resolved = Effect.runSync(
        resolveManagedRuntimeBase(dir, { fs, getuid: () => uid, env: {}, accountHost }),
      );
      const preferredPrivateDir = join(preferredBase, privateRuntimeDirName(dir));
      expect(resolved).toMatchObject({ base: preferredBase, privateRuntimeDir: preferredPrivateDir });

      const oldPrivateDir = join("/old/xdg", privateRuntimeDirName(dir));
      await writeFile(p.pidPath, "4321");
      await writeFile(
        `${p.pidPath}.launch.json`,
        JSON.stringify({ pid: 4321, env: { ...canonicalEnv(p), XDG_RUNTIME_DIR: oldPrivateDir } }),
      );
      const result = await Effect.runPromise(
        ensureRuntime({
          ...p,
          privateRuntimeDir: resolved.privateRuntimeDir,
          platform: "linux",
          serviceRunner: serviceRunner(calls, true),
          podmanApi: {
            ...reachableApi(),
            request: () => Effect.succeed({ status: 200, body: JSON.stringify([{ State: "running" }]) }),
          },
        }).pipe(Effect.result),
      );

      expect(result._tag).toBe("Failure");
      expectRefusedMutation(calls);
      if (result._tag === "Failure") {
        expect(result.failure.remediation).toBe("Run `lando poweroff`, then rerun the command.");
        expect(result.failure.details).toEqual({ runningContainers: 1 });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("carried resolution survives changed base candidates through guard, spawn, and launch record", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-xdg-transition-carried-"));
    try {
      const uid = 1000;
      const xdgPath = "/xdg-a";
      const events: string[] = [];
      const fs = makeMutableRuntimeBaseFs({
        uid,
        xdgPath,
        events,
        initial: {
          runUser: { present: false, gid: uid, mode: 0o40775 },
          xdg: { present: true, gid: uid, mode: 0o40700 },
        },
        next: {
          runUser: { present: true, gid: uid, mode: 0o40775 },
          xdg: { present: true, gid: uid, mode: 0o40700 },
        },
      });
      const p = await installedPaths(dir);
      const firstPrivateDir = join(xdgPath, privateRuntimeDirName(dir));
      const launchStatePath = `${p.pidPath}.launch.json`;
      await writeFile(p.pidPath, "4321");
      await writeFile(
        launchStatePath,
        JSON.stringify({ pid: 4321, env: { XDG_RUNTIME_DIR: firstPrivateDir } }),
      );
      const env = { XDG_RUNTIME_DIR: xdgPath, PATH: "/invocation/bin" };
      const spawnEnvs: Array<Readonly<Record<string, string | undefined>>> = [];
      const systemRunner = makeSystemPodmanServiceRunner(
        (_argv, options) => {
          spawnEnvs.push(options.env);
          return { pid: 4321 };
        },
        (runtimeDir, resolved) =>
          prepareManagedRuntimeDir(
            runtimeDir,
            { fs, getuid: () => uid, accountHost: testPrivateGroupHost, env },
            resolved,
          ),
        undefined,
        env,
      );
      const runner: PodmanServiceRunner = {
        launch: systemRunner.launch,
        isAlive: () => Effect.succeed(true),
        isServiceProcess: () => Effect.succeed(true),
        terminate: () => Effect.void,
      };

      const result = await Effect.runPromise(
        ensureRuntime({
          ...p,
          privateRuntimeDir: undefined,
          env,
          runtimeDirSeams: { fs, getuid: () => uid, accountHost: testPrivateGroupHost },
          platform: "linux",
          serviceRunner: runner,
          podmanApi: {
            ...unreachableApi(),
            request: () => Effect.succeed({ status: 200, body: JSON.stringify([{ State: "running" }]) }),
          },
          readinessPolicy: { maxAttempts: 1, delay: Duration.millis(0), timeout: Duration.millis(10) },
          withLaunchLock: (body) => Effect.sync(() => events.push("lock")).pipe(Effect.andThen(body)),
        }).pipe(Effect.result),
      );

      expect(result._tag).toBe("Failure");
      expect(fs.armed()).toBe(true);
      // Two resolution stats plus the base revalidation before preparation; no re-resolution.
      expect(fs.candidateStats()).toBe(3);
      expect(spawnEnvs).toHaveLength(1);
      expect(spawnEnvs[0]?.XDG_RUNTIME_DIR).toBe(firstPrivateDir);
      expect(spawnEnvs[0]?.PATH).toContain("/invocation/bin");
      expect(JSON.parse(await readFile(launchStatePath, "utf8")).env.XDG_RUNTIME_DIR).toBe(firstPrivateDir);
      expect(fs.mutations).toEqual([`mkdir:${firstPrivateDir}`, `chmod:${firstPrivateDir}`]);
      expect(events.slice(0, 4)).toEqual([
        "lock",
        `stat:/run/user/${uid}`,
        `stat:${xdgPath}`,
        `stat:${xdgPath}`,
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("absent resolution fails closed with its carried candidates when base candidates later become usable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-xdg-transition-absent-"));
    try {
      const uid = 1000;
      const xdgPath = "/xdg-a";
      const events: string[] = [];
      const fs = makeMutableRuntimeBaseFs({
        uid,
        xdgPath,
        events,
        initial: {
          runUser: { present: true, gid: 100, mode: 0o40775 },
          xdg: { present: true, gid: 100, mode: 0o41777 },
        },
        next: {
          runUser: { present: true, gid: uid, mode: 0o40775 },
          xdg: { present: true, gid: uid, mode: 0o40700 },
        },
      });
      const p = await installedPaths(dir);
      const env = { XDG_RUNTIME_DIR: xdgPath };
      const spawnCalls: string[] = [];
      const systemRunner = makeSystemPodmanServiceRunner(
        (argv) => {
          spawnCalls.push(...argv);
          return { pid: 4321 };
        },
        (runtimeDir, resolved) =>
          prepareManagedRuntimeDir(
            runtimeDir,
            { fs, getuid: () => uid, accountHost: testPrivateGroupHost, env },
            resolved,
          ),
        undefined,
        env,
      );
      const result = await Effect.runPromise(
        ensureRuntime({
          ...p,
          privateRuntimeDir: undefined,
          env,
          runtimeDirSeams: { fs, getuid: () => uid, accountHost: testPrivateGroupHost },
          platform: "linux",
          serviceRunner: systemRunner,
          podmanApi: unreachableApi(),
          withLaunchLock: (body) => Effect.sync(() => events.push("lock")).pipe(Effect.andThen(body)),
        }).pipe(Effect.result),
      );

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toMatchObject({
          _tag: "ProviderUnavailableError",
          details: {
            prerequisite: "xdg-runtime-dir",
            candidates: [
              { path: `/run/user/${uid}`, reason: "shared-group-writable", mode: "0775" },
              { path: xdgPath, reason: "world-writable", mode: "1777" },
            ],
          },
        });
        expect(result.failure.remediation).toContain(`chmod g-w '/run/user/${uid}'`);
        expect(result.failure.remediation).toContain(`chmod o-w '${xdgPath}'`);
      }
      expect(events).toEqual(["lock", `stat:/run/user/${uid}`, `stat:${xdgPath}`]);
      expect(fs.armed()).toBe(true);
      expect(fs.candidateStats()).toBe(2);
      expect(fs.mutations).toEqual([]);
      expect(spawnCalls).toEqual([]);
      expect(existsSync(p.pidPath)).toBe(false);
      expect(
        Effect.runSync(
          resolveManagedRuntimeBase(dir, {
            fs,
            getuid: () => uid,
            env,
            accountHost: testPrivateGroupHost,
          }),
        ),
      ).toMatchObject({
        privateRuntimeDir: join(`/run/user/${uid}`, privateRuntimeDirName(dir)),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([107, 108, "multibyte"] as const)(
    "checks managed socket UTF-8 bytes before launching: %p",
    async (size) => {
      const dir = await mkdtemp(join(tmpdir(), "lando-socket-limit-"));
      try {
        const calls: Call[] = [];
        const p = {
          ...(await installedPaths(dir)),
          socketPath: size === "multibyte" ? `/${"é".repeat(54)}` : `/${"a".repeat(size - 1)}`,
        };
        const result = await Effect.runPromise(
          ensureRuntime({
            ...p,
            platform: "linux",
            podmanApi: apiReachableAfterLaunch(calls),
            serviceRunner: serviceRunner(calls, false),
          }).pipe(Effect.result),
        );
        if (size === 107) {
          expect(result._tag).toBe("Success");
          expect(terminatedPidSet(calls)).toEqual([]);
          expect(launchCount(calls)).toBe(1);
          await expectPersistedPid(p, 9999);
        } else {
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") {
            expect(maxDataRootBytes).toBe(83);
            expect(result.failure.details).toEqual({
              socketPath: p.socketPath,
              bytes: size === "multibyte" ? 109 : 108,
              limit: MANAGED_SOCKET_PATH_MAX_BYTES,
              maxDataRootBytes,
            });
            expect(result.failure.remediation).toContain("LANDO_USER_DATA_ROOT");
          }
          expectRefusedMutation(calls);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test.each([
    { label: "question-mark", segment: "bad?root", expected: ["?"] },
    { label: "colon", segment: "bad:root", expected: [":"] },
    { label: "newline", segment: "bad\nroot", expected: ["LF"] },
  ])(
    "rejects Linux managed data root containing $label before lock or launch with zero disk writes",
    async ({ segment, expected }) => {
      const root = await mkdtemp(join(tmpdir(), "lando-ensure-bad-char-"));
      const dataRoot = join(root, segment);
      const runtimeRoot = join(dataRoot, "runtime");
      const privateRuntimeDir = join(root, "private");
      let locks = 0;
      let pings = 0;
      try {
        const p = paths(runtimeRoot);
        const result = await Effect.runPromise(
          ensureRuntime({
            ...p,
            platform: "linux",
            privateRuntimeDir,
            podmanApi: {
              info: Effect.die("must not call info for invalid socket path"),
              ping: Effect.sync(() => {
                pings += 1;
              }),
            },
            serviceRunner: throwingLaunchRunner(),
            withLaunchLock: (body) =>
              Effect.sync(() => {
                locks += 1;
              }).pipe(Effect.andThen(body)),
          }).pipe(Effect.result),
        );

        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure).toBeInstanceOf(ProviderUnavailableError);
          expect(result.failure.providerId).toBe("lando");
          expect(result.failure.operation).toBe("setup");
          expect(result.failure.remediation).toContain("LANDO_USER_DATA_ROOT");
          expect(result.failure.details).toEqual({
            socketPath: p.socketPath,
            invalidCharacters: expected,
          });
        }
        expect(locks).toBe(0);
        expect(pings).toBe(0);
        expect(await readdir(root)).toEqual([]);
        expect(existsSync(dataRoot)).toBe(false);
        expect(existsSync(privateRuntimeDir)).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.each([true, false])(
    "an early child exit reports a redacted log and rootless classification (uidmap: %s)",
    async (hasUidmapTools) => {
      const dir = await mkdtemp(join(tmpdir(), "lando-early-exit-"));
      const oldSecret = process.env.LANDO_TEST_SECRET_TOKEN;
      process.env.LANDO_TEST_SECRET_TOKEN = "early-exit-secret";
      try {
        const p = await installedPaths(dir);
        const calls: Call[] = [];
        let pings = 0;
        const error = await Effect.runPromise(
          ensureRuntime({
            ...p,
            platform: "linux",
            rootlessProbes: { probe: () => ({ ...allPrereqs(), hasUidmapTools }) },
            serviceRunner: {
              ...serviceRunnerWritingLog(calls, "unknown flag: --root early-exit-secret\n"),
              waitForExit: () => Effect.succeed(125),
            },
            podmanApi: {
              info: Effect.succeed({}),
              ping: Effect.suspend(() => {
                pings += 1;
                return pings === 1 ? Effect.fail(unavailable()) : Effect.never;
              }),
            },
          }).pipe(Effect.flip),
        );
        expect(error.details).toMatchObject({
          exitCode: 125,
          logPath: podmanServiceLogPath(p.socketPath),
        });
        expect(JSON.stringify(error.details)).toContain("unknown flag: --root");
        expect(JSON.stringify(error.details)).not.toContain("early-exit-secret");
        if (!hasUidmapTools) expect(error.details).toMatchObject({ prerequisite: "uidmap-tools" });
        expect(error.remediation).toContain(podmanServiceLogPath(p.socketPath));
        expect(pings).toBe(2);
      } finally {
        if (oldSecret === undefined) Reflect.deleteProperty(process.env, "LANDO_TEST_SECRET_TOKEN");
        else process.env.LANDO_TEST_SECRET_TOKEN = oldSecret;
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test("an early child exit carries rejected runtime base candidates for xdg-runtime-dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-early-exit-xdg-"));
    try {
      const p = await installedPaths(dir);
      const calls: Call[] = [];
      const rejected = [{ path: "/run/user/1000", reason: "shared-group-writable", mode: "0775" }] as const;
      const error = await Effect.runPromise(
        ensureRuntime({
          ...p,
          platform: "linux",
          rootlessProbes: {
            probe: () => ({
              ...allPrereqs(),
              xdgRuntimeDir: { privateRuntimeDir: undefined, base: undefined, rejected },
            }),
          },
          serviceRunner: {
            ...serviceRunnerWritingLog(calls, "podman failed\n"),
            waitForExit: () => Effect.succeed(125),
          },
          podmanApi: {
            info: Effect.succeed({}),
            ping: Effect.fail(unavailable()),
          },
        }).pipe(Effect.flip),
      );

      expect(error.details).toMatchObject({
        exitCode: 125,
        prerequisite: "xdg-runtime-dir",
        candidates: rejected,
      });
      expect(error.remediation).toContain("chmod g-w '/run/user/1000'");
      expect(error.remediation).not.toContain("mode 0700");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("persisted launch identity contains only overlay and ignores changed host locale", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-launch-overlay-"));
    const oldLang = process.env.LANG;
    try {
      const p = paths(dir);
      process.env.LANG = "en_US.UTF-8";
      const spec = buildPodmanServiceArgs(p);
      await Effect.runPromise(persistLaunchState(p.pidPath, 4321, spec));
      process.env.LANG = "fr_FR.UTF-8";
      expect(
        await Effect.runPromise(recordedLaunchMatchesSpec(p.pidPath, 4321, buildPodmanServiceArgs(p))),
      ).toBe(true);
      const stored = JSON.parse(await readFile(`${p.pidPath}.launch.json`, "utf8"));
      expect(stored.env).toEqual(spec.env);
      expect(stored.env.LANG).toBeUndefined();
      expect(stored.env.XDG_RUNTIME_DIR).toBeDefined();
    } finally {
      if (oldLang === undefined) Reflect.deleteProperty(process.env, "LANG");
      else process.env.LANG = oldLang;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reachable socket with legacy managed argv stops service before relaunch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true, false, {
            findMatchingPids: [],
            findManagedPids: [8888],
          }),
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([8888]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reachable socket without owned argv match relaunches managed service", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true, false, { findMatchingPids: [], findManagedPids: [] }),
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reachable socket without matching pid metadata is restarted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true),
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reachable socket with matching pid metadata is reused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      await writeFile(p.pidPath, "4321");
      await writeLaunchState(p, 4321);

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true),
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(0);
      await expectPersistedPid(p, 4321);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reachable socket with matching argv but legacy two-key launch env metadata is restarted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      // Given: a live owned service predates the private XDG config root launch requirement.
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      await writeFile(p.pidPath, "4321");
      await writeFile(
        `${p.pidPath}.launch.json`,
        JSON.stringify({
          pid: 4321,
          env: {
            CONTAINERS_CONF: join(p.configDir, "containers.conf"),
            CONTAINERS_REGISTRIES_CONF: join(p.configDir, "registries.conf"),
          },
        }),
      );

      // When: ensureRuntime compares the legacy launch state with the current service spec.
      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true),
          ...p,
        }),
      );

      // Then: the legacy service is terminated and relaunched with the current managed env.
      expect(terminatedPidSet(calls)).toEqual([4321]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedLaunchState(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reachable socket with matching argv but missing launch env metadata is restarted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      // Given: an old owned service has only the legacy PID file, so its launch
      // env cannot prove the current CONTAINERS_CONF requirement was applied.
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      await writeFile(p.pidPath, "4321");

      // When: ensureRuntime sees the socket is already reachable.
      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true),
          ...p,
        }),
      );

      // Then: the old owned process is stopped and relaunched with the current spec.
      expect(terminatedPidSet(calls)).toEqual([4321]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reachable socket with matching argv and launch env metadata is reused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      // Given: the recorded owned service launch state includes the required env.
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      await writeFile(p.pidPath, "4321");
      await writeLaunchState(p, 4321);

      // When: ensureRuntime sees the socket is already reachable.
      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true),
          ...p,
        }),
      );

      // Then: no stop/start is performed.
      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(0);
      await expectPersistedPid(p, 4321);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reachable socket is reused when only the host PATH suffix differs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-path-suffix-"));
    try {
      // Given: setup recorded PATH as runtime/bin plus one host suffix, and this
      // process would prepend a different host PATH (guide e2e vs setup shell).
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      const env = canonicalEnv(p) ?? {};
      const runtimeBin = env.PATH?.split(delimiter)[0];
      if (runtimeBin === undefined) throw new Error("expected managed PATH");
      await writeFile(p.pidPath, "4321");
      await writeFile(
        `${p.pidPath}.launch.json`,
        JSON.stringify({
          pid: 4321,
          env: { ...env, PATH: `${runtimeBin}${delimiter}/usr/bin` },
        }),
      );

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true),
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(0);
      await expectPersistedPid(p, 4321);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("setup restarts a healthy service launched from an older runtime bundle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-bundle-upgrade-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      await writeFile(p.pidPath, "4321");
      await writeLaunchState(p, 4321, "1.0.0");

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true),
          runtimeBundleVersion: "2.0.0",
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([4321]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedLaunchState(p, 9999, "2.0.0");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a runtime without the healthcheck scheduler keeps its running service's launch identity", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-pre-scheduler-"));
    try {
      // Given: runtime 0.1.8 is installed and its owned service runs with the launch env it got.
      const calls: Call[] = [];
      const p = paths(dir);
      const runtimeBinDir = join(dir, "bin");
      await installLinuxRuntimeFixture(runtimeBinDir, "0.1.8");
      await writeFile(p.pidPath, "4321");
      await writeLaunchState(p, 4321);

      // When: an ordinary command ensures the runtime.
      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true),
          runtimeBinDir,
          ...p,
        }),
      );

      // Then: the service is reused, and nothing opts it into healthcheck scheduling.
      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(0);
      expect(await readFile(join(p.configDir, "containers.conf"), "utf8")).not.toContain(
        "healthcheck_events",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a scheduler-bearing runtime launches its service opted in and records the installed version", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-scheduler-"));
    try {
      const calls: Call[] = [];
      const p = paths(dir);
      const runtimeBinDir = join(dir, "bin");
      await installLinuxRuntimeFixture(runtimeBinDir, "0.1.9");

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: apiReachableAfterLaunch(calls),
          serviceRunner: serviceRunner(calls, true),
          runtimeBinDir,
          ...p,
        }),
      );

      expect(launchCount(calls)).toBe(1);
      const record = JSON.parse(await readFile(`${p.pidPath}.launch.json`, "utf8"));
      expect(record).toMatchObject({ pid: 9999, runtimeBundleVersion: "0.1.9" });
      expect(record.env.PODMAN_SERVICE_HEALTHCHECKS).toBe("1");
      expect(record.env.DISABLE_HC_SYSTEMD).toBe("true");
      expect(await readFile(join(p.configDir, "containers.conf"), "utf8")).toContain(
        "healthcheck_events = false\n",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reachable socket with live pid file but non-service process and no argv match does not terminate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      await writeFile(p.pidPath, "4321");

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true, false, { findMatchingPids: [], findManagedPids: [] }),
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reachable socket with mismatched pid metadata stops live service before relaunch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      await writeFile(p.pidPath, "4321");

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner(calls, true, false, {
            findMatchingPids: [7777],
            findManagedPids: [],
          }),
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([7777]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("absent socket (no pid file) launches with canonical argv and writes pid", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: apiReachableAfterLaunch(calls),
          serviceRunner: serviceRunner(calls, true),
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("terminates a just-spawned service when launch metadata persistence fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-metadata-fail-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      const metadataError = new ProviderUnavailableError({
        providerId: "lando",
        operation: "setup",
        message: "simulated metadata write failure",
        remediation: "Install or start the `lando` provider and confirm it can perform `setup`.",
      });

      const exit = await Effect.runPromiseExit(
        ensureRuntime({
          platform: "linux",
          podmanApi: unreachableApi(),
          serviceRunner: serviceRunner(calls, true),
          recordLaunch: () => Effect.fail(metadataError),
          readinessPolicy: fastReadinessPolicy,
          ...p,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(terminatedPidSet(calls)).toEqual([9999]);
      expect(launchCount(calls)).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("unreachable socket with a live stale pid reaps then relaunches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      await writeFile(p.pidPath, "4321");
      await writeFile(p.socketPath, "stale socket placeholder");
      // Launched under the current private runtime dir, so replacing it is ordinary recovery.
      await writeLaunchState(p, 4321);

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: apiReachableAfterLaunch(calls),
          serviceRunner: serviceRunner(calls, true),
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([4321]);
      expect(launchCount(calls)).toBe(1);
      await expectMissingFile(p.socketPath);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("stale pid that is already dead is not terminated but still relaunches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      await writeFile(p.pidPath, "4321");

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: apiReachableAfterLaunch(calls),
          serviceRunner: serviceRunner(calls, false),
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("live stale pid is not terminated when it no longer matches the runtime service", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      await writeFile(p.pidPath, "4321");

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: apiReachableAfterLaunch(calls),
          serviceRunner: serviceRunner(calls, true, false),
          ...p,
        }),
      );

      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("launch failure classified as rootless prerequisite surfaces RootlessPrerequisiteError", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const launchError = new RuntimeLaunchError(
        "boom",
        { stderr: "newuidmap: command not found" },
        "newuidmap: command not found",
      );
      const p = await installedPaths(dir);
      const exit = await Effect.runPromiseExit(
        ensureRuntime({
          platform: "linux",
          podmanApi: unreachableApi(),
          serviceRunner: failingLaunchRunner(launchError),
          rootlessProbes: {
            probe: () => ({
              subidConfigured: false,
              subidRangeSufficient: false,
              subidRangesDisjoint: false,
              hasUidmapTools: true,
              cgroupsV2Delegated: true,
              xdgRuntimeDir: {
                privateRuntimeDir: "/run/user/1000/lando-test",
                base: "/run/user/1000",
                rejected: [],
              },
            }),
          },
          ...p,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(RootlessPrerequisiteError);
          const rootlessError = failure.value as RootlessPrerequisiteError;
          expect(rootlessError.prerequisite).toBe("subid");
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("launch failure classified as missing runtime base carries rejected candidates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-xdg-"));
    try {
      const dirs = await installedPaths(dir);
      const rejected = [{ path: "/run/user/1000", reason: "world-writable", mode: "1777" }] as const;
      const launchError = new RuntimeLaunchError("boom", { stderr: "podman failed" }, "podman failed");
      const exit = await Effect.runPromiseExit(
        ensureRuntime({
          platform: "linux",
          podmanApi: unreachableApi(),
          serviceRunner: failingLaunchRunner(launchError),
          rootlessProbes: {
            probe: () => ({
              ...allPrereqs(),
              xdgRuntimeDir: { privateRuntimeDir: undefined, base: undefined, rejected },
            }),
          },
          ...dirs,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(RootlessPrerequisiteError);
          const rootlessError = failure.value as RootlessPrerequisiteError;
          expect(rootlessError.prerequisite).toBe("xdg-runtime-dir");
          expect(rootlessError.details).toMatchObject({
            prerequisite: "xdg-runtime-dir",
            candidates: rejected,
          });
          expect(rootlessError.remediation).toContain("chmod o-w '/run/user/1000'");
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("resolves the private runtime dir from the invocation env, matching rootless preflight", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-env-"));
    try {
      const p = await installedPaths(dir);
      const injectedBase = "/injected-xdg-runtime";
      const uid = 1000;
      const fs: ManagedRuntimeDirFsSeam = {
        realpath: (path) => Effect.succeed(path),
        stat: (path) =>
          path === injectedBase
            ? Effect.succeed({ isDirectory: true, uid, gid: uid, mode: 0o40700 })
            : Effect.fail(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
        mkdir: () => Effect.void,
        chmod: () => Effect.void,
      };
      const launchedSpecs: Array<{ readonly env?: Readonly<Record<string, string>> }> = [];
      const result = await Effect.runPromise(
        ensureRuntime({
          ...p,
          privateRuntimeDir: undefined,
          env: { XDG_RUNTIME_DIR: injectedBase },
          runtimeDirSeams: { fs, getuid: () => uid },
          platform: "linux",
          serviceRunner: {
            ...serviceRunner([], true),
            launch: (spec) =>
              Effect.sync(() => {
                launchedSpecs.push(spec);
                return 9999;
              }),
          },
          podmanApi: unreachableApi(),
          readinessPolicy: { maxAttempts: 1, delay: Duration.millis(0), timeout: Duration.millis(10) },
        }).pipe(Effect.result),
      );

      expect(result._tag).toBe("Failure");
      expect(launchedSpecs[0]?.env?.XDG_RUNTIME_DIR).toBe(join(injectedBase, privateRuntimeDirName(dir)));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("carries the synchronous rootless preflight resolution into launch without resolving twice", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-carried-probe-"));
    try {
      const p = await installedPaths(dir);
      const selected = "/probe/selected/lando-0123456789abcdef";
      let probeCalls = 0;
      const launchedSpecs: Array<{ readonly env?: Readonly<Record<string, string>> }> = [];
      const result = await Effect.runPromise(
        ensureRuntime({
          ...p,
          privateRuntimeDir: undefined,
          platform: "linux",
          serviceRunner: {
            launch: (spec) =>
              Effect.sync(() => {
                launchedSpecs.push(spec);
                return 9999;
              }),
            isAlive: () => Effect.succeed(false),
            isServiceProcess: () => Effect.succeed(false),
            terminate: () => Effect.void,
          },
          podmanApi: reachableApi(),
          rootlessProbes: {
            probe: () => {
              probeCalls += 1;
              return {
                ...allPrereqs(),
                xdgRuntimeDir: { privateRuntimeDir: selected, base: "/probe/selected", rejected: [] },
              };
            },
          },
        }).pipe(Effect.result),
      );

      expect(result._tag).toBe("Success");
      expect(probeCalls).toBe(1);
      expect(launchedSpecs[0]?.env?.XDG_RUNTIME_DIR).toBe(selected);
      expect(JSON.parse(await readFile(`${p.pidPath}.launch.json`, "utf8")).env.XDG_RUNTIME_DIR).toBe(
        selected,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("launch failure with all prereqs satisfied surfaces the generic RuntimeLaunchError", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const launchError = new RuntimeLaunchError("boom", { stderr: "podman failed" }, "podman failed");
      const p = await installedPaths(dir);
      const exit = await Effect.runPromiseExit(
        ensureRuntime({
          platform: "linux",
          podmanApi: unreachableApi(),
          serviceRunner: failingLaunchRunner(launchError),
          rootlessProbes: { probe: allPrereqs },
          ...p,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(RuntimeLaunchError);
          expect(failure.value).not.toBeInstanceOf(RootlessPrerequisiteError);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("launch success still fails if the socket never becomes reachable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      const exit = await Effect.runPromiseExit(
        ensureRuntime({
          platform: "linux",
          podmanApi: unreachableApi(),
          serviceRunner: serviceRunner(calls, false),
          readinessPolicy: fastReadinessPolicy,
          ...p,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(1);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
          expect(failure.value.message).toContain("did not become reachable");
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("launch readiness probes ping without calling info", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      // Given: libpod info is unavailable, but cheap libpod ping succeeds after launch.
      const calls: Call[] = [];
      const apiCalls: string[] = [];
      const p = await installedPaths(dir);
      const podmanApi: PodmanApiClient = {
        info: Effect.sync(() => apiCalls.push("info")).pipe(Effect.andThen(Effect.fail(unavailable()))),
        ping: Effect.sync(() => {
          apiCalls.push("ping");
        }),
      };

      // When: ensuring a Linux runtime launches the managed service.
      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi,
          serviceRunner: serviceRunner(calls, false),
          readinessPolicy: fastReadinessPolicy,
          ...p,
        }),
      );

      // Then: readiness uses ping only and never invokes expensive info.
      expect(apiCalls).toEqual(["ping", "ping"]);
      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("launch success surfaces service log tail when the socket never becomes reachable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      // Given: a launched service writes startup failure evidence before the API probe times out.
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      const exit = await Effect.runPromiseExit(
        ensureRuntime({
          platform: "linux",
          podmanApi: unreachableApi(),
          serviceRunner: serviceRunnerWritingLog(calls, "podman died: missing helper\n"),
          readinessPolicy: fastReadinessPolicy,
          ...p,
        }),
      );

      // When/Then: the reachability failure carries the service log tail as stderr evidence.
      expect(Exit.isFailure(exit)).toBe(true);
      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(1);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
          expect(failure.value.message).toContain("did not become reachable");
          expect(failure.value.details).toMatchObject({ stderr: "podman died: missing helper\n" });
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("default readiness budget tolerates a slow cold start beyond the first ten probes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: Call[] = [];
      const p = await installedPaths(dir);
      const slow = apiReachableAfterAttempts(12);

      await Effect.runPromise(
        ensureRuntime({
          platform: "linux",
          podmanApi: slow.api,
          serviceRunner: serviceRunner(calls, false),
          ...p,
        }),
      );

      expect(slow.attempts()).toBeGreaterThan(10);
      expect(terminatedPidSet(calls)).toEqual([]);
      expect(launchCount(calls)).toBe(1);
      await expectPersistedPid(p, 9999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("darwin resolves the machine instead of launching a host service", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: string[] = [];
      const p = paths(dir);

      await Effect.runPromise(
        ensureRuntime({
          platform: "darwin",
          podmanApi: apiReachableAfterMachineAction(calls),
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner("missing", calls),
          ...p,
        }),
      );

      expect(calls).toEqual(["inspect", "create", "start"]);
      await expectMissingFile(p.pidPath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["darwin", "stopped"],
    ["win32", "stopped"],
    ["darwin", "missing"],
    ["win32", "missing"],
  ] as const)(
    "%s idle-only startup checks the original machine is still stopped, not missing (%s)",
    async (platform, status) => {
      const calls: string[] = [];
      const result = await Effect.runPromise(
        ensureRuntime({
          platform,
          arch: "arm64",
          podmanApi: apiReachableAfterMachineAction(calls),
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner(status, calls),
          ...paths("/unused"),
        }).pipe(Effect.provideService(IdleRuntimeGuard, Effect.succeed("idle")), Effect.result),
      );
      if (status === "stopped") {
        expect(calls).toEqual(["inspect", "start"]);
        expect(result._tag).toBe("Success");
      } else {
        expect(calls).toEqual(["inspect"]);
        expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderUnavailableError" } });
      }
    },
  );

  test.each(["linux", "darwin", "win32"] as const)(
    "%s rechecks idle evidence under the launch lock before starting a recording runtime",
    async (platform) => {
      const calls: string[] = [];
      const result = await Effect.runPromise(
        ensureRuntime({
          platform,
          arch: "arm64",
          podmanApi: unreachableApi(),
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner("stopped", calls),
          withLaunchLock: (body) => Effect.sync(() => calls.push("lock")).pipe(Effect.andThen(body)),
          ...paths("/unused"),
        }).pipe(
          Effect.provideService(
            IdleRuntimeGuard,
            Effect.sync(() => calls.push("check")).pipe(Effect.andThen(Effect.fail(unavailable()))),
          ),
          Effect.result,
        ),
      );
      expect(calls).toEqual(["lock", "check"]);
      expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "podman-api" } });
    },
  );

  test("darwin fails when the machine starts but the API socket stays unreachable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: string[] = [];
      const p = paths(dir);
      const exit = await Effect.runPromiseExit(
        ensureRuntime({
          platform: "darwin",
          podmanApi: unreachableApi(),
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner("missing", calls),
          readinessPolicy: fastReadinessPolicy,
          ...p,
        }),
      );

      expect(calls).toEqual(["inspect", "create", "start"]);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
          expect(failure.value.message).toContain("did not become reachable");
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fails closed on Intel macOS before any Podman machine step", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: string[] = [];
      const p = paths(dir);
      const exit = await Effect.runPromiseExit(
        ensureRuntime({
          platform: "darwin",
          arch: "x64",
          podmanApi: reachableApi(),
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner("missing", calls),
          ...p,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(IntelMacUnsupportedError);
          expect(failure.value._tag).toBe("ProviderUnavailableError");
          expect(failure.value.remediation).toContain("lando setup --provider=docker");
          expect(failure.value.remediation).toContain("LANDO_PROVIDER=docker");
        }
      }
      expect(calls).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("healthy macOS machine also skips the launch lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-mac-healthy-"));
    try {
      const calls: string[] = [];
      let locks = 0;
      await Effect.runPromise(
        ensureRuntime({
          platform: "darwin",
          podmanApi: reachableApi(),
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner("running", calls),
          withLaunchLock: <A, E>(_body: Effect.Effect<A, E>) =>
            Effect.sync(() => {
              locks += 1;
              throw new Error("healthy runtime must not wait for the launch lock");
            }) as Effect.Effect<A, E>,
          ...paths(dir),
        }),
      );
      expect(locks).toBe(0);
      expect(calls).toEqual(["inspect"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("linux helper repair runs inside the setup helpers phase, before launch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-helpers-"));
    try {
      // Given: nft is missing and its download fails.
      const phases: string[] = [];
      const record =
        (phase: string) =>
        (
          body: Effect.Effect<void, ProviderUnavailableError>,
        ): Effect.Effect<void, ProviderUnavailableError> =>
          body.pipe(Effect.onExit((exit) => Effect.sync(() => phases.push(`${phase}:${exit._tag}`))));
      const downloadFailure = new ProviderUnavailableError({
        providerId: "lando",
        operation: "setup",
        message:
          "Failed to download nftables_1.1.3-1_amd64.deb from https://deb.debian.org: connection reset",
        remediation: "Retry.",
      });
      // When
      const result = await Effect.runPromise(
        ensureRuntime({
          ...(await installedPaths(dir)),
          platform: "linux",
          arch: "x64",
          podmanApi: unreachableApi(),
          serviceRunner: throwingLaunchRunner(),
          nftProvision: {
            download: () => Effect.fail(downloadFailure),
            cacheDir: join(dir, "nft-downloads"),
            arch: "x64",
          },
          setupProgress: {
            helpers: record("helpers"),
            launch: record("launch"),
            readiness: record("readiness"),
          },
        }).pipe(Effect.result),
      );
      // Then: the failure is attributed to helpers and nothing launched.
      expect(result).toMatchObject({ _tag: "Failure", failure: downloadFailure });
      expect(phases).toEqual(["helpers:Failure"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("healthy Windows machine completes setup progress without taking the launch lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-progress-"));
    try {
      const phases: string[] = [];
      await Effect.runPromise(
        ensureRuntime({
          platform: "win32",
          podmanApi: reachableApi(),
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner("running", []),
          withLaunchLock: (body) =>
            Effect.sync(() => {
              phases.push("lock");
            }).pipe(Effect.andThen(body)),
          setupProgress: {
            helpers: (body) => body,
            launch: (body) =>
              Effect.sync(() => {
                phases.push("launch");
              }).pipe(Effect.andThen(body)),
            readiness: (body) =>
              Effect.sync(() => {
                phases.push("readiness");
              }).pipe(Effect.andThen(body)),
          },
          ...paths(dir),
        }),
      );
      expect(phases).toEqual(["launch", "readiness"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("concurrent Windows commands reuse a healthy runtime without acquiring the launch lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-concurrent-"));
    try {
      const calls: string[] = [];
      let locks = 0;
      let pings = 0;
      let infos = 0;
      const deps = {
        platform: "win32" as const,
        podmanApi: {
          ping: Effect.sync(() => {
            pings += 1;
          }),
          info: Effect.sync(() => {
            infos += 1;
            return {};
          }),
        },
        serviceRunner: throwingLaunchRunner(),
        machineRunner: machineRunner("running", calls),
        withLaunchLock: <A, E>(_body: Effect.Effect<A, E>) =>
          Effect.sync(() => {
            locks += 1;
            throw new Error("healthy runtime must not wait for the launch lock");
          }) as Effect.Effect<A, E>,
        ...paths(dir),
      };

      await Effect.runPromise(
        Effect.all(
          Array.from({ length: 6 }, () => ensureRuntime(deps)),
          {
            concurrency: "unbounded",
            discard: true,
          },
        ),
      );

      expect(locks).toBe(0);
      expect(pings).toBe(6);
      expect(infos).toBe(6);
      expect(calls).toEqual(Array(6).fill("inspect"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reachable Windows API does not bypass the lock for a stopped machine", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-stopped-"));
    try {
      const calls: string[] = [];
      let locks = 0;
      await Effect.runPromise(
        ensureRuntime({
          platform: "win32",
          podmanApi: reachableApi(),
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner("stopped", calls),
          withLaunchLock: (body) =>
            Effect.sync(() => {
              locks += 1;
            }).pipe(Effect.andThen(body)),
          ...paths(dir),
        }),
      );
      expect(locks).toBe(1);
      expect(calls).toEqual(["inspect", "inspect", "inspect", "start"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Windows cold repair holds the lock and verifies readiness after starting the machine", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-cold-"));
    try {
      const calls: string[] = [];
      let running = false;
      let insideLock = false;
      let locks = 0;
      const machine: PodmanMachineRunner = {
        ...machineRunner("stopped", calls),
        inspect: Effect.sync(() => {
          calls.push("inspect");
          return running ? "running" : "stopped";
        }),
        start: Effect.sync(() => {
          expect(insideLock).toBe(true);
          calls.push("start");
          running = true;
        }),
      };
      const api: PodmanApiClient = {
        ping: Effect.suspend(() => (running ? Effect.void : Effect.fail(unavailable()))),
        info: Effect.suspend(() => (running ? Effect.succeed({}) : Effect.fail(unavailable()))),
      };
      await Effect.runPromise(
        ensureRuntime({
          platform: "win32",
          podmanApi: api,
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machine,
          withLaunchLock: (body) =>
            Effect.acquireUseRelease(
              Effect.sync(() => {
                locks += 1;
                insideLock = true;
              }),
              () => body,
              () =>
                Effect.sync(() => {
                  insideLock = false;
                }),
            ),
          ...paths(dir),
        }),
      );
      expect(locks).toBe(1);
      expect(calls).toEqual(["inspect", "start"]);
      expect(running).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Windows rechecks health under the lock after another command repairs the runtime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-race-"));
    try {
      const calls: string[] = [];
      const phases: string[] = [];
      let running = false;
      let locks = 0;
      const api: PodmanApiClient = {
        ping: Effect.suspend(() => (running ? Effect.void : Effect.fail(unavailable()))),
        info: Effect.suspend(() => (running ? Effect.succeed({}) : Effect.fail(unavailable()))),
      };
      await Effect.runPromise(
        ensureRuntime({
          platform: "win32",
          podmanApi: api,
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner("running", calls),
          withLaunchLock: (body) =>
            Effect.sync(() => {
              locks += 1;
              running = true;
            }).pipe(Effect.andThen(body)),
          setupProgress: {
            helpers: (body) => body,
            launch: (body) =>
              Effect.sync(() => {
                phases.push("launch");
              }).pipe(Effect.andThen(body)),
            readiness: (body) =>
              Effect.sync(() => {
                phases.push("readiness");
              }).pipe(Effect.andThen(body)),
          },
          ...paths(dir),
        }),
      );
      expect(locks).toBe(1);
      expect(calls).toEqual(["inspect"]);
      expect(phases).toEqual(["launch", "readiness"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("win32 with a running machine is a no-op on the machine", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: string[] = [];
      const p = paths(dir);

      await Effect.runPromise(
        ensureRuntime({
          platform: "win32",
          podmanApi: reachableApi(),
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner("running", calls),
          ...p,
        }),
      );

      expect(calls).toEqual(["inspect"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("win32 readiness requires both API ping and info after machine start", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const calls: string[] = [];
      const apiCalls: string[] = [];
      const p = paths(dir);

      await Effect.runPromise(
        ensureRuntime({
          platform: "win32",
          podmanApi: {
            ping: Effect.sync(() => apiCalls.push("ping")),
            info: Effect.sync(() => {
              apiCalls.push("info");
              return {};
            }),
          },
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner("missing", calls),
          ...p,
        }),
      );

      expect(calls).toEqual(["inspect", "inspect", "inspect", "create", "start"]);
      expect(apiCalls).toEqual(["ping", "info", "ping", "info", "ping", "info"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("win32 readiness failure names the deterministic Podman pipe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-ensure-runtime-"));
    try {
      const exit = await Effect.runPromiseExit(
        ensureRuntime({
          platform: "win32",
          podmanApi: unreachableApi(),
          serviceRunner: throwingLaunchRunner(),
          machineRunner: machineRunner("running", []),
          readinessPolicy: fastReadinessPolicy,
          ...paths(dir),
          socketPath: "\\\\.\\pipe\\podman-lando",
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value.message).toContain("\\\\.\\pipe\\podman-lando");
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("linux ensureRuntime without an installed bundle fails immediately and writes zero runtime artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-ensure-uninstalled-"));
    const runtimeRoot = join(root, "runtime");
    const runtimeBinDir = join(runtimeRoot, "bin");
    const cacheDir = join(root, "cache");
    const privateRuntimeDir = join(root, "xdg", "lando-private");
    let downloads = 0;
    let generationWrites = 0;
    let admissions = 0;
    let pings = 0;
    let locked = false;
    let checkedUnderLock = false;
    try {
      const result = await Effect.runPromise(
        ensureRuntime({
          ...paths(runtimeRoot),
          platform: "linux",
          arch: "x64",
          privateRuntimeDir,
          runtimeBinDir,
          podmanApi: {
            info: Effect.die("must not call info when uninstalled"),
            ping: Effect.sync(() => {
              pings += 1;
            }),
          },
          serviceRunner: throwingLaunchRunner(),
          nftProvision: {
            cacheDir,
            arch: "x64",
            download: () =>
              Effect.sync(() => {
                downloads += 1;
              }).pipe(Effect.andThen(Effect.die("must not download nft when uninstalled"))),
          },
          catatonitProvision: {
            runtimeBinDir,
            arch: "x64",
          },
          generationStore: {
            get: Effect.succeed(null),
            set: () =>
              Effect.sync(() => {
                generationWrites += 1;
              }),
          },
          admit: Effect.sync(() => {
            admissions += 1;
          }),
          withLaunchLock: (body) =>
            Effect.acquireUseRelease(
              Effect.sync(() => {
                locked = true;
                checkedUnderLock = true;
              }),
              () => body,
              () =>
                Effect.sync(() => {
                  locked = false;
                }),
            ),
        }).pipe(Effect.result),
      );

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toBeInstanceOf(ProviderUnavailableError);
        expect(result.failure.providerId).toBe("lando");
        expect(result.failure.operation).toBe("setup");
        expect(result.failure.message).toBe("The managed runtime bundle is not installed.");
        expect(result.failure.remediation).toBe("Run `lando setup` to install the managed runtime.");
        expect(result.failure.details).toEqual({
          podmanBin: join(runtimeBinDir, "podman"),
          runtimeBinDir,
        });
      }
      expect(checkedUnderLock).toBe(true);
      expect(locked).toBe(false);
      expect(downloads).toBe(0);
      expect(generationWrites).toBe(0);
      expect(admissions).toBe(0);
      expect(pings).toBe(0);
      expect(await readdir(root)).toEqual([]);
      expect(existsSync(runtimeRoot)).toBe(false);
      expect(existsSync(cacheDir)).toBe(false);
      expect(existsSync(privateRuntimeDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("linux ensureRuntime rejects non-executable podman or missing version marker without mutating disk", async () => {
    for (const variant of ["non-executable", "missing-marker", "bare-podman-bin"] as const) {
      const root = await mkdtemp(join(tmpdir(), `lando-ensure-${variant}-`));
      const runtimeRoot = join(root, "runtime");
      const runtimeBinDir = join(runtimeRoot, "bin");
      const podmanBin = variant === "bare-podman-bin" ? "podman" : join(runtimeBinDir, "podman");
      try {
        if (variant === "non-executable") {
          await installLinuxRuntimeFixture(runtimeBinDir);
          await chmod(join(runtimeBinDir, "podman"), 0o644);
        } else if (variant === "missing-marker") {
          await mkdir(runtimeBinDir, { recursive: true, mode: 0o700 });
          await writeFile(join(runtimeBinDir, "podman"), "#!/bin/sh\n", "utf8");
          await chmod(join(runtimeBinDir, "podman"), 0o755);
        }
        const result = await Effect.runPromise(
          ensureRuntime({
            ...paths(runtimeRoot),
            platform: "linux",
            privateRuntimeDir: join(root, "private"),
            ...(variant === "bare-podman-bin" ? {} : { runtimeBinDir }),
            podmanBin,
            podmanApi: unreachableApi(),
            serviceRunner: throwingLaunchRunner(),
          }).pipe(Effect.result),
        );

        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure).toBeInstanceOf(ProviderUnavailableError);
          expect(result.failure.message).toBe("The managed runtime bundle is not installed.");
          expect(result.failure.remediation).toBe("Run `lando setup` to install the managed runtime.");
          expect(result.failure.details).toEqual(
            variant === "bare-podman-bin" ? { podmanBin } : { podmanBin, runtimeBinDir },
          );
        }
        expect(existsSync(join(runtimeRoot, "config"))).toBe(false);
        expect(existsSync(join(runtimeRoot, "run"))).toBe(false);
        expect(existsSync(join(root, "private"))).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  test("linux ensureRuntime fails closed when runtimeBinDir is unreadable (EACCES)", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const root = await mkdtemp(join(tmpdir(), "lando-ensure-eacces-"));
    const runtimeRoot = join(root, "runtime");
    const runtimeBinDir = join(runtimeRoot, "bin");
    try {
      await installLinuxRuntimeFixture(runtimeBinDir);
      await chmod(runtimeBinDir, 0o000);
      const result = await Effect.runPromise(
        ensureRuntime({
          ...paths(runtimeRoot),
          platform: "linux",
          privateRuntimeDir: join(root, "private"),
          runtimeBinDir,
          podmanApi: unreachableApi(),
          serviceRunner: throwingLaunchRunner(),
        }).pipe(Effect.result),
      );

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toBeInstanceOf(ProviderUnavailableError);
        expect(result.failure.providerId).toBe("lando");
        expect(result.failure.operation).toBe("setup");
        expect(result.failure.message).toBe("The managed runtime installation could not be inspected.");
        expect(result.failure.remediation).toBe(
          "Restore read access to the managed runtime files or rerun `lando setup`.",
        );
        expect(result.failure.details).toEqual({
          podmanBin: join(runtimeBinDir, "podman"),
          runtimeBinDir,
        });
      }
      expect(existsSync(join(runtimeRoot, "config"))).toBe(false);
    } finally {
      await chmod(runtimeBinDir, 0o700).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
});
