import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PodmanApiClient } from "@lando/container-runtime/engine-api";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeRuntimeProvider } from "@lando/provider-lando";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AppId } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { PodmanServiceRunner, PodmanServiceSpec } from "../src/podman-service-runner.ts";
import { probeRuntimeServiceStatus } from "../src/runtime-status.ts";

const unavailable = () =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation: "podman-api",
    message: "unreachable",
    remediation: "test remediation",
  });

const reachableApi = (): PodmanApiClient => ({ info: Effect.succeed({}), ping: Effect.succeed(undefined) });
const unreachableApi = (): PodmanApiClient => ({
  info: Effect.fail(unavailable()),
  ping: Effect.fail(unavailable()),
});

const spec = (dir: string): PodmanServiceSpec => ({
  command: join(dir, "bin", "podman"),
  args: ["system", "service", "--time=0", `unix://${join(dir, "run", "podman.sock")}`],
  socketPath: join(dir, "run", "podman.sock"),
});

const serviceRunner = (options: {
  readonly alivePids?: ReadonlySet<number>;
  readonly servicePids?: ReadonlySet<number>;
  readonly matchingPids?: ReadonlyArray<number>;
}): PodmanServiceRunner => ({
  launch: () => Effect.succeed(9999),
  isAlive: (pid) => Effect.succeed(options.alivePids?.has(pid) ?? false),
  isServiceProcess: (pid) => Effect.succeed(options.servicePids?.has(pid) ?? false),
  isDescendant: () => Effect.succeed(false),
  ...(options.matchingPids === undefined
    ? {}
    : {
        findMatchingServicePids: () => Effect.succeed(options.matchingPids ?? []),
      }),
  terminate: () => Effect.void,
});

describe("probeRuntimeServiceStatus", () => {
  test.each([true, undefined])(
    "does not report descendants or unreadable ancestry as orphans (%s)",
    async (descendant) => {
      const dir = await mkdtemp(join(tmpdir(), "lando-runtime-ancestry-"));
      try {
        const pidPath = join(dir, "podman.pid");
        await writeFile(pidPath, "1500");
        const status = await Effect.runPromise(
          probeRuntimeServiceStatus({
            podmanApi: reachableApi(),
            spec: spec(dir),
            pidPath,
            serviceRunner: {
              ...serviceRunner({
                alivePids: new Set([1500, 1512]),
                servicePids: new Set([1500]),
                matchingPids: [1500, 1512],
              }),
              isDescendant: () => Effect.succeed(descendant),
            },
          }),
        );
        expect(status.ownedServiceProcess).toBe(true);
        expect(status.orphanPids).toBeUndefined();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
  test("running/socketReachable=false when podmanApi.info fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-runtime-status-"));
    try {
      const status = await Effect.runPromise(
        probeRuntimeServiceStatus({
          podmanApi: unreachableApi(),
          serviceRunner: serviceRunner({}),
          spec: spec(dir),
          pidPath: join(dir, "podman.pid"),
        }),
      );

      expect(status.running).toBe(false);
      expect(status.socketReachable).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("running/socketReachable=true when info ok", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-runtime-status-"));
    try {
      const status = await Effect.runPromise(
        probeRuntimeServiceStatus({
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner({}),
          spec: spec(dir),
          pidPath: join(dir, "podman.pid"),
        }),
      );

      expect(status.running).toBe(true);
      expect(status.socketReachable).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("pid + ownedServiceProcess=true when info ok, pid file present and alive owned process", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-runtime-status-"));
    try {
      const pidPath = join(dir, "podman.pid");
      await writeFile(pidPath, "4321");

      const status = await Effect.runPromise(
        probeRuntimeServiceStatus({
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner({ alivePids: new Set([4321]), servicePids: new Set([4321]) }),
          spec: spec(dir),
          pidPath,
        }),
      );

      expect(status.pid).toBe(4321);
      expect(status.ownedServiceProcess).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ownedServiceProcess=false when pid alive but isServiceProcess false", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-runtime-status-"));
    try {
      const pidPath = join(dir, "podman.pid");
      await writeFile(pidPath, "4321");

      const status = await Effect.runPromise(
        probeRuntimeServiceStatus({
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner({ alivePids: new Set([4321]), servicePids: new Set() }),
          spec: spec(dir),
          pidPath,
        }),
      );

      expect(status.pid).toBe(4321);
      expect(status.ownedServiceProcess).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("orphanPids surfaced when findMatchingServicePids returns an alive pid different from owned pid", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-runtime-status-"));
    try {
      const pidPath = join(dir, "podman.pid");
      await writeFile(pidPath, "4321");

      const status = await Effect.runPromise(
        probeRuntimeServiceStatus({
          podmanApi: reachableApi(),
          serviceRunner: serviceRunner({
            alivePids: new Set([4321, 7777]),
            servicePids: new Set([4321]),
            matchingPids: [4321, 7777, 8888],
          }),
          spec: spec(dir),
          pidPath,
        }),
      );

      expect(status.orphanPids).toEqual([7777]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("socketReachable=false and no pid when podmanApi undefined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lando-runtime-status-"));
    try {
      const status = await Effect.runPromise(
        probeRuntimeServiceStatus({
          serviceRunner: serviceRunner({}),
          spec: spec(dir),
          pidPath: join(dir, "podman.pid"),
        }),
      );

      expect(status.running).toBe(false);
      expect(status.socketReachable).toBe(false);
      expect(status.pid).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("provider-lando runtime status", () => {
  test("secret read-back fails closed without launching an unreachable runtime", async () => {
    let starts = 0;
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        sanitizeAppliedPlan: stripHostProxyRunLando,
        platform: "linux",
        podmanApi: { ...reachableApi(), request: () => Effect.fail(unavailable()) },
        podmanService: {
          ...serviceRunner({}),
          launch: () =>
            Effect.sync(() => {
              starts += 1;
              return 9999;
            }),
        },
      }),
    );
    const result = await Effect.runPromise(
      Effect.result(provider.readContainerSecrets({ app: AppId.make("stopped-app") }, { services: ["web"] })),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderUnavailableError", operation: "readContainerSecrets" },
    });
    expect(starts).toBe(0);
  });
  test("getStatus returns narrow {state, message} shape matching reachability", async () => {
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        sanitizeAppliedPlan: stripHostProxyRunLando,
        podmanApi: reachableApi(),
        platform: "linux",
      }),
    );

    const status = await Effect.runPromise(provider.getStatus);

    expect(Object.keys(status).sort()).toEqual(["message", "state"]);
    expect(status.state).toBe("running");
    expect(status.message).toContain("runtime socket reachable");
  });

  test("getStatus reports only the current amd64 registration without declaring emulation", async () => {
    const host = { arch: "arm64", os: "linux", emulatedArchitectures: ["linux/amd64"] };
    let calls = 0;
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        sanitizeAppliedPlan: stripHostProxyRunLando,
        platform: "darwin",
        arch: "arm64",
        podmanApi: {
          ...reachableApi(),
          info: Effect.sync(() => {
            calls++;
            return { host };
          }),
        },
      }),
    );
    const initialCalls = calls;
    const ready = { state: "running", message: "runtime socket reachable" } as const;
    const registered = { ...ready, amd64Registration: "status-check" };
    expect(await Effect.runPromise(provider.getStatus)).toEqual(registered);
    host.emulatedArchitectures = [];
    expect(await Effect.runPromise(provider.getStatus)).toEqual(ready);
    expect(calls - initialCalls).toBe(2);
    expect(provider.capabilities.architectureEmulation).toBe(false);
  });

  test("teardownRuntimeService is a no-op when provider is not managing a runtime", async () => {
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        sanitizeAppliedPlan: stripHostProxyRunLando,
        podmanApi: reachableApi(),
        platform: "linux",
      }),
    );

    const result = await Effect.runPromise(provider.teardownRuntimeService);

    expect(result).toEqual({ terminated: false });
  });
});
