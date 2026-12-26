import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { LandofileParseError, SshError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  GlobalConfig,
  LandofileShape,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import {
  ConfigService,
  GlobalAppService,
  LandofileService,
  PathsService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry, makeTestSshService } from "@lando/sdk/test";
import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { type DoctorFinding, DoctorReportSchema } from "../../src/cli/commands/doctor-contract.ts";
import { makeDoctorReport } from "../../src/cli/commands/doctor-report.ts";
import { sshAgentPostureCheck } from "../../src/cli/commands/doctor-ssh-agent.ts";
import { subsystemDoctor } from "../../src/cli/commands/doctor-subsystems.ts";
import { globalAppForProvider } from "../_support/global-provider.ts";
import { globalPlanAt } from "../_support/global-teardown-harness.ts";
import { renderDoctorReportAsNdjson } from "./doctor-report-fixture";
import { DefaultSubsystemDoctorLayer } from "./doctor-subsystem-fixture.ts";

const testPaths = makeLandoPaths();
const runWithPaths = <A, E>(effect: Effect.Effect<A, E, PathsService>) =>
  Effect.runPromise(effect.pipe(Effect.provideService(PathsService, testPaths)));

const inputs = () => ({
  globalConfig: {},
  platform: "linux",
  env: {},
  discovery: { home: "/home/test", exists: async () => false },
  capabilities: { agentSocket: { delivery: "bind-directory" as const } },
  sshService: {
    ...makeTestSshService(),
    id: "sidecar",
    getAgentSocket: (appId: AppId) =>
      Effect.succeed({ appId, socketPath: AbsolutePath.make("/test/agent.sock") }),
  },
  probe: async () => ({ identities: 0 }),
});

const runningSidecar = {
  ...TestRuntimeProvider,
  exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
  inspect: () =>
    Effect.succeed({
      app: AppId.make("global"),
      service: ServiceName.make("ssh-agent"),
      providerId: ProviderId.make("lando"),
      status: "running" as const,
      publications: { status: "unknown" as const },
    }),
};
const root = AbsolutePath.make("/test/global");
const globalApp = {
  ...globalAppForProvider(ProviderId.make("lando")),
  paths: Effect.succeed({ root, distLandofile: root, userLandofile: root }),
};
const applied = globalPlanAt(root, {
  kind: "command",
  command: ["check-agent"],
  timeoutSeconds: 5,
  intervalSeconds: 1,
  retries: 1,
});
const sidecarRegistry = makeTestRuntimeProviderRegistry({
  resolveAppliedPlan: () => Effect.succeed(applied),
  list: Effect.succeed([ProviderId.make("lando")]),
  select: () => Effect.succeed(runningSidecar),
});

const posture = (check: Pick<DoctorFinding, "details">) => {
  const value = check.details;
  if (value === undefined || !("mode" in value)) throw new Error("expected SSH posture details");
  return value;
};

describe("SSH agent doctor posture", () => {
  test("Landofile sidecar false overrides global default in doctor", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "doctor-app",
      services: {},
      sshAgent: { mode: "host", socket: "/app/agent.sock" },
    });
    const upstreams: unknown[] = [];
    // When
    const check = await runWithPaths(
      sshAgentPostureCheck({
        ...inputs(),
        globalConfig: { sshAgent: { mode: "managed", socket: "/global/agent.sock" } },
        discovery: { home: "/home/test", exists: async () => true },
        probe: async (upstream) => {
          upstreams.push(upstream);
          return { identities: 0 };
        },
      }).pipe(
        Effect.provideService(
          LandofileService,
          LandofileService.of({ discover: Effect.succeed(literalLandofile(landofile, "/app")) }),
        ),
      ),
    );
    // Then
    expect(check).toMatchObject({
      status: "pass",
      details: { mode: "host", upstream: { source: "explicit" } },
    });
    expect(upstreams).toEqual([{ _tag: "unix", path: "/app/agent.sock", source: "explicit" }]);
  });

  test("doctor falls back to global intent when app resolution fails", async () => {
    // Given
    const failure = new LandofileParseError({
      message: "Invalid app file",
      filePath: "/app/.lando.yml",
      line: undefined,
      column: undefined,
      remediation: "Correct the YAML syntax in /app/.lando.yml.",
    });
    // When
    const check = await runWithPaths(
      sshAgentPostureCheck({
        ...inputs(),
        globalConfig: { sshAgent: { mode: "host" as const } },
      }).pipe(
        Effect.provideService(LandofileService, LandofileService.of({ discover: Effect.fail(failure) })),
      ),
    );
    // Then
    expect(check).toMatchObject({
      status: "warn",
      details: { mode: "host", upstream: { reachable: false } },
    });
  });

  test("reports managed mode with sidecar reachability", async () => {
    // Given
    const input = inputs();
    const upstreams: unknown[] = [];
    // When
    const check = await runWithPaths(
      sshAgentPostureCheck({
        ...input,
        probe: async (upstream) => {
          upstreams.push(upstream);
          return { identities: 0 };
        },
      }),
    );
    // Then
    expect(upstreams).toEqual([{ _tag: "unix", path: "/test/agent.sock" }]);
    expect(check).toMatchObject({
      status: "pass",
      details: {
        mode: "managed",
        upstream: { source: "managed", reachable: true, identities: 0 },
        delivery: "bind-directory",
      },
    });
  });

  test("reports host mode with the discovered upstream source and no secrets", async () => {
    // Given
    const input = {
      ...inputs(),
      globalConfig: { sshAgent: { mode: "host" as const } },
      env: { SSH_AUTH_SOCK: "/host/agent.sock", API_TOKEN: "private-value" },
      discovery: { home: "/home/test", exists: async () => true },
    };
    // When
    const check = await runWithPaths(sshAgentPostureCheck(input));
    // Then
    expect(check).toMatchObject({
      status: "pass",
      recovery: "manual",
      details: { mode: "host", upstream: { source: "env", reachable: true } },
    });
    expect(JSON.stringify(check)).not.toContain("private-value");
  });

  test("host doctor surfaces unavailable reason and socket path", async () => {
    // Given an explicit host socket that does not exist.
    const input = {
      ...inputs(),
      globalConfig: { sshAgent: { mode: "host" as const, socket: "/missing-agent.sock" } },
    };
    // When
    const check = await runWithPaths(sshAgentPostureCheck(input));
    // Then reason and path survive the doctor catch.
    expect(check).toMatchObject({
      status: "warn",
      context: { reason: "socket-missing", socketPath: "/missing-agent.sock" },
      details: {
        mode: "host",
        upstream: {
          source: "none",
          reachable: false,
          reason: "socket-missing",
          socketPath: "/missing-agent.sock",
        },
      },
    });
  });

  test("host doctor mentions a dangling SSH_AUTH_SOCK when another agent is picked", async () => {
    // Given a dangling env socket and a live 1Password agent.
    const root = await mkdtemp(join(tmpdir(), "doctor-ssh-dangling-"));
    const dangling = join(root, "gone.sock");
    const password = join(root, ".1password", "agent.sock");
    await mkdir(join(root, ".1password"));
    await symlink(join(root, "absent"), dangling);
    const server = createServer((socket) =>
      socket.once("data", () => socket.end(Buffer.from([0, 0, 0, 5, 12, 0, 0, 0, 0]))),
    );
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(password, resolve);
    });
    try {
      // When doctor inspects host mode.
      const check = await runWithPaths(
        sshAgentPostureCheck({
          ...inputs(),
          globalConfig: { sshAgent: { mode: "host" as const } },
          env: { SSH_AUTH_SOCK: dangling },
          discovery: { home: root },
        }),
      );
      // Then the selected agent is reported with a note about the dangling env socket.
      expect(check).toMatchObject({
        status: "pass",
        severity: "info",
        context: { danglingEnvSocket: dangling },
        details: {
          mode: "host",
          upstream: { source: "1password", reachable: true, danglingEnvSocket: dangling },
        },
      });
      expect(check.context.note).toContain("no longer exists");
      expect(check.context.note).toContain("1Password");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });

  test("host doctor dangling env without another agent names the reconnect fix", async () => {
    // Given a dangling SSH_AUTH_SOCK and no other host agent.
    const root = await mkdtemp(join(tmpdir(), "doctor-ssh-dangling-fix-"));
    const dangling = join(root, "gone.sock");
    await symlink(join(root, "absent"), dangling);
    try {
      // When doctor inspects host mode.
      const check = await runWithPaths(
        sshAgentPostureCheck({
          ...inputs(),
          globalConfig: { sshAgent: { mode: "host" as const } },
          env: { SSH_AUTH_SOCK: dangling },
          discovery: { home: root },
        }),
      );
      // Then the reconnect remediation is the host fix.
      expect(check).toMatchObject({
        status: "warn",
        details: {
          mode: "host",
          upstream: { reachable: false, reason: "env-socket-dangling", socketPath: dangling },
        },
      });
      expect(check.solutions[0]?.description).toContain("Open a new terminal");
      expect(check.solutions[0]?.description).toContain("no longer exists");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("host mode without an agent is degraded with remediation naming sshAgent.socket", async () => {
    // Given
    const input = { ...inputs(), globalConfig: { sshAgent: { mode: "host" as const } } };
    // When
    const check = await runWithPaths(sshAgentPostureCheck(input));
    // Then
    expect(check).toMatchObject({
      status: "warn",
      context: { state: "degraded" },
      details: { mode: "host", upstream: { source: "none", reachable: false } },
    });
    expect(check.solutions[0]?.description).toContain("sshAgent.socket");
    expect(check.solutions[0]?.description).toContain("SSH_AUTH_SOCK");
  });

  test("reports unreachable sidecar without exposing probe errors", async () => {
    // Given
    const input = {
      ...inputs(),
      probe: async () => {
        throw new Error("key material private-value");
      },
    };
    // When
    const check = await runWithPaths(sshAgentPostureCheck(input));
    // Then
    expect(check).toMatchObject({ status: "warn", details: { upstream: { reachable: false } } });
    expect(check.solutions[0]?.command).toBe("lando doctor --fix");
    expect(JSON.stringify(check)).not.toContain("private-value");
  });

  test("reports missing provider delivery as degraded even with a reachable agent", async () => {
    // Given
    const input = { ...inputs(), capabilities: {} };
    // When
    const check = await runWithPaths(sshAgentPostureCheck(input));
    // Then
    expect(check).toMatchObject({
      status: "warn",
      details: { delivery: "none", upstream: { reachable: true } },
    });
  });

  test("host fix never calls sidecar setup", async () => {
    // Given
    let calls = 0;
    const input = inputs();
    // When
    const check = await runWithPaths(
      sshAgentPostureCheck({
        ...input,
        globalConfig: { sshAgent: { mode: "host" as const } },
        fix: true,
        sshService: {
          ...input.sshService,
          setup: () =>
            Effect.sync(() => {
              calls++;
            }),
        },
      }),
    );
    // Then
    expect(calls).toBe(0);
    expect(check.context.fixOutcome).toBe("skipped-manual");
  });

  test("sidecar fix reports recovery only when the agent becomes reachable", async () => {
    // Given
    let ready = false;
    const input = inputs();
    // When
    const check = await runWithPaths(
      sshAgentPostureCheck({
        ...input,
        fix: true,
        sshService: {
          ...input.sshService,
          setup: () =>
            Effect.sync(() => {
              ready = true;
            }),
          getAgentSocket: () =>
            ready
              ? input.sshService.getAgentSocket(AppId.make("global"))
              : Effect.fail(
                  new SshError({
                    sshId: "sidecar",
                    message: "stopped",
                    remediation:
                      "Repair the `sidecar` SSH service (agent socket, plugin install, or sidecar), then re-run.",
                  }),
                ),
        },
      }).pipe(
        Effect.provideService(RuntimeProviderRegistry, sidecarRegistry),
        Effect.provideService(GlobalAppService, globalApp),
      ),
    );
    // Then
    expect(check).toMatchObject({
      status: "pass",
      context: { fixOutcome: "recovered", fixCommand: "ssh.setup" },
      details: { upstream: { reachable: true } },
    });
  });

  test("successful setup alone cannot mark an unreachable agent recovered", async () => {
    // Given
    const input = {
      ...inputs(),
      fix: true,
      probe: async () => {
        throw new Error("offline");
      },
    };
    // When
    const check = await runWithPaths(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(sshAgentPostureCheck(input));
        yield* TestClock.adjust("30 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide(TestClock.layer()),
        Effect.provideService(RuntimeProviderRegistry, sidecarRegistry),
        Effect.provideService(GlobalAppService, globalApp),
      ),
    );
    // Then
    expect(check.status).toBe("warn");
    expect(check.context.fixOutcome).toBe("failed");
    expect(check.context.fixError).toBe(
      "SSH agent forwarding remains degraded after setup. Last probe failure: offline",
    );
  });

  test.each([false, true])(
    "runtime-volume fix reports readiness detail when agent answers=%s",
    async (answers) => {
      // Given
      let started = false;
      let probes = 0;
      const input = inputs();
      const provider = {
        ...TestRuntimeProvider,
        id: ProviderId.make("lando"),
        inspect: () =>
          Effect.sync(() => ({
            app: AppId.make("global"),
            service: ServiceName.make("ssh-agent"),
            providerId: ProviderId.make("lando"),
            status: started ? ("running" as const) : ("exited" as const),
            publications: { status: "present" as const, bindings: [] },
          })),
        exec: () =>
          Effect.sync(() => ({ exitCode: ++probes < 3 || !answers ? 2 : 0, stdout: "", stderr: "" })),
      };
      // When
      const check = await runWithPaths(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            sshAgentPostureCheck({
              ...input,
              fix: true,
              sshService: {
                ...input.sshService,
                setup: () =>
                  Effect.sync(() => {
                    started = true;
                  }),
                getAgentSocket: (appId) =>
                  Effect.succeed({ appId, socketPath: "/missing.sock", runtimeVolume: "agent-volume" }),
              },
            }),
          );
          yield* TestClock.adjust("30 seconds");
          return yield* Fiber.join(fiber);
        }).pipe(
          Effect.provideService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              resolveAppliedPlan: () => Effect.succeed(applied),
              list: Effect.succeed([provider.id]),
              select: () => Effect.succeed(provider),
            }),
          ),
          Effect.provideService(GlobalAppService, globalApp),
          Effect.provide(TestClock.layer()),
        ),
      );
      // Then
      expect(check).toMatchObject({
        status: answers ? "pass" : "warn",
        context: { fixOutcome: answers ? "recovered" : "failed" },
        details: { delivery: "runtime-volume", upstream: { reachable: answers } },
      });
      if (!answers)
        expect(check.context.fixError).toContain(
          "Last probe failure: SSH readiness command exited with code 2",
        );
    },
  );

  test("sidecar fix reports the redacted setup failure cause", async () => {
    // Given an unreachable sidecar whose setup fails with a specific cause and secret.
    const input = inputs();
    const message = "SSH agent sidecar could not start: statfs /home/test/.ssh: no such file or directory";
    // When doctor attempts automatic repair.
    const check = await runWithPaths(
      sshAgentPostureCheck({
        ...input,
        fix: true,
        probe: async () => {
          throw new Error("offline");
        },
        sshService: {
          ...input.sshService,
          setup: () =>
            Effect.fail(
              new SshError({
                sshId: "sidecar",
                message: `${message} HTTP_PROXY_PASSWORD=super-secret`,
                remediation:
                  "Repair the `sidecar` SSH service (agent socket, plugin install, or sidecar), then re-run.",
              }),
            ),
        },
      }),
    );
    // Then repair remains failed and exposes the actionable cause without credentials.
    expect(check.status).toBe("warn");
    expect(check.context).toMatchObject({ fixOutcome: "failed", fixCommand: "ssh.setup", fixExitCode: "1" });
    expect(check.context.fixError).toContain(message);
    expect(check.context.fixError).toContain("[redacted]");
    expect(check.context.fixError).not.toContain("super-secret");
  });

  test("sidecar fix masks a bare environment secret value in the setup failure", async () => {
    // Given a setup failure that echoes the value of a secret-named environment variable.
    const input = inputs();
    const secret = "env-only-sidecar-token-7f3a";
    // When doctor attempts automatic repair with that environment.
    const check = await runWithPaths(
      sshAgentPostureCheck({
        ...input,
        fix: true,
        env: { LANDO_TEST_API_TOKEN: secret },
        probe: async () => {
          throw new Error("offline");
        },
        sshService: {
          ...input.sshService,
          setup: () =>
            Effect.fail(
              new SshError({
                sshId: "sidecar",
                message: `sidecar rejected credential ${secret}`,
                remediation:
                  "Repair the `sidecar` SSH service (agent socket, plugin install, or sidecar), then re-run.",
              }),
            ),
        },
      }),
    );
    // Then the reported repair error never carries the raw value.
    expect(check.context.fixError).toContain("sidecar rejected credential");
    expect(check.context.fixError).not.toContain(secret);
  });

  test("sidecar fix reports the final socket probe failure after setup succeeds", async () => {
    // Given a sidecar whose setup succeeds but whose agent socket still refuses connections.
    const input = inputs();
    const secret = "probe-socket-token-91c2";
    // When doctor attempts automatic repair.
    const check = await runWithPaths(
      sshAgentPostureCheck({
        ...input,
        fix: true,
        env: { LANDO_TEST_API_TOKEN: secret },
        probe: async () => {
          throw new Error(`connect ECONNREFUSED /test/agent.sock (${secret})`);
        },
      }),
    );
    // Then the repair failure names the probe's reason without the secret value.
    expect(check.context).toMatchObject({ fixOutcome: "failed", fixExitCode: "1" });
    expect(check.context.fixError).toContain("Last probe failure: connect ECONNREFUSED /test/agent.sock");
    expect(check.context.fixError).not.toContain(secret);
  });

  test("subsystem doctor reads global SSH config without requiring an app", async () => {
    // Given
    const input = inputs();
    const config = Schema.decodeUnknownSync(GlobalConfig)({
      sshAgent: { mode: "host", socket: "/missing" },
    });
    // When
    const report = await runWithPaths(
      subsystemDoctor({ sshAgent: { ...input, globalConfig: undefined } }).pipe(
        Effect.provideService(
          ConfigService,
          ConfigService.of({
            load: Effect.succeed(config),
            get: (key) => Effect.succeed(config[key]),
          }),
        ),
        Effect.provide(DefaultSubsystemDoctorLayer),
      ),
    );
    // Then
    expect(posture(report.checks.find((check) => check.name === "ssh") ?? {}).mode).toBe("host");
  });

  test("typed SSH details survive report encoding and NDJSON", async () => {
    // Given
    const check = await runWithPaths(
      sshAgentPostureCheck({
        ...inputs(),
        globalConfig: { sshAgent: { mode: "host" as const, socket: "/missing-agent.sock" } },
      }),
    );
    expect(posture(check).upstream).toMatchObject({
      reason: "socket-missing",
      socketPath: "/missing-agent.sock",
    });
    const report = makeDoctorReport({
      checks: [{ section: "subsystems", ...check }],
      skipped: [],
    });
    // When
    const encoded = Schema.encodeSync(DoctorReportSchema)(report);
    const ndjson = renderDoctorReportAsNdjson(report);
    // Then
    expect(encoded.checks[0]?.details).toEqual(check.details);
    expect(JSON.parse(ndjson.split("\n")[0] ?? "{}").payload.details).toEqual(check.details);
  });

  test("sidecar posture key identifies the managed agent", async () => {
    // Given / When
    const check = await runWithPaths(sshAgentPostureCheck(inputs()));
    // Then
    expect(posture(check).mode).toBe("managed");
    expect(check.context.securityPosture).toBe("sidecar-managed-keys");
  });

  test("host posture key identifies host signatures", async () => {
    // Given
    const input = {
      ...inputs(),
      globalConfig: { sshAgent: { mode: "host" as const } },
      discovery: { home: "/home/test", exists: async () => true },
    };
    // When
    const check = await runWithPaths(sshAgentPostureCheck(input));
    // Then
    expect(posture(check).mode).toBe("host");
    expect(check.context.securityPosture).toBe("host-signatures");
  });

  test("win32 guest-bridge posture key identifies the unauthenticated loopback relay", async () => {
    // Given
    const input = {
      ...inputs(),
      platform: "win32",
      globalConfig: { sshAgent: { mode: "host" as const } },
      capabilities: { agentSocket: { delivery: "guest-bridge" as const } },
      discovery: { home: "/home/test", exists: async () => false },
      probe: async () => {
        throw new Error("offline");
      },
    };
    // When
    const check = await runWithPaths(sshAgentPostureCheck(input));
    // Then
    expect(posture(check).mode).toBe("host");
    expect(check.context.securityPosture).toBe("host-win32-loopback");
  });
});

import { literalLandofile } from "../_support/value-contracts.ts";
