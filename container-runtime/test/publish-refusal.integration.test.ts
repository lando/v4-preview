import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { causePublishRefusal } from "@lando/sdk/command-result";
import type { PublishRefusal } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { DateTime, Effect, Stream } from "effect";
import { dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import { makeDockerApiClient } from "../src/docker/api-client.ts";
import { buildContainerRemoveRequest } from "../src/engine-api.ts";
import { serviceContainerName } from "../src/plan.ts";
import { makePodmanApiClient } from "../src/podman/api-client.ts";
import { bringUp } from "../src/podman/bring-up.ts";
import { containerHelperTestOptions } from "./support/exec-supervision.ts";

const podmanSocket = process.env.LANDO_TEST_PODMAN_SOCKET;
const dockerSocket = process.env.LANDO_TEST_DOCKER_SOCKET ?? process.env.DOCKER_HOST;
const requirePodman = process.env.LANDO_TEST_REQUIRE_PORT_REFUSAL === "1";
const privilegedPort = 781;
const unprivilegedPortStart =
  process.platform === "linux" && podmanSocket !== undefined
    ? Number(readFileSync("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8"))
    : 0;
const bindAddress = "127.0.0.1";

const observeRefusal = (input: {
  readonly socket: string;
  readonly provider: "podman" | "docker";
  readonly hostPort: number;
  readonly network: "bridge" | "default";
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { socket, provider, hostPort } = input;
      const ctx = { providerId: provider, remediation: "Check the live container engine.", env: {} };
      const api = provider === "podman" ? makePodmanApiClient(socket, ctx) : makeDockerApiClient(socket, ctx);
      const dialect = provider === "podman" ? libpodLifecycleDialect : dockerLifecycleDialect;
      const { request, stream } = api;
      if (request === undefined || stream === undefined) throw new TypeError("Missing engine API");
      const helper = yield* containerHelperTestOptions(api);

      const image = "docker.io/library/alpine:3.20";
      const local = yield* request({ method: "GET", path: `/images/${encodeURIComponent(image)}/json` });
      if (local.status === 404) {
        yield* Stream.runDrain(
          stream({ method: "POST", path: `/images/create?fromImage=${encodeURIComponent(image)}` }),
        );
      }
      const slug = `s3-refusal-${crypto.randomUUID().slice(0, 12)}`;
      const metadata = {
        resolvedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
        source: "publish-refusal-live",
        runtime: 4,
      } as const;
      const service: ServicePlan = {
        name: ServiceName.make("web"),
        type: "compose",
        provider: ProviderId.make(provider),
        artifact: { kind: "ref", ref: image },
        command: ["sleep", "30"],
        environment: {},
        mounts: [],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        extensions: {},
        metadata,
        endpoints: [{ kind: "published", protocol: "tcp", port: 80, publication: { bindAddress, hostPort } }],
      };
      const network = `${slug}-bridge`;
      const plan: AppPlan = {
        id: AppId.make(slug),
        slug,
        name: slug,
        valueModel: 1,
        provider: service.provider,
        root: AbsolutePath.make(`/tmp/${slug}`),
        services: { [service.name]: service },
        networking: { perAppBridge: input.network === "bridge" ? { name: network, driver: "bridge" } : null },
        routes: [],
        stores: [],
        fileSync: [],
        metadata,
        extensions: {},
      };
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const removed = yield* request(
            buildContainerRemoveRequest(serviceContainerName(plan, service.name)),
          );
          const networkRemoved =
            input.network === "bridge"
              ? yield* request({ method: "DELETE", path: `/networks/${network}` })
              : undefined;
          expect([200, 204, 404]).toContain(removed.status);
          if (networkRemoved !== undefined) expect([200, 204, 404]).toContain(networkRemoved.status);
        }).pipe(Effect.orDie),
      );
      return yield* Effect.flip(bringUp(plan, { api, ctx, dialect, ...helper }));
    }),
  );

for (const target of [
  { provider: "podman", socket: podmanSocket, network: "bridge" },
  { provider: "podman", socket: podmanSocket, network: "default" },
  { provider: "docker", socket: dockerSocket, network: "bridge" },
] as const) {
  test.skipIf(target.socket === undefined && !(target.provider === "podman" && requirePodman))(
    `${target.provider} (${target.network}) classifies an occupied pinned host port`,
    async () => {
      if (target.socket === undefined) throw new TypeError("Missing LANDO_TEST_PODMAN_SOCKET");
      const listener = Bun.listen({ hostname: bindAddress, port: 0, socket: { data() {} } });
      try {
        const error = await Effect.runPromise(
          observeRefusal({
            ...target,
            socket: target.socket,
            hostPort: listener.port,
          }),
        );
        expect(error).toMatchObject({
          _tag: "ServiceStartError",
          publishRefusal: { reason: "occupied", hostPorts: [listener.port] } satisfies PublishRefusal,
        });
      } finally {
        listener.stop(true);
      }
    },
    45_000,
  );
}

test.skipIf(!requirePodman && (podmanSocket === undefined || unprivilegedPortStart <= privilegedPort))(
  "rootless Podman classifies a refused privileged pinned host port",
  async () => {
    if (podmanSocket === undefined || unprivilegedPortStart <= privilegedPort) {
      throw new TypeError(
        `Requires LANDO_TEST_PODMAN_SOCKET and an unprivileged port start above ${privilegedPort}`,
      );
    }
    const error = await Effect.runPromise(
      observeRefusal({
        provider: "podman",
        socket: podmanSocket,
        hostPort: privilegedPort,
        network: "bridge",
      }),
    );
    expect(causePublishRefusal(error, "web")).toEqual({
      reason: "permission-denied",
      hostPorts: [privilegedPort],
      unprivilegedPortStart,
    });
  },
  45_000,
);
