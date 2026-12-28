import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AppId,
  type AppPlan,
  HealthcheckInput,
  PortablePath,
  ProviderId,
  type ServiceCreateDescription,
  ServiceName,
  type ServicePlan,
  canonicalBindAddress,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Schema, Stream } from "effect";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "../src/command-supervision.ts";
import { CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE } from "../src/container-helper.ts";
import { CREATE_CONFIG_LABEL } from "../src/create-fingerprint.ts";
import {
  dockerLifecycleDialect,
  dockerPullDialect,
  libpodLifecycleDialect,
  libpodPullDialect,
} from "../src/dialect.ts";
import { makeDockerApiClient } from "../src/docker/api-client.ts";
import { serviceContainerName } from "../src/plan.ts";
import { makePodmanApiClient } from "../src/podman/api-client.ts";
import { bringUp } from "../src/podman/bring-up.ts";
import { describeServiceCreate } from "../src/service-create-description.ts";
import { parseStopSignal } from "../src/stop-signal.ts";
import { containerHelperTestOptions } from "./support/exec-supervision.ts";
import { withLiveDataRoot } from "./support/live-data-root.ts";
import { acquirePlanImages } from "./support/live-images.ts";

const image = "docker.io/library/alpine:3.22";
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
    | "command"
    | "endpoints"
    | "entrypoint"
    | "healthcheck"
    | "environment"
    | "extensions"
    | "mounts"
    | "user"
    | "workingDirectory"
  >
>;

// Below Linux's ephemeral range (32768+), so no outgoing connection holds the port; each engine
// cell gets its own port in case the other cell's containers outlive a failed cleanup.
const hostPortBase = 20_000 + Math.floor(Math.random() * 12_000);
const ipv6 = (bindAddress: string, hostPort: number): CaseFields => ({
  endpoints: [{ kind: "published", protocol: "tcp", port: 8080, publication: { bindAddress, hostPort } }],
});

// The last label collides with one Lando sets, so the created container carries Lando's value.
const authoredLabels = {
  "com.example.team": "fidelity",
  "com.example.pair": "k=v",
  "dev.lando.service": "x",
};
const supervised = { [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run" };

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
    extensions: { compose: { labels: authoredLabels } },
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
  lowPort: { user: "65534:65534", command: ["nc", "-l", "-p", "80", "-e", "cat"] },
  stop: { extensions: { compose: { stop_signal: "SIGINT", stop_grace_period: 7 } } },
  supervisedPlan: { entrypoint: ["/usr/bin/env"], extensions: supervised },
  supervisedImage: { extensions: supervised },
  assigned: {
    endpoints: [
      { kind: "published", protocol: "tcp", port: 8081, publication: { bindAddress: "127.0.0.1" } },
      { kind: "internal", protocol: "tcp", port: 9000 },
    ],
  },
} satisfies Record<string, CaseFields>;
type Case = "ipv6" | "storage" | keyof typeof cases;

const MEMORY_LIMIT = 64 * 1024 * 1024;
// Bind sources live under TMPDIR, which must be visible to the engine (the shared projects disk).
const storage = (root: string, store: string): CaseFields => ({
  mounts: [
    {
      type: "bind",
      source: join(root, "dir"),
      target: PortablePath.make("/srv/dir"),
      readOnly: false,
      realization: "passthrough",
      origin: "authored",
      relativeTo: "app",
    },
    { type: "volume", store, target: PortablePath.make("/srv/data"), readOnly: false },
    {
      type: "bind",
      source: join(root, "app.ini"),
      target: PortablePath.make("/etc/app.ini"),
      readOnly: true,
      realization: "passthrough",
      createHostPath: false,
      fileMode: 0o440,
      origin: "authored",
      relativeTo: "app",
    },
  ],
  extensions: { compose: { deploy: { resources: { limits: { memory: "64m" } } } } },
});

const field = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (current, key) =>
      typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined,
    value,
  );

const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
const argv = (value: unknown): ReadonlyArray<string> =>
  list(value).filter((item): item is string => typeof item === "string");
const entries = (value: unknown): ReadonlyArray<readonly [string, unknown]> =>
  typeof value === "object" && value !== null ? Object.entries(value) : [];
const sorted = (values: ReadonlyArray<string>) => [...values].sort();
const envNames = (env: unknown) => argv(env).map((entry) => entry.slice(0, entry.indexOf("=")));

// Environment the engine adds to every container beyond the image's and the request's.
const ENGINE_ENV: Record<"lando" | "docker", ReadonlySet<string>> = {
  lando: new Set(["container", "HOSTNAME", "HOME"]),
  docker: new Set(),
};

// Mount options Podman adds to every tmpfs it records.
const ENGINE_TMPFS_OPTIONS: Record<"lando" | "docker", ReadonlySet<string>> = {
  lando: new Set(["nodev", "nosuid", "rprivate", "tmpcopyup"]),
  docker: new Set(),
};

interface ImageFacts {
  readonly entrypoint: ReadonlyArray<string>;
  readonly cmd: ReadonlyArray<string>;
  readonly env: ReadonlyArray<string>;
}

/**
 * The description in the inspected container's vocabulary. Facts the request leaves to the
 * image or engine default are omitted on both sides; assigned host ports need a real allocation.
 */
const describedAsInspected = (described: ServiceCreateDescription, image: ImageFacts) => {
  const entrypoint =
    described.entrypointSource === "image"
      ? image.entrypoint
      : [
          ...(described.entrypoint ?? []),
          ...(described.supervision?.wraps === "image" ? image.entrypoint : []),
        ];
  const health = described.healthcheck;
  return {
    entrypoint,
    cmd: described.command ?? image.cmd,
    user: described.user ?? "",
    ...(described.workingDir === undefined ? {} : { workingDir: described.workingDir }),
    env: sorted(described.environment.map(({ name }) => name)),
    userLabels: sorted(described.labels.user),
    exposedPorts: sorted(described.exposedPorts),
    ports: sorted(
      described.ports.map(
        ({ containerPort, protocol, bindAddress, hostPort }) =>
          `${containerPort}/${protocol}@${bindAddress}:${hostPort}`,
      ),
    ),
    tmpfs: described.tmpfs.map(({ target, options }) => ({ target, options: sorted(options.split(",")) })),
    ...(health.source === "plan"
      ? {
          healthcheck: {
            Interval: health.interval.nanoseconds,
            Timeout: health.timeout.nanoseconds,
            Retries: health.retries,
            StartPeriod: health.startPeriod?.nanoseconds,
            ...(health.startInterval === undefined
              ? {}
              : { StartInterval: health.startInterval.nanoseconds }),
          },
        }
      : {}),
    ...(described.stop.signal === undefined ? {} : { stopSignal: described.stop.signal }),
    ...(described.stop.gracePeriodSeconds === undefined
      ? {}
      : { stopTimeout: described.stop.gracePeriodSeconds }),
    init: described.init,
    ...(described.resources?.memoryBytes === undefined ? {} : { memory: described.resources.memoryBytes }),
    networks: Object.fromEntries(
      described.networks.map(({ name, aliases }) => [name, expect.arrayContaining(aliases)]),
    ),
  };
};

const inspectedAsDescribed = (
  inspect: unknown,
  image: ImageFacts & { readonly pinnedHostPorts: ReadonlySet<number> },
  kind: "lando" | "docker",
  shape: ReturnType<typeof describedAsInspected>,
) => {
  const config = field(inspect, "Config");
  const health = field(config, "Healthcheck");
  const imageEnv = new Set(envNames(image.env));
  return {
    entrypoint: argv(field(config, "Entrypoint")),
    cmd: argv(field(config, "Cmd")),
    user: field(config, "User"),
    ...("workingDir" in shape ? { workingDir: field(config, "WorkingDir") } : {}),
    env: sorted(
      envNames(field(config, "Env")).filter((name) => !imageEnv.has(name) && !ENGINE_ENV[kind].has(name)),
    ),
    userLabels: sorted(
      entries(field(config, "Labels")).flatMap(([name, value]) =>
        Reflect.get(authoredLabels, name) === value ? [name] : [],
      ),
    ),
    exposedPorts: sorted(entries(field(config, "ExposedPorts")).map(([key]) => key)),
    // Published bindings with the engine's real allocation; an unpinned one shows as assigned.
    ports: sorted(
      entries(field(inspect, "NetworkSettings", "Ports")).flatMap(([key, bindings]) =>
        list(bindings).map((binding) => {
          const hostPort = Number(field(binding, "HostPort"));
          const allocated = image.pinnedHostPorts.has(hostPort)
            ? hostPort
            : hostPort > 0
              ? "assigned-at-start"
              : "unallocated";
          return `${key}@${canonicalBindAddress(String(field(binding, "HostIp")))}:${allocated}`;
        }),
      ),
    ),
    tmpfs: entries(field(inspect, "HostConfig", "Tmpfs")).map(([target, options]) => ({
      target,
      options: sorted(String(options).split(",")).filter((option) => !ENGINE_TMPFS_OPTIONS[kind].has(option)),
    })),
    ...("healthcheck" in shape
      ? {
          healthcheck: {
            Interval: field(health, "Interval"),
            Timeout: field(health, "Timeout"),
            Retries: field(health, "Retries"),
            StartPeriod: field(health, "StartPeriod"),
            ...(shape.healthcheck !== undefined && "StartInterval" in shape.healthcheck
              ? { StartInterval: field(health, "StartInterval") }
              : {}),
          },
        }
      : {}),
    ...("stopSignal" in shape
      ? { stopSignal: parseStopSignal(String(field(config, "StopSignal")))?.name }
      : {}),
    ...("stopTimeout" in shape ? { stopTimeout: field(config, "StopTimeout") } : {}),
    init: field(inspect, "HostConfig", "Init"),
    ...("memory" in shape ? { memory: field(inspect, "HostConfig", "Memory") } : {}),
    networks: Object.fromEntries(
      entries(field(inspect, "NetworkSettings", "Networks")).map(([name, network]) => [
        name,
        [...argv(field(network, "Aliases")), ...argv(field(network, "DNSNames"))],
      ]),
    ),
  };
};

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
  lowPort: (inspect) => {
    expect(field(inspect, "Config", "User")).toBe("65534:65534");
    expect(field(inspect, "State", "Running")).toBe(true);
  },
  // Podman reports the signal number; Docker keeps the name it was sent.
  stop: (inspect, kind) => {
    expect(field(inspect, "Config", "StopSignal")).toBe(kind === "lando" ? "2" : "SIGINT");
    expect(field(inspect, "Config", "StopTimeout")).toBe(7);
  },
  supervisedPlan: (inspect) =>
    expect(field(inspect, "Config", "Entrypoint")).toEqual([
      CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE,
      "service-run",
      "--stop-signal",
      "15",
      "--stop-timeout",
      "10",
      "--",
      "/usr/bin/env",
    ]),
  supervisedImage: (inspect) => expect(argv(field(inspect, "Config", "Entrypoint")).at(-1)).toBe("--"),
  assigned: (inspect) =>
    expect(Number(field(inspect, "NetworkSettings", "Ports", "8081/tcp", "0", "HostPort"))).toBeGreaterThan(
      0,
    ),
  storage: (inspect) => {
    expect(field(inspect, "HostConfig", "Memory")).toBe(MEMORY_LIMIT);
    expect(list(field(inspect, "Mounts")).map((mount) => field(mount, "Destination"))).toEqual(
      expect.arrayContaining(["/srv/dir", "/srv/data", "/etc/app.ini"]),
    );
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
          : makeDockerApiClient({ host: target.socket, transport: { kind: "socket" } }, ctx);
      const { request, stream } = api;
      if (request === undefined || stream === undefined) throw new TypeError("Missing engine API");
      const dialect = target.kind === "lando" ? libpodLifecycleDialect : dockerLifecycleDialect;
      await withLiveDataRoot(
        { api, prefix: "lando-create-roundtrip-", providerId: provider },
        async (liveRoot) => {
          const root = liveRoot.directory;
          const slug = `roundtrip-${crypto.randomUUID().slice(0, 12)}`;
          const service = (name: string, overrides: CaseFields): ServicePlan =>
            makeServicePlanFixture({
              name: ServiceName.make(name),
              type: "compose",
              provider,
              artifact: { kind: "ref", ref: image },
              command: ["tail", "-f", "/dev/null"],
              init: true,
              ...overrides,
            });
          const hostPort = hostPortBase + (target.kind === "docker" ? 1 : 0);
          await writeFile(join(root, "app.ini"), "mode=roundtrip\n");
          const store = `${slug}-data`;
          const corpus: Record<Case, CaseFields> = {
            ipv6: ipv6("0:0:0:0:0:0:0:1", hostPort),
            storage: storage(root, store),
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
          const created: AppPlan = makeExecutableAppPlanFixture({
            id: AppId.make(slug),
            slug,
            name: slug,
            root: liveRoot.appRoot,
            identity: liveRoot.identityFor(),
            networking: liveRoot.networkingFor(slug, Object.keys(corpus), false),
            provider,
            services: Object.fromEntries(
              Object.entries(corpus).map(([name, fields]) => [name, service(name, fields)]),
            ),
            stores: [{ name: store, scope: "app", kind: "data" }],
          });
          const apply = { api, ctx, dialect, userDataRoot: join(root, "data") };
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
                yield* acquirePlanImages(created, api, {
                  ctx,
                  dialect: target.kind === "lando" ? libpodPullDialect : dockerPullDialect,
                });
                const first = yield* bringUp(created, { ...apply, ...helper });
                expect(first.services).toEqual(
                  Object.fromEntries(names.map((name) => [name, { action: "created" }])),
                );
                const before = yield* inspectAll;
                for (const [name, inspect] of before) evidence[name](inspect, target.kind, hostPort);

                // Each description reports what the engine created from the request apply sent.
                const imageConfig = field(
                  JSON.parse(
                    (yield* request({ method: "GET", path: `/images/${encodeURIComponent(image)}/json` }))
                      .body,
                  ),
                  "Config",
                );
                const imageFacts = {
                  entrypoint: argv(field(imageConfig, "Entrypoint")),
                  cmd: argv(field(imageConfig, "Cmd")),
                  env: argv(field(imageConfig, "Env")),
                  pinnedHostPorts: new Set([hostPort]),
                };
                for (const [name, inspect] of before) {
                  const service = created.services[ServiceName.make(name)];
                  if (service === undefined) throw new TypeError(`Missing corpus service ${name}`);
                  const described = describeServiceCreate(created, service, dialect);
                  if (described.status !== "described") throw new TypeError(`${name} was not described`);
                  const shape = describedAsInspected(described, imageFacts);
                  expect({
                    service: name,
                    ...inspectedAsDescribed(inspect, imageFacts, target.kind, shape),
                  }).toEqual({
                    service: name,
                    ...shape,
                  });
                }

                const identity = (inspect: unknown) => ({
                  id: field(inspect, "Id"),
                  createConfig: field(inspect, "Config", "Labels", CREATE_CONFIG_LABEL),
                });
                const compressed = {
                  ...created,
                  services: { ...created.services, ipv6: service("ipv6", ipv6("::1", hostPort)) },
                };
                for (const replan of [created, compressed]) {
                  const again = yield* bringUp(replan, { ...apply, ...helper });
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
      );
    },
    120_000,
  );
}
