import { expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import { type ScenarioContext, ScenarioContextFactory } from "@lando/core/testing";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import {
  TEMP_PODMAN_ROOT_SETUP_ARGS,
  bindTempRootObservation,
  markTempRootDirectory,
  retireTempRoots,
  tempPodmanRootEnv,
} from "@lando/engine/testing/temp-root-retirement";
import { CommandResultEnvelope } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { allocateIdentityCache } from "./engine-identity-cache.ts";
import { startIdentityProxy } from "./engine-identity-proxy.ts";

const socket = resolveLiveProviderSocket();
const binary = resolve(process.env.LANDO_SCENARIO_E2E_BINARY ?? join(import.meta.dir, "../../dist/lando"));

type Dialect = "libpod" | "compat";

const endpointEnv = (endpoint: string) => ({
  LANDO_TEST_PODMAN_SOCKET: endpoint,
  DOCKER_HOST: `unix://${endpoint}`,
});

async function allocateWorkspace(target: string, endpoint: string, dialect: Dialect) {
  const directory = await mkdtemp(join(tmpdir(), "ldr-engine-identity-"));
  await markTempRootDirectory(directory);
  // Keep fixture-only entries under XDG so standalone retirement can validate the top level.
  const auxiliary = join(directory, "xdg");
  await mkdir(auxiliary);
  const alias = join(auxiliary, "engine.sock");
  await symlink(endpoint, alias);
  const provider = dialect === "libpod" ? "podman" : "docker";
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("LANDO_"))),
    ...tempPodmanRootEnv(directory, alias),
    LANDO_PROVIDER: provider,
    LANDO_CONFIG__default_provider: provider,
    LANDO_SCENARIO_E2E_BINARY: binary,
    HOME: join(auxiliary, "home"),
    CAROOT: join(auxiliary, "ca"),
  };
  const owned = {
    directory,
    endpoint: alias,
    command: [binary] as const,
    env,
    requireOnlyRecognizedContents: true,
  };
  const observe = bindTempRootObservation({
    ...owned,
    endpoint: target,
    env: { ...env, ...endpointEnv(target), LANDO_PROVIDER: "podman" },
  }).pipe(Effect.flatten);
  return {
    endpoint: alias,
    proxyEnv: endpointEnv,
    observe,
    provider,
    scenario: (id: string) => ({
      guideId: "engine-identity-live",
      scenarioId: id,
      render: false,
      e2eEnv: env,
    }),
    async [Symbol.asyncDispose]() {
      // Keep the admission endpoint and marker view for markerless daemons.
      const result = await retireTempRoots(owned);
      if (result.retained.length > 0 || result.failed.length > 0)
        throw new Error(
          `Temporary root retirement failed: ${JSON.stringify({ directory, endpoint: target, ...result })}`,
        );
    },
  };
}

const app = (name: string, provider: string, cacheKey?: string) =>
  [
    `name: ${name}`,
    `provider: ${provider}`,
    "router:",
    "  enabled: false",
    "services:",
    "  web:",
    "    type: compose",
    "    image: docker.io/library/alpine:3.20",
    "    user: root",
    "    home: false",
    "    appMount: false",
    "    command:",
    "      - sh",
    "      - -c",
    "      - \"trap 'exit 0' TERM; sleep infinity & wait\"",
    "    storage:",
    `      - store: ${name}-data`,
    "        target: /data",
    ...(cacheKey === undefined
      ? []
      : [
          "      - store: identity-cache",
          "        target: /identity-cache",
          "        kind: cache",
          `        key: ${cacheKey}`,
        ]),
    "",
  ].join("\n");

const envelopeFrom = (stdout: string) => {
  const parsed: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  const frame =
    typeof parsed === "object" &&
    parsed !== null &&
    "_tag" in parsed &&
    parsed._tag === "result" &&
    "envelope" in parsed
      ? parsed.envelope
      : parsed;
  return Schema.decodeUnknownSync(CommandResultEnvelope)(frame);
};

const run = (
  scenario: ScenarioContext,
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
) =>
  Effect.gen(function* () {
    const result = yield* scenario.runCli([...args, "--format=json"], {
      timeoutMs: 300_000,
      ...(env === undefined ? {} : { env }),
    });
    try {
      return { result, envelope: envelopeFrom(result.stdout) };
    } catch (cause) {
      throw new Error(
        `${args.join(" ")} exited ${result.exitCode}: stdout=${JSON.stringify(result.stdout.slice(-600))} stderr=${JSON.stringify(result.stderr.slice(0, 600))}`,
        { cause },
      );
    }
  });

export const accepted = (
  scenario: ScenarioContext,
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
) =>
  Effect.gen(function* () {
    const { result, envelope } = yield* run(scenario, args, env);
    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(envelope.ok).toBe(true);
    return envelope;
  });

export const refused = (
  scenario: ScenarioContext,
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
) =>
  Effect.gen(function* () {
    const { result, envelope } = yield* run(scenario, args, env);
    expect(result.exitCode, JSON.stringify(result)).not.toBe(0);
    if (envelope.ok || envelope.error === undefined)
      throw new Error(`Expected a tagged refusal from ${args.join(" ")}: ${result.stdout}`);
    return envelope.error;
  });

export const ids = (
  snapshot: Effect.Success<Effect.Success<ReturnType<typeof bindTempRootObservation>>>,
) => ({
  containers: snapshot.container.map(({ id }) => id).sort(),
  networks: snapshot.network.map(({ id }) => id).sort(),
  volumes: snapshot.volume.map(({ id }) => id).sort(),
});

const realApi = (endpoint: string) => {
  const api = makePodmanApiClient(endpoint, {
    providerId: "podman",
    env: {},
    remediation: "Check the live Podman endpoint.",
  });
  if (api.request === undefined) throw new Error("Podman API transport is unavailable");
  return api.request;
};

type LiveAppFixture = {
  readonly scenario: ScenarioContext;
  readonly name: string;
  readonly workspace: Awaited<ReturnType<typeof allocateWorkspace>>;
  readonly proxy: Awaited<ReturnType<typeof startIdentityProxy>>;
  readonly request: ReturnType<typeof realApi>;
  readonly cache: Awaited<ReturnType<typeof allocateIdentityCache>> | undefined;
};

export function liveIdentityTest(
  name: string,
  setup: {
    readonly id: string;
    readonly dialect?: Dialect;
    readonly cache?: boolean;
    readonly freshStore?: { readonly events: string };
  },
  runTest: (app: LiveAppFixture) => Effect.Effect<void, unknown>,
) {
  test.skipIf(socket === undefined && process.env.LANDO_GUIDE_E2E !== "1")(
    name,
    async () => {
      if (socket === undefined)
        throw new Error("An answering LANDO_TEST_PODMAN_SOCKET is required with LANDO_GUIDE_E2E=1.");
      if (Bun.which(binary) === null)
        throw new Error(`Build the compiled CLI or set LANDO_SCENARIO_E2E_BINARY; missing ${binary}.`);
      const target = socket.socketPath;
      const request = realApi(target);
      await using proxy = await startIdentityProxy(
        target,
        setup.freshStore === undefined ? "original" : "fresh",
      );
      // Dispose the workspace first so a failed assertion cannot leave a container holding the cache.
      await using cache = setup.cache === true ? await allocateIdentityCache(request) : undefined;
      const workspace = await allocateWorkspace(target, proxy.socketPath, setup.dialect ?? "libpod");
      const name = `ldr-${setup.id}-${crypto.randomUUID().slice(0, 8)}`;
      const [body] = await Promise.allSettled([
        Effect.runPromise(
          ScenarioContextFactory.e2e(workspace.scenario(setup.id), (scenario) =>
            Effect.gen(function* () {
              yield* Effect.promise(() =>
                Bun.write(
                  join(scenario.testDir, ".lando.yml"),
                  app(name, workspace.provider, cache?.key) + (setup.freshStore?.events ?? ""),
                ),
              );
              yield* accepted(
                scenario,
                TEMP_PODMAN_ROOT_SETUP_ARGS.map((arg) =>
                  arg === "--provider=podman" ? `--provider=${workspace.provider}` : arg,
                ),
              );
              if (setup.freshStore === undefined) yield* accepted(scenario, ["start"]);
              yield* runTest({ scenario, name, workspace, proxy, request, cache });
            }),
          ),
        ),
      ]);
      proxy.restoreForRetirement();
      try {
        await workspace[Symbol.asyncDispose]();
      } catch (cleanup) {
        if (body.status === "rejected")
          throw new AggregateError([body.reason, cleanup], `Scenario failed: ${body.reason}\n${cleanup}`);
        throw cleanup;
      }
      if (body.status === "rejected") throw body.reason;
    },
    1_250_000,
  );
}
