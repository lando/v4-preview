import { describe, expect, test } from "bun:test";
import { createServer as createHttpServer } from "node:http";
import { type LiveDataRoot, withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { makeDockerApiClient } from "@lando/provider-docker";
import { AppId, type AppPlan } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture, runProviderContract } from "@lando/sdk/test";
import { Effect, References } from "effect";
import { providerId, serviceName } from "./support/contract-plan.ts";
import { makeProviderLayer } from "./support/contract-provider-layer.ts";
import { liveDockerEndpoint } from "./support/live-endpoint.ts";

const makeAliasProbePlan = (root: LiveDataRoot): AppPlan => {
  const slug = root.uniqueName("windows-host-alias");
  return makeExecutableAppPlanFixture({
    id: AppId.make(slug),
    name: "Windows Host Alias Docker",
    slug,
    root: root.appRoot,
    identity: root.identityFor(),
    networking: root.networkingFor(slug, [serviceName]),
    provider: providerId,
    services: {
      [serviceName]: makeServicePlanFixture({
        name: serviceName,
        type: "node",
        provider: providerId,
        artifact: { kind: "ref", ref: "node:22-alpine" },
        command: ["node", "-e", "setInterval(() => {}, 1000)"],
      }),
    },
    primaryService: undefined,
  });
};

const startLoopbackAuthServer = async (expectedToken: string) => {
  let observedAuthorization = "";
  const server = createHttpServer((request, response) => {
    observedAuthorization = request.headers.authorization ?? "";
    response.writeHead(observedAuthorization === `Bearer ${expectedToken}` ? 200 : 401);
    response.end(observedAuthorization === `Bearer ${expectedToken}` ? "alias-ok" : "alias-denied");
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") reject(new Error("expected TCP listener"));
      else resolve(address.port);
    });
  });
  return {
    port,
    authorization: () => observedAuthorization,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const aliasProbeScript = `
const response = await fetch(process.env.LANDO_ALIAS_PROBE_URL, {
  headers: { authorization: \`Bearer \${process.env.LANDO_ALIAS_PROBE_TOKEN}\` },
});
const body = await response.text();
if (response.status !== 200 || body !== "alias-ok") {
  console.error(\`unexpected alias response \${response.status}: \${body}\`);
  process.exit(1);
}
console.log(body);
`;

describe("provider-docker RuntimeProvider contract", () => {
  test.skipIf(!process.env.LANDO_TEST_DOCKER_SOCKET && !process.env.DOCKER_HOST)(
    "runs the provider contract suite against a live Docker Engine socket",
    async () => {
      const dockerHost = process.env.LANDO_TEST_DOCKER_SOCKET ?? process.env.DOCKER_HOST;
      expect(dockerHost).toBeTruthy();

      const api = makeDockerApiClient(liveDockerEndpoint(dockerHost ?? ""));
      const provider = await Effect.runPromise(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              platform: "linux",
              dockerApi: api,
            }),
          ),
        ),
      );

      await withLiveDataRoot({ api, prefix: "docker-contract-live-", providerId: "docker" }, (root) =>
        Effect.runPromise(
          runProviderContract(provider, undefined, { identity: root.identityFor() }).pipe(
            Effect.provideService(References.MinimumLogLevel, "Debug"),
          ),
        ),
      );
    },
    180_000,
  );

  test.skipIf(
    process.platform !== "win32" ||
      (!process.env.LANDO_TEST_WINDOWS_DOCKER_SOCKET && !process.env.DOCKER_HOST),
  )(
    "runs the provider contract suite against a live Windows Docker Desktop socket",
    async () => {
      const dockerHost = process.env.LANDO_TEST_WINDOWS_DOCKER_SOCKET ?? process.env.DOCKER_HOST;
      expect(dockerHost).toBeTruthy();

      const api = makeDockerApiClient(liveDockerEndpoint(dockerHost ?? ""));
      const provider = await Effect.runPromise(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              platform: "win32",
              dockerApi: api,
            }),
          ),
        ),
      );

      expect(provider.capabilities.bindMountPerformance).toBe("slow");
      await withLiveDataRoot({ api, prefix: "docker-contract-live-", providerId: "docker" }, (root) =>
        Effect.runPromise(
          runProviderContract(provider, undefined, { identity: root.identityFor() }).pipe(
            Effect.provideService(References.MinimumLogLevel, "Debug"),
          ),
        ),
      );
    },
    180_000,
  );

  test.skipIf(
    process.platform !== "win32" ||
      (!process.env.LANDO_TEST_WINDOWS_DOCKER_SOCKET && !process.env.DOCKER_HOST),
  )(
    "live: Windows Docker Desktop container reaches host loopback through host.docker.internal",
    async () => {
      const dockerHost = process.env.LANDO_TEST_WINDOWS_DOCKER_SOCKET ?? process.env.DOCKER_HOST;
      expect(dockerHost).toBeTruthy();
      const token = "docker-alias-token";
      const server = await startLoopbackAuthServer(token);
      const api = makeDockerApiClient(liveDockerEndpoint(dockerHost ?? ""));
      const provider = await Effect.runPromise(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              platform: "win32",
              dockerApi: api,
            }),
          ),
        ),
      );
      try {
        await withLiveDataRoot({ api, prefix: "docker-alias-live-", providerId: "docker" }, async (root) => {
          const aliasPlan = makeAliasProbePlan(root);
          await Effect.runPromise(Effect.scoped(provider.apply(aliasPlan, { reconcile: true })));
          const result = await Effect.runPromise(
            provider.exec(
              { app: aliasPlan.id, service: serviceName },
              {
                command: ["node", "-e", aliasProbeScript],
                env: {
                  LANDO_ALIAS_PROBE_URL: `http://host.docker.internal:${server.port}/probe`,
                  LANDO_ALIAS_PROBE_TOKEN: token,
                },
              },
            ),
          );

          expect(result).toEqual({ exitCode: 0, stdout: "alias-ok\n", stderr: "" });
          expect(server.authorization()).toBe(`Bearer ${token}`);
        });
      } finally {
        await server.close();
      }
    },
    120_000,
  );
});
