import { expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  HealthcheckInput,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { DateTime, Effect, Schema, Stream } from "effect";
import { CREATE_CONFIG_LABEL } from "../src/create-fingerprint.ts";
import { dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import { makeDockerApiClient } from "../src/docker/api-client.ts";
import { buildContainerRemoveRequest } from "../src/engine-api.ts";
import { serviceContainerName } from "../src/plan.ts";
import { makePodmanApiClient } from "../src/podman/api-client.ts";
import { bringUp } from "../src/podman/bring-up.ts";
import { containerHelperTestOptions } from "./support/exec-supervision.ts";

const image = "docker.io/library/alpine:3.22";
const metadata = {
  source: "create-inspect-replan-live",
  runtime: 4,
  resolvedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
} as const;
const NS_1001_MS = 1_001_000_000;

const authoredHealthcheck = Schema.decodeUnknownSync(HealthcheckInput)({
  test: ["CMD", "true"],
  interval: "1001ms",
  timeout: "1.001s",
  start_period: "1001ms",
  retries: 3,
});
if (authoredHealthcheck === false) throw new TypeError("Expected an enabled healthcheck");

type CaseFields = Partial<
  Pick<
    ServicePlan,
    "endpoints" | "healthcheck" | "environment" | "extensions" | "mounts" | "user" | "workingDirectory"
  >
>;

// Below Linux's ephemeral range (32768+), so no outgoing connection holds the port; each engine
// cell gets its own port in case the other cell's containers outlive a failed cleanup.
const hostPortBase = 20_000 + Math.floor(Math.random() * 12_000);
const ipv6 = (bindAddress: string, hostPort: number): CaseFields => ({
  endpoints: [{ kind: "published", protocol: "tcp", port: 8080, publication: { bindAddress, hostPort } }],
});

const cases = {
  health: {
    healthcheck: {
      kind: "command",
      command: ["true"],
      intervalSeconds: authoredHealthcheck.intervalSeconds ?? 0,
      timeoutSeconds: authoredHealthcheck.timeoutSeconds ?? 0,
      retries: authoredHealthcheck.retries ?? 3,
      ...(authoredHealthcheck.startPeriodSeconds === undefined
        ? {}
        : { startPeriodSeconds: authoredHealthcheck.startPeriodSeconds }),
    },
  },
  env: {
    environment: { "APP.NAME": "a=b", "my-var": "x=y=z" },
    extensions: { compose: { labels: { "com.example.team": "fidelity", "com.example.pair": "k=v" } } },
  },
  tmpfs: {
    mounts: [
      {
        type: "tmpfs",
        target: PortablePath.make("/scratch"),
        readOnly: false,
        options: "size=64m,mode=1777",
      },
    ],
  },
  process: { user: "65534:65534", workingDirectory: PortablePath.make("/tmp") },
  stop: { extensions: { compose: { stop_signal: "SIGINT", stop_grace_period: 7 } } },
} satisfies Record<string, CaseFields>;
type Case = "ipv6" | keyof typeof cases;

const field = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (current, key) =>
      typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined,
    value,
  );

// Only Docker declares `healthcheck.start_interval`; Podman's compat create drops `StartInterval`.
const evidence: Record<Case, (inspect: unknown, kind: "lando" | "docker", hostPort: number) => void> = {
  ipv6: (inspect, _kind, hostPort) =>
    expect(field(inspect, "HostConfig", "PortBindings", "8080/tcp")).toEqual([
      { HostIp: "::1", HostPort: String(hostPort) },
    ]),
  health: (inspect, kind) =>
    expect(field(inspect, "Config", "Healthcheck")).toMatchObject({
      Test: ["CMD", "true"],
      Interval: NS_1001_MS,
      Timeout: NS_1001_MS,
      StartPeriod: NS_1001_MS,
      Retries: 3,
      ...(kind === "docker" ? { StartInterval: NS_1001_MS } : {}),
    }),
  env: (inspect) => {
    expect(field(inspect, "Config", "Env")).toEqual(expect.arrayContaining(["APP.NAME=a=b", "my-var=x=y=z"]));
    expect(field(inspect, "Config", "Labels")).toMatchObject({
      "com.example.team": "fidelity",
      "com.example.pair": "k=v",
    });
  },
  tmpfs: (inspect) =>
    expect(String(field(inspect, "HostConfig", "Tmpfs", "/scratch")).split(",")).toEqual(
      expect.arrayContaining(["size=64m", "mode=1777"]),
    ),
  process: (inspect) => {
    expect(field(inspect, "Config", "User")).toBe("65534:65534");
    expect(field(inspect, "Config", "WorkingDir")).toBe("/tmp");
  },
  // Podman reports the signal number; Docker keeps the name it was sent.
  stop: (inspect, kind) => {
    expect(field(inspect, "Config", "StopSignal")).toBe(kind === "lando" ? "2" : "SIGINT");
    expect(field(inspect, "Config", "StopTimeout")).toBe(7);
  },
};

const socket = process.env.LANDO_TEST_PODMAN_SOCKET;
const docker = process.env.LANDO_TEST_DOCKER_SOCKET;

for (const target of [
  { socket, kind: "lando" },
  { socket: docker, kind: "docker" },
] as const) {
  test.skipIf(target.socket === undefined)(
    `${target.kind}: a second apply of the same intent keeps every container it created`,
    async () => {
      if (target.socket === undefined) throw new TypeError("Missing explicit test socket");
      const provider = ProviderId.make(target.kind);
      const ctx = { providerId: provider, remediation: "Check the live test runtime.", env: {} };
      const api =
        target.kind === "lando"
          ? makePodmanApiClient(target.socket, ctx)
          : makeDockerApiClient(target.socket, ctx);
      const { request, stream } = api;
      if (request === undefined || stream === undefined) throw new TypeError("Missing engine API");
      const dialect = target.kind === "lando" ? libpodLifecycleDialect : dockerLifecycleDialect;
      const slug = `roundtrip-${crypto.randomUUID().slice(0, 12)}`;
      const service = (name: string, overrides: CaseFields): ServicePlan => ({
        name: ServiceName.make(name),
        type: "compose",
        provider,
        artifact: { kind: "ref", ref: image },
        command: ["tail", "-f", "/dev/null"],
        init: true,
        environment: {},
        mounts: [],
        endpoints: [],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        metadata,
        extensions: {},
        ...overrides,
      });
      const hostPort = hostPortBase + (target.kind === "docker" ? 1 : 0);
      const corpus: Record<Case, CaseFields> = {
        ipv6: ipv6("0:0:0:0:0:0:0:1", hostPort),
        ...cases,
        ...(target.kind === "docker"
          ? {
              health: {
                ...cases.health,
                extensions: { compose: { healthcheck: { start_interval: "1.001s" } } },
              },
            }
          : {}),
      };
      const created: AppPlan = {
        valueModel: 1,
        id: AppId.make(slug),
        slug,
        name: slug,
        root: AbsolutePath.make(`/tmp/${slug}`),
        provider,
        metadata,
        services: Object.fromEntries(
          Object.entries(corpus).map(([name, fields]) => [name, service(name, fields)]),
        ),
        routes: [],
        stores: [],
        fileSync: [],
        extensions: {},
      };
      const names = Object.keys(corpus) as Case[];
      const inspectAll = Effect.forEach(names, (name) =>
        request({ method: "GET", path: `/containers/${serviceContainerName(created, name)}/json` }).pipe(
          Effect.map((response) => {
            expect(response.status).toBe(200);
            return [name, JSON.parse(response.body)] as const;
          }),
        ),
      );
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const helper = yield* containerHelperTestOptions(api);
            const local = yield* request({
              method: "GET",
              path: `/images/${encodeURIComponent(image)}/json`,
            });
            if (local.status === 404)
              yield* Stream.runDrain(
                stream({ method: "POST", path: `/images/create?fromImage=${encodeURIComponent(image)}` }),
              );
            yield* Effect.addFinalizer(() =>
              Effect.forEach(
                names,
                (name) =>
                  request(buildContainerRemoveRequest(serviceContainerName(created, name))).pipe(
                    Effect.orDie,
                  ),
                { discard: true, concurrency: "unbounded" },
              ),
            );

            const first = yield* bringUp(created, { api, ctx, dialect, ...helper });
            expect(first.services).toEqual(
              Object.fromEntries(names.map((name) => [name, { action: "created" }])),
            );
            const before = yield* inspectAll;
            for (const [name, inspect] of before) evidence[name](inspect, target.kind, hostPort);

            const identity = (inspect: unknown) => ({
              id: field(inspect, "Id"),
              createConfig: field(inspect, "Config", "Labels", CREATE_CONFIG_LABEL),
            });
            const compressed = {
              ...created,
              services: { ...created.services, ipv6: service("ipv6", ipv6("::1", hostPort)) },
            };
            for (const replan of [created, compressed]) {
              const again = yield* bringUp(replan, { api, ctx, dialect, ...helper });
              expect(again.services).toEqual(
                Object.fromEntries(names.map((name) => [name, { action: "kept" }])),
              );
              expect((yield* inspectAll).map(([name, inspect]) => [name, identity(inspect)])).toEqual(
                before.map(([name, inspect]) => [name, identity(inspect)]),
              );
            }
          }),
        ),
      );
    },
    120_000,
  );
}
