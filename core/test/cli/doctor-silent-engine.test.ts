import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigService, PathsService, RuntimeProviderRegistry } from "@lando/core/services";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { makeLandoPaths } from "@lando/paths";
import { makeRuntimeProvider as makeDocker } from "@lando/provider-docker";
import { makeRuntimeProvider as makeManaged } from "@lando/provider-lando";
import { makeRuntimeProvider as makePodman } from "@lando/provider-podman";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { GlobalConfig } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import type { DoctorOptions } from "../../src/cli/commands/doctor-options";
import { doctorSections, runtimeSection } from "../../src/cli/commands/doctor-sections";
import { collectRuntimeDoctor } from "./doctor-report-fixture";

/** The registry reports only selection errors, and these engines never answer, so capabilities cannot fail. */
const unavailableOnly = <A, E>(provider: Effect.Effect<A, E>) =>
  provider.pipe(
    Effect.catch((error) =>
      error instanceof ProviderUnavailableError ? Effect.fail(error) : Effect.die(error),
    ),
  );

type Select = (socket: string) => Effect.Effect<RuntimeProviderShape, ProviderUnavailableError>;

const docker: Select = (socket) =>
  unavailableOnly(makeDocker({ platform: "linux", dockerHost: `unix://${socket}`, env: {} }));
const podman: Select = (socket) =>
  unavailableOnly(makePodman({ platform: "linux", socketPath: socket, env: {} }));
const managed =
  (platform: "linux" | "darwin"): Select =>
  (socket) =>
    unavailableOnly(
      makeManaged({
        platform,
        arch: "arm64",
        providerSocketPath: socket,
        runtimeBinDir: "/opt/lando/bin",
        sanitizeAppliedPlan: (plan) => plan,
        env: {},
      }),
    );

const onSocket = async <A>(server: Server, use: (socket: string) => Promise<A>): Promise<A> => {
  const root = await mkdtemp(join(tmpdir(), "doctor-silent-"));
  const socket = join(root, "engine.sock");
  try {
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    return await use(socket);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
};

/** The provider section, then a section that also needs the engine, against an engine at `socket`. */
const diagnose = async (
  providerId: string,
  select: Select,
  socket: string,
  env: DoctorOptions["env"] = {},
) => {
  const config = Schema.decodeUnknownSync(GlobalConfig)({ defaultProviderId: providerId });
  const options: DoctorOptions = { env, platform: "linux" };
  const sections = doctorSections({ options, sourceEnv: env, budgetMs: 10_000, redact: (value) => value });
  let laterMs = Number.NaN;
  const later = runtimeSection({
    id: "subsystems",
    run: Effect.gen(function* () {
      const started = performance.now();
      // Podman also honors DOCKER_HOST, so a Podman client can reach the socket Docker was silent on.
      for (const reach of [select, podman])
        yield* reach(socket).pipe(
          Effect.flatMap(({ getStatus }) => getStatus),
          Effect.exit,
        );
      laterMs = performance.now() - started;
      return { checks: [] };
    }),
  });
  const report = await Effect.runPromise(
    collectRuntimeDoctor(options, [...sections.filter(({ id }) => id === "provider"), later]).pipe(
      Effect.provide(
        Layer.mergeAll(
          PluginRegistryLayer.layer,
          Layer.succeed(
            ConfigService,
            ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
          ),
          Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", env: {} })),
          Layer.succeed(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({ select: () => select(socket) }),
          ),
        ),
      ),
    ),
  );
  return { failed: report.checks.filter(({ status }) => status === "fail"), laterMs };
};

const silentServer = (seen: string[]) =>
  createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (data) => seen.push(data.toString().split(" HTTP")[0] ?? ""));
  });

const restart = (engine: string) =>
  `Check that ${engine} is running, and restart it if it is stuck. Then run \`lando doctor\` and try again.`;

test.each([
  ["docker", docker, {}, "Docker did not answer within 5 seconds.", restart("Docker")],
  [
    "podman",
    podman,
    { LANDO_DOCTOR_SECTION_BUDGET_MS: "4000" },
    "Podman did not answer within 2 seconds.",
    restart("Podman"),
  ],
  [
    "lando",
    managed("linux"),
    { LANDO_DOCTOR_SECTION_BUDGET_MS: "4000" },
    "Podman did not answer within 2 seconds.",
    "Run `lando setup` to restart the Lando runtime, then try again. If setup can't stop the stuck runtime, restart your computer first.",
  ],
  [
    "lando",
    managed("darwin"),
    { LANDO_DOCTOR_SECTION_BUDGET_MS: "4000" },
    "Podman did not answer within 2 seconds.",
    "Stop the Lando runtime's virtual machine with `/opt/lando/bin/podman machine stop lando`, then run `lando setup` to start it again. If the machine won't stop, restart your computer first.",
  ],
] as const)(
  "names a silent engine once and does not hold up later sections (%s)",
  async (providerId, select, env, message, advice) => {
    const seen: string[] = [];
    const { failed, laterMs } = await onSocket(silentServer(seen), (socket) =>
      diagnose(providerId, select, socket, env),
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      section: "provider",
      name: "selected-provider",
      severity: "error",
      context: { message },
      solutions: [{ kind: "manual", description: advice }],
    });
    expect(seen).toEqual(["GET /_ping"]);
    expect(laterMs).toBeLessThan(1000);
  },
  15_000,
);

test("an engine that closes the ping keeps the unreachable report", async () => {
  const { failed } = await onSocket(
    createServer((socket) => socket.destroy()),
    (socket) => diagnose("podman", podman, socket),
  );
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatchObject({ section: "provider", name: "selected-provider" });
  expect(JSON.stringify(failed[0])).not.toContain("did not answer within");
  expect(JSON.stringify(failed[0])).toContain("lando setup --provider=podman");
});

test("a second run reaches an engine that recovered since the first found it silent", async () => {
  let recovered = false;
  const seen: string[] = [];
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (data) => {
      if (!recovered) return;
      seen.push(data.toString().split(" HTTP")[0] ?? "");
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
    });
  });
  const env = { LANDO_DOCTOR_SECTION_BUDGET_MS: "2000" };
  await onSocket(server, async (socket) => {
    const first = await diagnose("docker", docker, socket, env);
    expect(JSON.stringify(first.failed)).toContain("Docker did not answer within 1 seconds.");
    recovered = true;
    const second = await diagnose("docker", docker, socket, env);
    expect(JSON.stringify(second.failed)).not.toContain("did not answer");
  });
  expect(seen[0]).toBe("GET /_ping");
  expect(seen.some((line) => line.endsWith("/info"))).toBe(true);
});
