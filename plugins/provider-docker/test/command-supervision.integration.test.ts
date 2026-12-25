import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { serviceContainerName } from "@lando/container-runtime/plan";
import { resolveBuiltContainerHelperForTest } from "@lando/container-runtime/testing/exec-supervision";
import { withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeDockerApiClient, layer as providerLayer } from "@lando/provider-docker";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { liveDockerEndpoint } from "./support/live-endpoint.ts";

const dockerHost = process.env.LANDO_TEST_DOCKER_SOCKET ?? process.env.DOCKER_HOST;
const cliHost = dockerHost?.startsWith("/") ? `unix://${dockerHost}` : dockerHost;

const serviceName = ServiceName.make("web");
const providerId = ProviderId.make("docker");

const service: ServicePlan = makeServicePlanFixture({
  name: serviceName,
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "alpine:3.20" },
  command: [
    "sh",
    "-c",
    "trap 'echo stopped SIGTERM; exit 0' TERM; touch /tmp/ready; while :; do sleep 0.2; done",
  ],
  extensions: { "@lando/core/command-supervision": "service-run" },
});

interface DockerResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

const docker = async (args: readonly string[]): Promise<DockerResult> => {
  if (cliHost === undefined) throw new Error("Docker socket is required");
  const child = Bun.spawn(["docker", "--host", cliHost, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out: out.trim(), err: err.trim() };
};

const waitForReady = async (container: string): Promise<void> => {
  const deadline = performance.now() + 30_000;
  while ((await docker(["exec", container, "test", "-f", "/tmp/ready"])).code !== 0) {
    expect(performance.now()).toBeLessThan(deadline);
    await Bun.sleep(100);
  }
};

const InspectedContainer = Schema.Struct({
  Config: Schema.Struct({
    Entrypoint: Schema.NullOr(Schema.Array(Schema.String)),
    StopSignal: Schema.String,
    StopTimeout: Schema.Number,
  }),
  State: Schema.Struct({ Running: Schema.Boolean, ExitCode: Schema.Number }),
});
type InspectedContainer = typeof InspectedContainer.Type;
const decodeInspect = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(InspectedContainer)));

const inspect = async (container: string): Promise<InspectedContainer> => {
  const result = await docker(["inspect", container]);
  expect(result.code, result.err).toBe(0);
  const [first] = decodeInspect(result.out);
  if (first === undefined) throw new Error(`docker inspect ${container} returned no container`);
  return first;
};

describe("docker supervised service stop", () => {
  test.skipIf(dockerHost === undefined)(
    "creates the service under service-run and delivers its stop signal",
    async () => {
      const api = makeDockerApiClient(liveDockerEndpoint(dockerHost ?? ""));
      await withLiveDataRoot(
        { api, prefix: "docker-command-supervision-", providerId: "docker" },
        async (root) => {
          const stateDir = join(root.directory, "state");
          await mkdir(stateDir, { recursive: true });
          const slug = root.uniqueName("command-supervision");
          const appId = AppId.make(slug);
          const plan: AppPlan = makeExecutableAppPlanFixture({
            id: appId,
            name: "Command Supervision",
            slug,
            root: root.appRoot,
            identity: root.identityFor(),
            networking: root.networkingFor(slug, [serviceName]),
            provider: providerId,
            services: { [serviceName]: service },
          });
          const provider = await Effect.runPromise(
            RuntimeProvider.pipe(
              Effect.provide(
                providerLayer({
                  platform: "linux",
                  env: {},
                  resolveContainerHelper: resolveBuiltContainerHelperForTest,
                  dockerApi: api,
                  appliedPlanState: makePluginStateStore(
                    makeTestStateStore().service,
                    AbsolutePath.make(stateDir),
                    ownerOnlyFileAccess,
                  ),
                }),
              ),
            ),
          );
          const container = serviceContainerName(plan, serviceName);
          await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
          await waitForReady(container);

          // The create request names the helper's supervisor and the stop contract.
          const running = await inspect(container);
          expect(running.State.Running).toBe(true);
          expect(running.Config.Entrypoint?.[0]).toBe("/run/lando/helper/engines/lando-service-run");
          expect(running.Config.Entrypoint).toContain("service-run");
          expect(running.Config.StopSignal).toBe("SIGTERM");
          expect(running.Config.StopTimeout).toBe(10);

          // The engine's stop signal reaches the handler through the supervisor.
          expect((await docker(["stop", "--time", "15", container])).code).toBe(0);
          const stopped = await inspect(container);
          expect(stopped.State.ExitCode).toBe(0);
          expect((await docker(["logs", container])).out).toContain("stopped SIGTERM");
          await Effect.runPromise(
            provider
              .bringDown({ app: appId, plan }, { containers: "remove", volumes: true })
              .pipe(Effect.provide(makeTestStateStore().layer)),
          );
        },
      );
    },
    120_000,
  );
});
