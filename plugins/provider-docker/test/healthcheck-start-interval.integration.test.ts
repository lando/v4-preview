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
  type HealthcheckPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { liveDockerEndpoint } from "./support/live-endpoint.ts";

const dockerHost = process.env.LANDO_TEST_DOCKER_SOCKET || undefined;
const providerId = ProviderId.make("docker");

// The #2600 shape: a passing check with a start interval, which must survive into the container.
const roundTrip = ServiceName.make("roundtrip");
// Fails until a marker exists, so the container stays `starting` and only the start interval paces it.
const cadence = ServiceName.make("cadence");

const service = (
  name: ServiceName,
  check: Pick<HealthcheckPlan, "command" | "intervalSeconds" | "startPeriodSeconds">,
  startInterval: string,
): ServicePlan =>
  makeServicePlanFixture({
    name,
    type: "compose",
    provider: providerId,
    artifact: { kind: "ref", ref: "alpine:3.20" },
    command: ["sleep", "3600"],
    healthcheck: { kind: "command", timeoutSeconds: 2, retries: 3, ...check },
    readiness: { kind: "none", intervalSeconds: 1, timeoutSeconds: 1, retries: 1 },
    extensions: { compose: { healthcheck: { start_interval: startInterval } } },
  });

interface HealthInspect {
  readonly Config?: { readonly Healthcheck?: { readonly StartInterval?: number } };
  readonly State?: {
    readonly Health?: { readonly Status?: string; readonly Log?: ReadonlyArray<unknown> | null };
  };
}

describe("docker healthcheck start_interval", () => {
  test.skipIf(dockerHost === undefined)(
    "Docker Engine API 1.44+ honors healthcheck start_interval",
    async () => {
      const api = makeDockerApiClient(liveDockerEndpoint(dockerHost ?? ""));
      const request = api.request;
      if (request === undefined) throw new TypeError("Expected a Docker request client");
      await withLiveDataRoot(
        { api, prefix: "docker-start-interval-", providerId: "docker" },
        async (root) => {
          const stateDir = join(root.directory, "state");
          await mkdir(stateDir, { recursive: true });
          const slug = root.uniqueName("health-start-interval");
          const appId = AppId.make(slug);
          const plan: AppPlan = makeExecutableAppPlanFixture({
            id: appId,
            name: "Health Start Interval",
            slug,
            root: root.appRoot,
            identity: root.identityFor(),
            networking: root.networkingFor(slug, [roundTrip, cadence]),
            provider: providerId,
            services: {
              [roundTrip]: service(
                roundTrip,
                { command: "true", intervalSeconds: 30, startPeriodSeconds: 10 },
                "2s",
              ),
              [cadence]: service(
                cadence,
                { command: "test -e /tmp/ready", intervalSeconds: 30, startPeriodSeconds: 60 },
                "1s",
              ),
            },
          });
          const inspect = async (name: ServiceName): Promise<HealthInspect> => {
            const response = await Effect.runPromise(
              request({ method: "GET", path: `/containers/${serviceContainerName(plan, name)}/json` }),
            );
            expect(response.status).toBe(200);
            return JSON.parse(response.body) as HealthInspect;
          };
          const provider = await Effect.runPromise(
            RuntimeProvider.pipe(
              Effect.provide(
                providerLayer({
                  platform: "linux",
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
          // The live endpoint declares the field only because it answers at API 1.44 or newer.
          expect(provider.capabilities.composePreservedPaths?.supported).toContain(
            "healthcheck.start_interval",
          );
          await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
          expect((await inspect(roundTrip)).Config?.Healthcheck?.StartInterval).toBe(2_000_000_000);

          // Time is the behavior under test: a 30-second interval logs no check within this window,
          // so three logged checks prove the one-second start interval paced them.
          const deadline = Date.now() + 8_000;
          let observed = await inspect(cadence);
          while ((observed.State?.Health?.Log?.length ?? 0) < 3 && Date.now() < deadline) {
            await Bun.sleep(250);
            observed = await inspect(cadence);
          }
          expect(observed.State?.Health?.Log?.length ?? 0).toBeGreaterThanOrEqual(3);
          expect(observed.State?.Health?.Status).toBe("starting");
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
