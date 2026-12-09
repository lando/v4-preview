import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serviceContainerName } from "@lando/container-runtime/plan";
import { resolveBuiltContainerHelperForTest } from "@lando/container-runtime/testing/exec-supervision";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { PLAIN_DOCKER_TRANSPORT, makeDockerApiClient, layer as providerLayer } from "@lando/provider-docker";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";

import { ownerOnlyFileAccess } from "./private-file-access.ts";

const dockerHost = process.env.LANDO_TEST_DOCKER_SOCKET || undefined;
const fixtureId = `default-log-bound-${crypto.randomUUID()}`;
const appId = AppId.make(fixtureId);
const providerId = ProviderId.make("docker");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-12-08T00:00:00Z"),
  source: "provider-docker/default-log-bound.integration.test.ts",
  runtime: 4 as const,
};

const web: ServicePlan = {
  name: ServiceName.make("web"),
  type: "compose",
  provider: providerId,
  artifact: { kind: "ref", ref: "alpine:3.20" },
  command: ["sleep", "3600"],
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
};

const plan: AppPlan = {
  valueModel: 1,
  id: appId,
  name: "Default Log Bound",
  slug: fixtureId,
  root: AbsolutePath.make(join(tmpdir(), fixtureId)),
  provider: providerId,
  services: { [web.name]: web },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};

interface LogInspect {
  readonly HostConfig?: { readonly LogConfig?: unknown };
}

const liveProvider = async (api: ReturnType<typeof makeDockerApiClient>) =>
  Effect.runPromise(
    RuntimeProvider.pipe(
      Effect.provide(
        providerLayer({
          platform: "linux",
          resolveContainerHelper: resolveBuiltContainerHelperForTest,
          dockerApi: api,
          appliedPlanState: makePluginStateStore(
            makeTestStateStore().service,
            AbsolutePath.make(join(tmpdir(), `docker-default-log-bound-${crypto.randomUUID()}`)),
            ownerOnlyFileAccess,
          ),
        }),
      ),
    ),
  );

describe("docker default log bound", () => {
  test.skipIf(dockerHost === undefined)(
    "Docker keeps three 10 MB log files for a service that authors no logging",
    async () => {
      const api = makeDockerApiClient({ host: dockerHost ?? "", transport: PLAIN_DOCKER_TRANSPORT });
      const request = api.request;
      if (request === undefined) throw new TypeError("Expected a Docker request client");
      const provider = await liveProvider(api);
      await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
      try {
        const response = await Effect.runPromise(
          request({ method: "GET", path: `/containers/${serviceContainerName(plan, web.name)}/json` }),
        );
        expect(response.status).toBe(200);
        // Docker reports the log configuration it stored, plus any options its daemon adds.
        const inspect = JSON.parse(response.body) as LogInspect;
        expect(inspect.HostConfig?.LogConfig).toMatchObject({
          Type: "json-file",
          Config: { "max-size": "10m", "max-file": "3" },
        });
      } finally {
        await Effect.runPromise(
          provider
            .bringDown({ app: appId }, { containers: "remove", volumes: true })
            .pipe(Effect.provide(makeTestStateStore().layer)),
        );
      }
    },
    120_000,
  );

  test.skipIf(dockerHost === undefined)(
    "a helper run returns all of its stdout when it writes more than the service log bound",
    async () => {
      const api = makeDockerApiClient({ host: dockerHost ?? "", transport: PLAIN_DOCKER_TRANSPORT });
      const request = api.request;
      if (request === undefined) throw new TypeError("Expected a Docker request client");
      const pull = await Effect.runPromise(
        request({ method: "POST", path: "/images/create?fromImage=alpine&tag=3.20" }),
      );
      expect(pull.status).toBe(200);
      const provider = await liveProvider(api);
      const bytes = 40 * 1024 * 1024;
      const result = await Effect.runPromise(
        Effect.scoped(
          provider.run({
            image: "alpine:3.20",
            command: ["sh", "-c", `head -c ${bytes} /dev/zero | tr '\\0' x`],
            captureStdout: true,
            remove: true,
          }),
        ),
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.length).toBe(bytes);
    },
    120_000,
  );
});
