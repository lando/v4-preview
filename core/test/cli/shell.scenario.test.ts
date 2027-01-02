import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellApp } from "@lando/core/cli/operations";
import { ProviderUnavailableError, ShellRequiresTtyError } from "@lando/core/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type LandofileShape,
  PortablePath,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/core/schema";
import {
  AppPlanner,
  DeprecationService,
  LandofileService,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  SecretStore,
  type ShellInteractiveSpec,
  ShellRunner,
} from "@lando/core/services";
import { AGENT_CONTEXT_ENV_ALLOWLIST as AGENT_ENV_NAMES } from "@lando/engine/config/agent-env";
import { registerBuiltInContractDeprecations } from "@lando/engine/deprecation/built-in-contracts";
import * as DeprecationServiceLayer from "@lando/engine/deprecation/service";
import { containerHolding, outputRegisteredTestProvider } from "@lando/engine/testing/output-provider";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Cause, type Context, Effect, Exit, Layer, Stream } from "effect";
import { resolveBuiltInCommand } from "../../src/cli/built-in-command-registry.ts";
import { appShellSpec } from "../../src/cli/command-specs/app-exec.ts";
import { DEFAULT_SERVICE_LOGIN_SHELL, SESSION_NO_HISTORY_ENV } from "../../src/cli/service-login-shell.ts";
import { resolveTopLevelAliases } from "../../src/cli/spec/command-spec.ts";

import { withEnvVar } from "../_support/temp-cwd.ts";
import { emptyConfigServiceLayer } from "./agent-env-test-config.ts";
import { runSource } from "./subprocess-support.ts";

const providerId = ProviderId.make("lando");

const capabilities: ProviderCapabilities = {
  artifactBuild: false,
  artifactPull: false,
  buildSecrets: false,
  buildSsh: false,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "lando",
  hostReachability: "emulated",
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "proxy",
  routeProvider: false,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: false,
  composeSpec: "portable",
  providerExtensions: [],
};

const servicePlan = (name: "web"): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "node:22-alpine" },
    command: ["node", "server.js"],
  });

const web = servicePlan("web");

const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("shell-scenario"),
  name: "shell-scenario",
  slug: "shell-scenario",
  root: AbsolutePath.make("/tmp/shell-scenario"),
  provider: providerId,
  primaryService: web.name,
  services: { [web.name]: web },
});

const fakeProvider = (overrides: Partial<RuntimeProviderShape> = {}): RuntimeProviderShape => {
  const base: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: providerId,
    displayName: "Fake",
    version: "0.0.0",
    platform: "linux",
    capabilities,
    isAvailable: Effect.succeed(true),
    setup: () => Effect.void,
    getStatus: Effect.succeed({ state: "running" as const }),
    getVersions: Effect.succeed({ provider: "0.0.0" }),
    buildArtifact: () => Effect.die("not used"),
    pullArtifact: () => Effect.die("not used"),
    removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
    listArtifacts: () => Effect.succeed([]),
    apply: () => Effect.succeed({ changed: false }),
    restart: () => Effect.void,
    waitForExit: () => Effect.succeed({ exitCode: 0 }),
    exec: () => Effect.die("not used"),
    execStream: () => Effect.die("not used") as never,
    run: () => Effect.die("not used"),
    runStream: () => Effect.die("not used") as never,
    logs: () => Effect.die("not used") as never,
    inspect: () => Effect.die("not used"),
    list: () => Effect.succeed([]),
    snapshotVolume: () => Effect.die("not used"),
    removeVolumeSnapshot: () => Effect.die("not used"),
    restoreVolume: () => Effect.die("not used"),
    listVolumes: () => Effect.succeed([]),
    removeVolume: () => Effect.succeed({ outcome: "removed" as const }),
    copyToService: () => Effect.die("not used"),
    copyFromService: () => Effect.die("not used") as never,
    exportArtifact: () => Effect.die("not used") as never,
    importArtifact: () => Effect.die("not used"),
  };
  return Object.assign(base, overrides);
};

const shellRunnerLayer = (
  interactive: (spec: ShellInteractiveSpec) => Effect.Effect<{ readonly exitCode: number }, never> = () =>
    Effect.die("interactive not expected"),
  exec: Context.Service.Shape<typeof ShellRunner>["exec"] = () => Effect.die("exec not expected"),
) =>
  Layer.succeed(
    ShellRunner,
    ShellRunner.of({
      exec,
      run: () => Effect.die("not used"),
      runScript: () => Effect.die("not used"),
      interactive,
    }),
  );

const layer = (
  landofile: LandofileShape = { name: "shell-scenario" },
  provider: RuntimeProviderShape = fakeProvider(),
  shellRunner = shellRunnerLayer(),
) =>
  Layer.mergeAll(
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: "/tmp/shell-configured-data" })),
    Layer.succeed(
      LandofileService,
      LandofileService.of({ discover: Effect.succeed(literalLandofile(landofile, plan.root)) }),
    ),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plan)) })),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(outputRegisteredTestProvider(provider, plan)),
      }),
    ),
    shellRunner,
    Layer.succeed(
      SecretStore,
      SecretStore.of({
        id: "test",
        get: () => Effect.die("secret not expected"),
        has: () => Effect.succeed(false),
        list: Effect.succeed([]),
      }),
    ),
    emptyConfigServiceLayer,
  );

const layerWithPlan = (appPlan: AppPlan, provider: RuntimeProviderShape) =>
  Layer.mergeAll(
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: "/tmp/shell-configured-data" })),
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.succeed(literalLandofile({ name: "shell-scenario" }, appPlan.root)),
      }),
    ),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(appPlan)) })),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(outputRegisteredTestProvider(provider, appPlan)),
      }),
    ),
    shellRunnerLayer(),
    Layer.succeed(
      SecretStore,
      SecretStore.of({
        id: "test",
        get: () => Effect.die("secret not expected"),
        has: () => Effect.succeed(false),
        list: Effect.succeed([]),
      }),
    ),
    emptyConfigServiceLayer,
  );

const withHostEnv = async <A>(env: Record<string, string | undefined>, run: () => Promise<A>): Promise<A> => {
  const saved = new Map<string, string | undefined>();
  for (const key of AGENT_ENV_NAMES) saved.set(key, process.env[key]);
  try {
    for (const key of AGENT_ENV_NAMES) {
      const value = env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

describe("shellApp — shell modes", () => {
  test("service mode defaults to provider execStream for a requested service", async () => {
    const calls: Array<{ service: string; command: ReadonlyArray<string>; tty?: boolean; stdin?: string }> =
      [];
    let stdout = "";
    const provider = fakeProvider({
      execStream: (target, command) => {
        calls.push({
          service: String(target.service),
          command: command.command,
          ...(command.tty === undefined ? {} : { tty: command.tty }),
          ...(command.stdin === undefined ? {} : { stdin: command.stdin }),
        });
        return Stream.make(
          { kind: "stdout" as const, chunk: new TextEncoder().encode("inside\n") },
          { exitCode: 0 },
        );
      },
    });

    const result = await Effect.runPromise(
      shellApp({
        service: "web",
        io: {
          writeStdout: (chunk) => {
            stdout += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
          },
          writeStderr: () => {},
        },
      }).pipe(Effect.provide(layer(undefined, provider))),
    );

    expect(result.mode).toBe("service");
    expect(result.service).toBe("web");
    expect(result.exitCode).toBe(0);
    expect(result.cwd).toBe("/app");
    expect(stdout).toBe("inside\n");
    expect(calls).toEqual([
      { service: "web", command: DEFAULT_SERVICE_LOGIN_SHELL, tty: true, stdin: "inherit" },
    ]);
  });

  test("service mode refuses an app recorded on another engine before exec", async () => {
    const observed: string[] = [];
    const engine = (host: string) => ({ fingerprint: host, endpoint: `unix:///${host}/podman.sock` });
    const provider = fakeProvider({
      engineIdentity: engine("second"),
      execStream: () => {
        observed.push("execStream");
        return Effect.die("A foreign engine must not run a shell.") as never;
      },
    });
    const recorded = { ...currentTestPlan(plan), engineIdentity: engine("first") };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      readAppliedPlanStrict: () => Effect.succeed(recorded),
      select: () => Effect.succeed(outputRegisteredTestProvider(provider, plan)),
    });

    const error = await Effect.runPromise(
      Effect.flip(
        shellApp({
          service: "web",
          io: { writeStdout: () => {}, writeStderr: () => {} },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: "/tmp/shell-configured-data" })),
              Layer.succeed(
                LandofileService,
                LandofileService.of({
                  discover: Effect.succeed(literalLandofile({ name: "shell-scenario" }, plan.root)),
                }),
              ),
              Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plan)) })),
              Layer.succeed(RuntimeProviderRegistry, registry),
              shellRunnerLayer(),
              Layer.succeed(
                SecretStore,
                SecretStore.of({
                  id: "test",
                  get: () => Effect.die("secret not expected"),
                  has: () => Effect.succeed(false),
                  list: Effect.succeed([]),
                }),
              ),
              emptyConfigServiceLayer,
            ),
          ),
        ),
      ),
    );

    expect(error._tag).toBe("AppPlacementError");
    expect(error.message).toContain("unix:///first/podman.sock");
    expect(error.remediation).toContain("lando destroy --provider=lando --keep-data --yes");
    expect(observed).toEqual([]);
  });

  test("service mode respects an explicit shell override", async () => {
    const calls: Array<{ command: ReadonlyArray<string> }> = [];
    const provider = fakeProvider({
      execStream: (_target, command) => {
        calls.push({ command: command.command });
        return Stream.make({ exitCode: 0 });
      },
    });

    await Effect.runPromise(
      shellApp({
        service: "web",
        args: ["zsh", "-l"],
        io: { writeStdout: () => {}, writeStderr: () => {} },
      }).pipe(Effect.provide(layer(undefined, provider))),
    );

    expect(calls).toEqual([{ command: ["zsh", "-l"] }]);
  });

  test.each([undefined, "/work"])(
    "service mode reports the planned cwd unless overridden by %s",
    async (cwd) => {
      // Given: a service whose planned working directory follows a moved app mount.
      const movedPlan: AppPlan = makeAppPlanFixture({
        ...plan,
        services: {
          [web.name]: makeServicePlanFixture({ ...web, workingDirectory: PortablePath.make("/site/public") }),
        },
        primaryService: plan.primaryService,
      });
      let forwardedCwd: string | undefined;
      const provider = fakeProvider({
        execStream: (_target, command) => {
          forwardedCwd = command.cwd;
          return Stream.make({ exitCode: 0 });
        },
      });
      // When: the provider-backed service shell completes.
      const result = await Effect.runPromise(
        shellApp({
          service: "web",
          ...(cwd === undefined ? {} : { cwd }),
          io: { writeStdout: () => {}, writeStderr: () => {} },
        }).pipe(Effect.provide(layerWithPlan(movedPlan, provider))),
      );
      // Then: the result reports the effective cwd and explicit overrides reach the provider.
      expect(result.cwd).toBe(cwd ?? "/site/public");
      expect(forwardedCwd).toBe(cwd);
    },
  );

  test("service mode fails with an example when the requested service is unknown", async () => {
    const exit = await Effect.runPromiseExit(
      shellApp({
        service: "missing",
        io: { writeStdout: () => {}, writeStderr: () => {} },
      }).pipe(Effect.provide(layer())),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const flat = JSON.stringify(exit.cause);
    expect(flat).toContain("ToolingExecError");
    expect(flat).toContain("missing");
    expect(flat).toContain("Example: lando shell --service web");
  });

  test("service mode forwards present host agent markers into the service shell", async () => {
    let captured: Readonly<Record<string, string>> | undefined;
    const provider = fakeProvider({
      execStream: (_target, command) => {
        captured = command.env;
        return Stream.make({ exitCode: 0 as const });
      },
    });

    await withHostEnv({ CLAUDECODE: "1", OPENCODE: undefined, CI: "true", AGENT: undefined }, () =>
      Effect.runPromise(
        shellApp({
          service: "web",
          io: { writeStdout: () => {}, writeStderr: () => {} },
        }).pipe(Effect.provide(layer(undefined, provider))),
      ),
    );

    expect(captured).toEqual({ CLAUDECODE: "1", CI: "true" });
  });

  test("service mode lets explicit exec env win over a forwarded agent value", async () => {
    let captured: Readonly<Record<string, string>> | undefined;
    const provider = fakeProvider({
      execStream: (_target, command) => {
        captured = command.env;
        return Stream.make({ exitCode: 0 as const });
      },
    });

    await withHostEnv({ CI: "host", CLAUDECODE: "1", OPENCODE: undefined, AGENT: undefined }, () =>
      Effect.runPromise(
        shellApp({
          service: "web",
          env: { CI: "explicit" },
          io: { writeStdout: () => {}, writeStderr: () => {} },
        }).pipe(Effect.provide(layer(undefined, provider))),
      ),
    );

    expect(captured).toEqual({ CI: "explicit", CLAUDECODE: "1" });
  });

  test("service mode lets service env win over a forwarded agent value", async () => {
    const webWithEnv = { ...web, environment: { CI: "service" } };
    const appPlan = { ...plan, services: { [webWithEnv.name]: webWithEnv } };
    let captured: Readonly<Record<string, string>> | undefined;
    const provider = fakeProvider({
      execStream: (_target, command) => {
        captured = command.env;
        return Stream.make({ exitCode: 0 as const });
      },
    });

    await withHostEnv({ CI: "host", CLAUDECODE: "1", OPENCODE: undefined, AGENT: undefined }, () =>
      Effect.runPromise(
        shellApp({
          service: "web",
          io: { writeStdout: () => {}, writeStderr: () => {} },
        }).pipe(Effect.provide(layerWithPlan(appPlan, provider))),
      ),
    );

    expect(captured).toEqual({ CLAUDECODE: "1" });
  });

  test.each([
    { noHistory: undefined, serviceEnv: {}, env: {}, expected: undefined },
    { noHistory: false, serviceEnv: {}, env: {}, expected: undefined },
    { noHistory: true, serviceEnv: {}, env: {}, expected: "" },
    {
      noHistory: true,
      serviceEnv: Object.fromEntries(
        Object.keys(SESSION_NO_HISTORY_ENV).map((key) => [key, "/service/history"]),
      ),
      env: {},
      expected: "",
    },
    {
      noHistory: true,
      serviceEnv: { HISTFILE: "/home/node/service-history" },
      env: {
        ...Object.fromEntries(Object.keys(SESSION_NO_HISTORY_ENV).map((key) => [key, "/exec/history"])),
        KEEP: "value",
      },
      expected: "",
    },
  ])(
    "service mode applies the session history policy %j",
    async ({ noHistory, serviceEnv, env, expected }) => {
      const appPlan = { ...plan, services: { [web.name]: { ...web, environment: serviceEnv } } };
      const calls: Array<Readonly<Record<string, string>> | undefined> = [];
      const provider = fakeProvider({
        execStream: (_target, command) => {
          calls.push(command.env);
          return Stream.make({ exitCode: 0 });
        },
      });

      await Effect.runPromise(
        shellApp({
          service: "web",
          ...(noHistory === undefined ? {} : { noHistory }),
          env,
          io: { writeStdout: () => {}, writeStderr: () => {} },
        }).pipe(Effect.provide(layerWithPlan(appPlan, provider))),
      );

      expect(calls).toHaveLength(1);
      if (expected === undefined) {
        for (const key of Object.keys(SESSION_NO_HISTORY_ENV)) expect(calls[0] ?? {}).not.toHaveProperty(key);
      } else {
        expect(calls[0]).toMatchObject(SESSION_NO_HISTORY_ENV);
        if ("KEEP" in env) expect(calls[0]?.KEEP).toBe("value");
      }
    },
  );

  test("service mode preserves UTF-8 characters split across exec chunks", async () => {
    let stdout = "";
    const decoder = new TextDecoder();
    const provider = fakeProvider({
      execStream: () =>
        Stream.make(
          { kind: "stdout" as const, chunk: new Uint8Array([0x61, 0xe2]) },
          { kind: "stdout" as const, chunk: new Uint8Array([0x82, 0xac, 0x62]) },
          { exitCode: 0 },
        ),
    });

    await Effect.runPromise(
      shellApp({
        service: "web",
        io: {
          writeStdout: (chunk) => {
            stdout += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
          },
          writeStderr: () => {},
        },
      }).pipe(Effect.provide(layer(undefined, provider))),
    );

    expect(stdout).toBe("a€b");
  });

  test("service mode masks fresh provider values split across independent output streams", async () => {
    const secret = "fresh-shell-private-value";
    let stdout = "";
    let stderr = "";
    const provider = fakeProvider({
      readContainerSecrets: () => Effect.succeed(containerHolding([secret])),
      execStream: () =>
        Stream.fromIterable([
          { kind: "stdout" as const, chunk: new TextEncoder().encode(secret.slice(0, 7)) },
          { kind: "stderr" as const, chunk: new TextEncoder().encode(secret.slice(0, 9)) },
          { kind: "stdout" as const, chunk: new TextEncoder().encode(`${secret.slice(7)}!`) },
          { kind: "stderr" as const, chunk: new TextEncoder().encode(`${secret.slice(9)}?`) },
          { exitCode: 0 },
        ]),
    });
    const redaction = makeRedactionService();
    await Effect.runPromise(
      shellApp({
        service: "web",
        io: {
          writeStdout: (text) => {
            stdout += typeof text === "string" ? text : new TextDecoder().decode(text);
          },
          writeStderr: (text) => {
            stderr += typeof text === "string" ? text : new TextDecoder().decode(text);
          },
        },
      }).pipe(Effect.provide(layer(undefined, provider)), Effect.provideService(RedactionService, redaction)),
    );
    expect(stdout).toBe("[redacted]!");
    expect(stderr).toBe("[redacted]?");
  });

  test("service mode preserves invalid UTF-8 bytes while masking a secret split across chunks", async () => {
    // Given: binary output on both streams surrounding a provider secret split across frames.
    const secret = "binary-shell-private-value";
    const output = { stdout: [] as number[], stderr: [] as number[] };
    const encoder = new TextEncoder();
    const provider = fakeProvider({
      readContainerSecrets: () => Effect.succeed(containerHolding([secret])),
      execStream: () =>
        Stream.fromIterable([
          { kind: "stdout" as const, chunk: new Uint8Array([0xff, 0xc3, 0x28]) },
          { kind: "stdout" as const, chunk: encoder.encode(secret.slice(0, 8)) },
          { kind: "stderr" as const, chunk: new Uint8Array([0x80]) },
          { kind: "stderr" as const, chunk: encoder.encode(secret.slice(0, 5)) },
          { kind: "stdout" as const, chunk: encoder.encode(secret.slice(8)) },
          { kind: "stderr" as const, chunk: encoder.encode(secret.slice(5)) },
          { kind: "stdout" as const, chunk: new Uint8Array([0xe2]) },
          { kind: "stderr" as const, chunk: new Uint8Array([0xfe]) },
          { exitCode: 0 },
        ]),
    });
    const redaction = makeRedactionService();
    // When: the service shell streams and flushes both payload redactors.
    await Effect.runPromise(
      shellApp({
        service: "web",
        io: {
          writeStdout: (chunk) =>
            output.stdout.push(...(typeof chunk === "string" ? encoder.encode(chunk) : chunk)),
          writeStderr: (chunk) =>
            output.stderr.push(...(typeof chunk === "string" ? encoder.encode(chunk) : chunk)),
        },
      }).pipe(Effect.provide(layer(undefined, provider)), Effect.provideService(RedactionService, redaction)),
    );
    // Then: only the secret bytes change; invalid and incomplete UTF-8 survives exactly.
    expect(output.stdout).toEqual([0xff, 0xc3, 0x28, ...encoder.encode("[redacted]"), 0xe2]);
    expect(output.stderr).toEqual([0x80, ...encoder.encode("[redacted]"), 0xfe]);
  });

  test("service mode shows a prompt ending in a possible secret prefix after the hold", async () => {
    // Given a prompt whose last character starts a registered value, then
    // a quiet period while the shell waits for input.
    const secret = "dH-secret-value";
    let stdout = "";
    let stdoutAtCompletion = "";
    const encoder = new TextEncoder();
    const provider = fakeProvider({
      readContainerSecrets: () => Effect.succeed(containerHolding([secret])),
      execStream: () =>
        Stream.concat(
          Stream.make({ kind: "stdout" as const, chunk: encoder.encode("started") }),
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep("650 millis").pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    stdoutAtCompletion = stdout;
                  }),
                ),
                Effect.as({ kind: "stdout" as const, chunk: encoder.encode("H-secret-value\n") }),
              ),
            ),
            Stream.make({ exitCode: 0 }),
          ),
        ),
    });
    const redaction = makeRedactionService();

    await Effect.runPromise(
      shellApp({
        service: "web",
        io: {
          writeStdout: (chunk) => {
            stdout += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
          },
          writeStderr: () => {},
        },
      }).pipe(Effect.provide(layer(undefined, provider)), Effect.provideService(RedactionService, redaction)),
    );

    // The prompt read in full during the quiet period; the completion that
    // followed stayed masked.
    expect(stdoutAtCompletion).toBe("started");
    expect(stdout).toBe("started[redacted]\n");
  });

  test("service mode retries a prompt tail whose expiry write was refused", async () => {
    // Given the same prompt, but the terminal refuses the expired tail
    // once: the queued tail must retry during the quiet wait instead of
    // staying off-screen until the next output or flush.
    const secret = "dH-secret-value";
    let stdout = "";
    let stdoutAtCompletion = "";
    let refuseTail = true;
    const encoder = new TextEncoder();
    const provider = fakeProvider({
      readContainerSecrets: () => Effect.succeed(containerHolding([secret])),
      execStream: () =>
        Stream.concat(
          Stream.make({ kind: "stdout" as const, chunk: encoder.encode("started") }),
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep("1400 millis").pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    stdoutAtCompletion = stdout;
                  }),
                ),
                Effect.as({ kind: "stdout" as const, chunk: encoder.encode("H-secret-value\n") }),
              ),
            ),
            Stream.make({ exitCode: 0 }),
          ),
        ),
    });
    const redaction = makeRedactionService();

    await Effect.runPromise(
      shellApp({
        service: "web",
        io: {
          writeStdout: (chunk) => {
            const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
            if (refuseTail && text === "d") {
              refuseTail = false;
              throw new Error("terminal refused");
            }
            stdout += text;
          },
          writeStderr: () => {},
        },
      }).pipe(Effect.provide(layer(undefined, provider)), Effect.provideService(RedactionService, redaction)),
    );

    expect(stdoutAtCompletion).toBe("started");
    expect(stdout).toBe("started[redacted]\n");
  });

  test("service mode enables raw stdin for interactive TTY and restores it on exit", async () => {
    let raw = false;
    let paused = true;
    const rawModes: boolean[] = [];
    const provider = fakeProvider({
      execStream: () =>
        Stream.fromEffect(
          Effect.sync(() => {
            expect(raw).toBe(true);
            expect(paused).toBe(false);
            return { exitCode: 0 };
          }),
        ),
    });

    await Effect.runPromise(
      shellApp({
        service: "web",
        io: {
          writeStdout: () => {},
          writeStderr: () => {},
          stdin: (async function* () {})(),
          stdinIsTTY: () => true,
          stdinIsRaw: () => raw,
          stdinIsPaused: () => paused,
          setStdinRawMode: (nextRaw) => {
            rawModes.push(nextRaw);
            raw = nextRaw;
          },
          resumeStdin: () => {
            paused = false;
          },
          pauseStdin: () => {
            paused = true;
          },
        },
      }).pipe(Effect.provide(layer(undefined, provider))),
    );

    expect(raw).toBe(false);
    expect(paused).toBe(true);
    expect(rawModes).toEqual([true, false]);
  });

  test("service mode restores raw stdin when provider exec fails", async () => {
    let raw = false;
    const provider = fakeProvider({
      execStream: () =>
        Stream.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "execStream",
            message: "boom",
            remediation: "Install or start the `lando` provider and confirm it can perform `execStream`.",
          }),
        ),
    });

    const error = await Effect.runPromise(
      shellApp({
        service: "web",
        io: {
          writeStdout: () => {},
          writeStderr: () => {},
          stdin: (async function* () {})(),
          stdinIsTTY: () => true,
          stdinIsRaw: () => raw,
          setStdinRawMode: (nextRaw) => {
            raw = nextRaw;
          },
        },
      }).pipe(Effect.provide(layer(undefined, provider)), Effect.flip),
    );
    expect(String(error)).toContain("boom");

    expect(raw).toBe(false);
  });

  test.each([false, true])(
    "service shell flushes held output before provider release on output-only EOF, aborted=%s",
    async (aborted) => {
      const controller = new AbortController();
      const rawModes: boolean[] = [];
      const stdout: number[] = [];
      const payload = new TextEncoder().encode("held-prefix");
      let outputAtRelease: readonly number[] | undefined;
      const provider = fakeProvider({
        readContainerSecrets: () => Effect.succeed(containerHolding(["held-prefix-of-secret"])),
        execStream: () =>
          Stream.fromEffect(
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  outputAtRelease = [...stdout];
                }),
              );
              if (aborted) controller.abort();
              return { kind: "stdout" as const, chunk: payload };
            }),
          ),
      });

      const exit = await Effect.runPromiseExit(
        shellApp({
          service: "web",
          signal: controller.signal,
          io: {
            writeStdout: (chunk) =>
              stdout.push(...(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk)),
            writeStderr: () => {},
            stdin: (async function* () {})(),
            stdinIsTTY: () => true,
            setStdinRawMode: (raw) => {
              rawModes.push(raw);
            },
          },
        }).pipe(
          Effect.provide(layer(undefined, provider)),
          Effect.provideService(RedactionService, makeRedactionService()),
        ),
      );

      if (Exit.isSuccess(exit)) throw new TypeError("service shell completed without an exit");
      if (aborted) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      else
        expect(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)).toMatchObject([
          { _tag: "ServiceExecError", service: "web" },
        ]);
      expect(rawModes).toEqual([true, false]);
      expect(stdout).toEqual([...payload]);
      expect(outputAtRelease).toEqual([...payload]);
    },
  );

  test("defaults to host mode (no --service) and routes through ShellRunner.interactive", async () => {
    const specs: ShellInteractiveSpec[] = [];
    const result = await Effect.runPromise(
      shellApp({
        isInteractive: () => true,
      }).pipe(
        Effect.provide(
          layer(
            undefined,
            undefined,
            shellRunnerLayer((spec) => {
              specs.push(spec);
              return Effect.succeed({ exitCode: 0 });
            }),
          ),
        ),
      ),
    );

    expect(result.mode).toBe("host");
    expect(result.app).toBe("shell-scenario");
    expect(specs).toHaveLength(1);
    expect(specs[0]?.cwd).toBe("/tmp/shell-scenario");
    expect(specs[0]?.env?.LANDO_APP_NAME).toBe("shell-scenario");
    expect(specs[0]?.historyFile).toMatch(/[/\\]shell[/\\].+[/\\]history$/);
  });

  test("records --host deprecation use through the deprecation service", async () => {
    const summary = await Effect.runPromise(
      Effect.gen(function* () {
        const deprecations = yield* DeprecationService;
        yield* registerBuiltInContractDeprecations(deprecations);
        yield* shellApp({
          host: true,
          isInteractive: () => true,
        });
        return yield* deprecations.summary();
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer(
              undefined,
              undefined,
              shellRunnerLayer(() => Effect.succeed({ exitCode: 0 })),
            ),
            DeprecationServiceLayer.layer,
          ),
        ),
      ),
    );

    expect(summary).toHaveLength(1);
    expect(summary[0]?.kind).toBe("flag");
    expect(summary[0]?.id).toBe("app:shell --host");
    expect(summary[0]?.count).toBe(1);
  });

  test("--service <name> explicitly selects service mode", async () => {
    const calls: Array<{ service: string }> = [];
    const provider = fakeProvider({
      execStream: (target) => {
        calls.push({ service: String(target.service) });
        return Stream.make({ exitCode: 0 });
      },
    });

    const result = await Effect.runPromise(
      shellApp({
        service: "web",
        io: { writeStdout: () => {}, writeStderr: () => {} },
      }).pipe(Effect.provide(layer(undefined, provider))),
    );

    expect(result.mode).toBe("service");
    expect(result.service).toBe("web");
    expect(calls).toEqual([{ service: "web" }]);
  });

  test("service mode forwards AbortSignal and terminal dimensions to provider exec", async () => {
    const controller = new AbortController();
    controller.abort();
    const calls: Array<{ signal?: AbortSignal; terminalSize?: { columns: number; rows: number } }> = [];
    const provider = fakeProvider({
      execStream: (_target, command) => {
        calls.push({
          ...(command.signal === undefined ? {} : { signal: command.signal }),
          ...(command.terminalSize === undefined ? {} : { terminalSize: command.terminalSize }),
        });
        return Stream.make({ exitCode: 0 });
      },
    });

    await Effect.runPromise(
      shellApp({
        service: "web",
        signal: controller.signal,
        io: {
          writeStdout: () => {},
          writeStderr: () => {},
          terminalSize: () => ({ columns: 132, rows: 43 }),
        },
      }).pipe(Effect.provide(layer(undefined, provider))),
    );

    expect(calls[0]?.signal).toBe(controller.signal);
    expect(calls[0]?.terminalSize).toEqual({ columns: 132, rows: 43 });
  });

  test("service mode forwards terminal resize events after exec starts", async () => {
    let resizeListener: (() => void) | undefined;
    const observedResizeEvents: Array<{ columns: number; rows: number }> = [];
    const provider = fakeProvider({
      execStream: (_target, command) =>
        (command.terminalResize ?? Stream.empty).pipe(
          Stream.take(1),
          Stream.map((size) => {
            observedResizeEvents.push(size);
            return { exitCode: 0 };
          }),
        ),
    });

    await Effect.runPromise(
      shellApp({
        service: "web",
        io: {
          writeStdout: () => {},
          writeStderr: () => {},
          terminalSize: () => ({ columns: 101, rows: 33 }),
          onResize: (listener) => {
            resizeListener = listener;
            queueMicrotask(listener);
            return () => {
              resizeListener = undefined;
            };
          },
        },
      }).pipe(Effect.provide(layer(undefined, provider))),
    );

    expect(observedResizeEvents).toEqual([{ columns: 101, rows: 33 }]);
    expect(resizeListener).toBeUndefined();
  });

  const hostSpec = (options: Parameters<typeof shellApp>[0] = {}): Promise<ShellInteractiveSpec> =>
    Effect.runPromise(
      Effect.gen(function* () {
        let captured: ShellInteractiveSpec | undefined;
        yield* shellApp({ isInteractive: () => true, ...options }).pipe(
          Effect.provide(
            layer(
              undefined,
              undefined,
              shellRunnerLayer((spec) => {
                captured = spec;
                return Effect.succeed({ exitCode: 0 });
              }),
            ),
          ),
        );
        if (captured === undefined) throw new Error("interactive was not called");
        return captured;
      }),
    );

  test("host mode resolves cwd to the app root and propagates the exit code", async () => {
    const specs: ShellInteractiveSpec[] = [];
    const result = await Effect.runPromise(
      shellApp({ isInteractive: () => true }).pipe(
        Effect.provide(
          layer(
            undefined,
            undefined,
            shellRunnerLayer((spec) => {
              specs.push(spec);
              return Effect.succeed({ exitCode: 7 });
            }),
          ),
        ),
      ),
    );
    expect(result.mode).toBe("host");
    expect(result.exitCode).toBe(7);
    expect(specs[0]?.cwd).toBe("/tmp/shell-scenario");
    expect(result.shell).toBe("Bun.$");
    expect(specs[0]?.env?.LANDO_APP_NAME).toBe("shell-scenario");
    expect(specs[0]?.env?.LANDO_APP_ROOT).toBe("/tmp/shell-scenario");
  });

  test("custom cwd overrides the planned app root", async () => {
    const spec = await hostSpec({ cwd: "/tmp/other" });
    expect(spec.cwd).toBe("/tmp/other");
  });

  test.each([undefined, "caller-pwd", ""])(
    "host mode leaves inheritance to ShellRunner while preserving explicit PWD %j",
    async (pwd) => {
      // Given
      const env = { CALLER_VALUE: "kept", ...(pwd === undefined ? {} : { PWD: pwd }) };
      // When
      const spec = await withEnvVar("PWD", "/inherited-launch-directory", () =>
        hostSpec({ cwd: "/tmp/other", env }),
      );
      // Then
      expect(spec.cwd).toBe("/tmp/other");
      expect(spec.env?.PWD).toBe(pwd);
      expect(spec.env?.CALLER_VALUE).toBe("kept");
      expect(
        Object.keys(spec.env ?? {})
          .filter((key) => !key.startsWith("LANDO_") && key !== "LANDO")
          .sort(),
      ).toEqual(Object.keys(env).sort());
    },
  );

  test("reserved LANDO_* env wins over caller options.env", async () => {
    const spec = await hostSpec({
      env: {
        LANDO: "spoofed",
        LANDO_APP_NAME: "spoofed",
        LANDO_APP_ROOT: "/etc/spoof",
        LANDO_DEBUG: "spoofed",
        LANDO_HOST_IP: "203.0.113.1",
        LANDO_PROJECT: "spoofed",
        LANDO_PROJECT_MOUNT: "/etc/spoof",
        MY_CUSTOM: "kept",
      },
    });
    expect(spec.env?.LANDO).toBe("ON");
    expect(spec.env?.LANDO_APP_NAME).toBe("shell-scenario");
    expect(spec.env?.LANDO_APP_KIND).toBe("user");
    expect(spec.env?.LANDO_APP_ROOT).toBe("/tmp/shell-scenario");
    expect(spec.env?.LANDO_DEBUG).toBe(process.env.LANDO_DEBUG === "1" ? "1" : "");
    expect(spec.env?.LANDO_HOST_IP).toBe("127.0.0.1");
    expect(spec.env?.LANDO_HOST_OS).toBe(process.platform);
    expect(spec.env?.LANDO_PROJECT).toBe("shell-scenario");
    expect(spec.env?.LANDO_PROJECT_MOUNT).toBe("/tmp/shell-scenario");
    expect(spec.env?.MY_CUSTOM).toBe("kept");
  });

  test("default host mode persists history under a per-app HISTFILE path", async () => {
    const spec = await hostSpec();
    expect(spec.historyFile).toMatch(/[/\\]shell[/\\].+[/\\]history$/);
    expect(spec.historyFile).toStartWith("/tmp/shell-configured-data/");
    expect(spec.env?.HISTFILE).toBeUndefined();
  });

  test("--no-history disables host shell history for the session", async () => {
    const spec = await hostSpec({ noHistory: true });
    expect(spec.historyFile).toBeUndefined();
    expect(spec.env?.HISTFILE).toBeUndefined();
  });

  test("--no-interactive fails with ShellRequiresTtyError", async () => {
    const error = await Effect.runPromise(
      shellApp({ isInteractive: () => true, noInteractive: true }).pipe(Effect.provide(layer()), Effect.flip),
    );

    expect(error).toBeInstanceOf(ShellRequiresTtyError);
    expect((error as ShellRequiresTtyError).remediation).toContain("lando exec <service> -- <command>");
  });

  test("--no-interactive rejects service mode before provider execution", async () => {
    const error = await Effect.runPromise(
      shellApp({ service: "web", noInteractive: true }).pipe(Effect.provide(layer()), Effect.flip),
    );

    expect(error).toBeInstanceOf(ShellRequiresTtyError);
  });

  test("a non-TTY stdin/stdout fails with ShellRequiresTtyError pointing at lando exec", async () => {
    const error = await Effect.runPromise(
      shellApp({ isInteractive: () => false }).pipe(Effect.provide(layer()), Effect.flip),
    );
    expect(error).toBeInstanceOf(ShellRequiresTtyError);
    const ttyError = error as ShellRequiresTtyError;
    expect(ttyError.remediation).not.toContain("lando shell --no-interactive");
    expect(ttyError.remediation).toContain("lando exec <service> -- <command>");
    expect(ttyError.remediation).not.toContain("--interactive");
    expect(ttyError.remediation).not.toContain("--tty");
  });
});

describe("lando shell — CLI surface", () => {
  test("registers `shell` and `app:shell` as a top-level alias and native id", () => {
    expect(resolveTopLevelAliases(resolveBuiltInCommand("app:shell")?.meta ?? appShellSpec)).toContain(
      "shell",
    );
    expect(resolveTopLevelAliases(appShellSpec)).toContain("shell");
  });

  test("declares service, host, no-history, and no-interactive flags", () => {
    const flags = Object.keys(appShellSpec.flags ?? {});
    expect(flags).toContain("service");
    expect(flags).toContain("host");
    expect(flags).toContain("no-history");
    expect(flags).toContain("no-interactive");
  });

  test("is strict: bare positional service names are rejected, not silently ignored", () => {
    expect(appShellSpec.strict).toBe(true);
  });
});

describe("lando shell — CLI argv parsing", () => {
  const withTempApp = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-shell-argv-")));
    try {
      await writeFile(join(dir, ".lando.yml"), "name: shell-argv\n");
      return await run(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  const runCli = (args: ReadonlyArray<string>, cwd: string) => runSource({ root: cwd }, args);

  test("rejects a bare positional service name instead of silently opening a host shell", async () => {
    await withTempApp(async (dir) => {
      const result = await runCli(["app:shell", "web"], dir);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("Unexpected argument: web");
      expect(result.stderr).toContain("Example: lando shell [--service SERVICE]");
    });
  }, 30_000);

  test("rejects a positional after the top-level shell alias", async () => {
    await withTempApp(async (dir) => {
      const result = await runCli(["shell", "web"], dir);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("Unexpected argument: web");
      expect(result.stderr).toContain("Example: lando shell [--service SERVICE]");
    });
  }, 30_000);

  test("rejects --service followed by another flag instead of eating it as the value", async () => {
    await withTempApp(async (dir) => {
      const result = await runCli(["shell", "--service", "--no-history"], dir);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("--service has a malformed value.");
      expect(result.stderr).toContain("code: MalformedCliFlagValueError");
    });
  }, 30_000);

  test("rejects a bare --service with no value", async () => {
    await withTempApp(async (dir) => {
      const result = await runCli(["shell", "--service"], dir);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("--service has a malformed value.");
      expect(result.stderr).toContain("code: MalformedCliFlagValueError");
    });
  }, 30_000);
});

import { currentTestPlan, literalLandofile } from "../_support/value-contracts.ts";
