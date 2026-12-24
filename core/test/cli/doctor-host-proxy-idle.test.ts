import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect } from "effect";
import { hostProxyTransportDoctorChecks } from "../../src/cli/commands/doctor-host-proxy.ts";
import { HostProxyDoctorFileSystem } from "../../src/cli/commands/doctor-host-proxy-filesystem.ts";
import { diagnoseHostProxyWorker } from "../../src/cli/commands/doctor-host-proxy-worker.ts";

test.each([
  { idle: true, privateDirectory: true, status: "pass" },
  { idle: true, privateDirectory: false, status: "warn" },
  { idle: false, privateDirectory: true, status: "warn" },
])(
  "idle=$idle retains privacy=$privateDirectory while diagnosing host-proxy reachability",
  async ({ idle, privateDirectory, status }) => {
    const root = await mkdtemp(join(tmpdir(), "lando-doctor-worker-"));
    try {
      let inspections = 0;
      const result = await Effect.runPromise(
        diagnoseHostProxyWorker({
          current: false,
          runDir: root,
          scratchDir: root,
          maxProbeServices: 1,
          record: {
            appId: "test",
            transport: "unix-socket",
            socketPath: join(root, "absent.sock"),
            protocolVersion: 4,
            pid: process.pid,
            controlToken: "test-only",
          },
          doctor: {
            provider: TestRuntimeProvider,
            runtimeIdle: idle,
          },
        }).pipe(
          Effect.provideService(
            HostProxyDoctorFileSystem,
            HostProxyDoctorFileSystem.of({
              readRoot: () => Effect.die("not used"),
              socketMetadata: () => Effect.succeed(undefined),
              socketDirectoryPrivate: () =>
                Effect.sync(() => {
                  inspections += 1;
                  return privateDirectory;
                }),
            }),
          ),
        ),
      );
      expect(inspections).toBe(1);
      if (!("status" in result)) throw new Error("expected a privacy finding");
      expect(result.status).toBe(status);
      if (idle) {
        expect(result.name).toBe("host-proxy-privacy");
        expect(result.context.privateRunDirectory).toBe(String(privateDirectory));
        expect(result.context.reachability).toBe("skipped");
        expect(result.solutions).toHaveLength(privateDirectory ? 0 : 1);
      } else {
        expect(result.context.privateRunDirectory).toBe("true");
        expect(result.context.reachability).toBe("unreachable");
        expect(result.solutions).toHaveLength(1);
        expect(result.solutions[0]?.command).toBe("lando start");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("idle report exposes host privacy and separately skips reachability without contacting the worker", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-idle-privacy-"));
  const paths = makeLandoPaths({ userDataRoot: root, platform: "linux", env: {} });
  const runDir = join(paths.hostProxyRunRoot, "legacy-demo");
  try {
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(runDir, "worker.json"),
      JSON.stringify({
        appId: "legacy-demo",
        transport: "unix-socket",
        socketPath: join(runDir, "absent.sock"),
        shimPath: join(runDir, "lando"),
        protocolVersion: 1,
        startedAt: "2026-07-15T00:00:00.000Z",
        pid: process.pid,
        controlToken: "private-control",
      }),
    );
    const result = await Effect.runPromise(
      hostProxyTransportDoctorChecks({
        provider: TestRuntimeProvider,
        runtimeIdle: true,
        sourceEnv: {},
      }).pipe(Effect.provide(HostProxyDoctorFileSystem.layer), Effect.provideService(PathsService, paths)),
    );
    expect(
      result.checks.filter(
        (check) => check.name.startsWith("host-proxy-") && check.name !== "host-proxy-allowlist",
      ),
    ).toMatchObject([
      {
        name: "host-proxy-privacy",
        subject: "legacy-demo",
        status: "pass",
        context: { privateRunDirectory: "true", reachability: "skipped" },
      },
    ]);
    expect(result.skipped).toEqual([
      {
        check: "host-proxy-transport:legacy-demo",
        reason: "Provider test is idle; host-proxy reachability was not probed.",
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  {
    label: "bridged guest-socket",
    record: {
      appId: "bridged",
      transport: "unix-socket" as const,
      socketPath: "/guest/run/host-proxy.sock",
      url: "http://127.0.0.1:49152",
      protocolVersion: 4,
      pid: process.pid,
      controlToken: "test-only",
    },
  },
  {
    label: "tcp-host-gateway",
    record: {
      appId: "tcp",
      transport: "tcp-host-gateway" as const,
      url: "http://127.0.0.1:49152",
      protocolVersion: 4,
      pid: process.pid,
      controlToken: "test-only",
    },
  },
])("idle $label worker still gets host run-directory privacy inspection", async ({ record }) => {
  const root = await mkdtemp(join(tmpdir(), "lando-doctor-bridged-"));
  try {
    const inspected: string[] = [];
    const result = await Effect.runPromise(
      diagnoseHostProxyWorker({
        current: false,
        runDir: root,
        scratchDir: root,
        maxProbeServices: 1,
        record,
        doctor: { provider: TestRuntimeProvider, runtimeIdle: true },
      }).pipe(
        Effect.provideService(
          HostProxyDoctorFileSystem,
          HostProxyDoctorFileSystem.of({
            readRoot: () => Effect.die("not used"),
            socketMetadata: () => Effect.die("guest socket must not be stat'ed"),
            socketDirectoryPrivate: (socketPath) =>
              Effect.sync(() => {
                inspected.push(socketPath);
                return false;
              }),
          }),
        ),
      ),
    );
    expect(inspected).toHaveLength(1);
    expect(inspected[0]?.startsWith(root)).toBe(true);
    if (!("status" in result)) throw new Error("expected a privacy finding");
    expect(result.name).toBe("host-proxy-privacy");
    expect(result.status).toBe("warn");
    expect(result.context.privateRunDirectory).toBe("false");
    expect(result.context.reachability).toBe("skipped");
    expect(result.solutions).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
