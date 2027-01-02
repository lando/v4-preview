import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppPlan,
  PortablePath,
  type ServiceCreateDescription,
  ServiceName,
  type ServicePlan,
  landoNetworkingPlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "../src/command-supervision.ts";
import { CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE } from "../src/container-helper.ts";
import { type LifecycleDialect, dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import type { EngineHttpRequest } from "../src/engine-api.ts";
import { ENVIRONMENT_PATH_ENTRIES_EXTENSION_KEY } from "../src/environment-path-entries.ts";
import { APP_LABEL } from "../src/labels.ts";
import { describeServiceCreate } from "../src/service-create-description.ts";
import { field, networkApi, networkPlan } from "./authored-network-fixture.ts";
import { bringUp } from "./support/service-creation.ts";

const ctx = { providerId: "podman", remediation: "Retry.", env: {} } as const;
const IMAGE_ENTRYPOINT = ["docker-entrypoint.sh", "--image-flag"];
const PINNED_HOST_PORT = 18_080;
const authoredLabels = { "com.example.team": "web", [APP_LABEL]: "spoofed-app" };

type CaseFields = Partial<
  Pick<
    ServicePlan,
    | "command"
    | "endpoints"
    | "entrypoint"
    | "environment"
    | "extensions"
    | "healthcheck"
    | "init"
    | "mounts"
    | "user"
    | "workingDirectory"
  >
>;

const corpus = (fileSource: string): Readonly<Record<string, CaseFields>> => ({
  web: {
    entrypoint: ["/app/start.sh", "--flag"],
    command: ["serve"],
    environment: { PLAIN: "literal", TOKEN: { _tag: "SecretRef", reference: "API_TOKEN" } },
    endpoints: [
      { kind: "published", protocol: "http", port: 8080, publication: { hostPort: PINNED_HOST_PORT } },
      { kind: "published", protocol: "udp", port: 5353, publication: { bindAddress: "0.0.0.0" } },
      { kind: "internal", protocol: "tcp", port: 9000 },
    ],
    mounts: [
      {
        type: "bind",
        source: fileSource,
        target: PortablePath.make("/etc/app.ini"),
        readOnly: true,
        realization: "passthrough",
        createHostPath: false,
        fileMode: 0o440,
        origin: "authored",
        relativeTo: "app",
      },
    ],
    extensions: {
      [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run",
      compose: { labels: authoredLabels, stop_signal: "SIGINT", stop_grace_period: "4s" },
    },
  },
  worker: {
    command: "node worker.js",
    extensions: {
      [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run",
      [ENVIRONMENT_PATH_ENTRIES_EXTENSION_KEY]: { APP_PATH: "/lando" },
      compose: { deploy: { resources: { limits: { memory: "64m", pids: 50 } } } },
    },
  },
  plain: {
    entrypoint: "/bin/sh",
    user: "65534:65534",
    workingDirectory: PortablePath.make("/srv"),
    init: true,
    healthcheck: {
      kind: "command",
      command: ["true"],
      intervalSeconds: 1.001,
      timeoutSeconds: 2,
      retries: 3,
    },
    mounts: [
      { type: "tmpfs", target: PortablePath.make("/scratch"), readOnly: false, options: "size=8m,mode=1777" },
      {
        type: "inline",
        target: PortablePath.make("/usr/local/etc/php/conf.d/lando.ini"),
        content: "memory_limit = 512M\n",
        mode: 0o444,
        readOnly: true,
        origin: "service",
      },
    ],
    extensions: { compose: { stop_signal: "SIGQUIT", stop_grace_period: "7s" } },
  },
});

const planFor = (fileSource: string): AppPlan => {
  const template = networkPlan.services[ServiceName.make("web")];
  if (template === undefined) throw new TypeError("Missing fixture service");
  const services = Object.entries(corpus(fileSource)).map(
    ([name, fields]): ServicePlan =>
      makeServicePlanFixture({ ...template, name: ServiceName.make(name), ...fields }),
  );
  return makeAppPlanFixture({
    ...networkPlan,
    services: Object.fromEntries(services.map((service) => [service.name, service])),
    networking: landoNetworkingPlan({
      slug: networkPlan.slug,
      serviceNames: services.map(({ name }) => name),
      sharedCrossAppNetwork: true,
      bridgeAliases: { web: ["frontend"] },
      authoredNetworks: [
        { key: "private", external: false, driver: "macvlan", members: { web: ["private-web"] } },
        { key: "sibling", external: true, name: "sibling net", members: { web: ["public-web"] } },
      ],
    }),
    primaryService: networkPlan.primaryService,
  });
};

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};

/**
 * The parts of a captured create request (and the connects that follow it) a description
 * reports, read in the description's vocabulary from the wire alone.
 */
const requestFacts = (
  create: EngineHttpRequest,
  connects: ReadonlyArray<EngineHttpRequest>,
  service: ServicePlan,
  networkNames: ReadonlyMap<string, string>,
) => {
  const body = create.body;
  const hostConfig = record(field(body, "HostConfig"));
  const entrypoint = strings(field(body, "Entrypoint"));
  const supervised = entrypoint[0] === CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE;
  const separator = entrypoint.indexOf("--");
  const wrapsImage = supervised && service.entrypoint === undefined;
  const labels = record(field(body, "Labels"));
  const userLabels = Object.entries(authoredLabels).flatMap(([name, value]) =>
    labels[name] === value ? [name] : [],
  );
  const healthcheck = record(field(body, "Healthcheck"));
  const ports = Object.entries(record(hostConfig.PortBindings)).flatMap(([key, bindings]) =>
    (Array.isArray(bindings) ? bindings : []).map((binding) => {
      const [port, protocol] = key.split("/");
      const hostPort = Number(field(binding, "HostPort"));
      return {
        containerPort: Number(port),
        protocol,
        bindAddress: field(binding, "HostIp"),
        hostPort: hostPort === PINNED_HOST_PORT ? hostPort : "assigned-at-start",
      };
    }),
  );
  const boundSources = new Map([
    ...strings(hostConfig.Binds).map((bind): [string, string] => [
      bind.split(":")[1] ?? "",
      bind.split(":")[0] ?? "",
    ]),
    ...(Array.isArray(hostConfig.Mounts) ? hostConfig.Mounts : []).map((mount): [string, unknown] => [
      String(field(mount, "Target")),
      field(mount, "Source"),
    ]),
  ]);
  // A file-mode bind or an inline file reaches the container as a private copy staged at start.
  const staged = service.mounts.some(
    (mount) =>
      mount.type === "inline" ||
      (mount.type === "bind" &&
        mount.fileMode !== undefined &&
        boundSources.get(mount.target) !== mount.source),
  );
  const memory = hostConfig.Memory;
  const pids = hostConfig.PidsLimit;
  return {
    name: new URL(`http://engine${create.path}`).searchParams.get("name"),
    hostname: field(body, "Hostname"),
    entrypoint: wrapsImage ? entrypoint.slice(0, separator + 1) : entrypoint,
    imageEntrypoint: wrapsImage ? entrypoint.slice(separator + 1) : [],
    command: strings(field(body, "Cmd")),
    user: field(body, "User"),
    workingDir: field(body, "WorkingDir"),
    environment: strings(field(body, "Env")).map((entry) => entry.slice(0, entry.indexOf("="))),
    labels: { user: userLabels, lando: Object.keys(labels).length - userLabels.length },
    exposedPorts: Object.keys(record(field(body, "ExposedPorts"))),
    ports,
    tmpfs: Object.entries(record(hostConfig.Tmpfs)).map(([target, options]) => ({ target, options })),
    healthcheck: {
      interval: healthcheck.Interval,
      timeout: healthcheck.Timeout,
      retries: healthcheck.Retries,
    },
    stop: {
      signal: field(body, "StopSignal"),
      gracePeriodSeconds: field(body, "StopTimeout"),
      enforcedBy: supervised ? "lando-service-run" : "engine",
    },
    init: hostConfig.Init,
    resources: {
      ...(memory === undefined ? {} : { memoryBytes: memory }),
      ...(pids === undefined ? {} : { pidsLimit: pids }),
    },
    networks: [
      ...Object.entries(record(field(field(body, "NetworkingConfig"), "EndpointsConfig"))).map(
        ([name, config]) => ({ name, aliases: strings(field(config, "Aliases")) }),
      ),
      ...connects.map((connect) => ({
        name:
          networkNames.get(decodeURIComponent(connect.path.split("/")[2] ?? "")) ??
          decodeURIComponent(connect.path.split("/")[2] ?? ""),
        aliases: strings(field(field(connect.body, "EndpointConfig"), "Aliases")),
      })),
    ],
    completedAtStart: [
      ...(wrapsImage ? ["image-entrypoint"] : []),
      ...(supervised ? ["helper-bind"] : []),
      ...(ports.some(({ hostPort }) => hostPort === "assigned-at-start") ? ["assigned-host-ports"] : []),
      ...(staged ? ["private-file-copies"] : []),
    ],
  };
};

// Completions a request shows on the wire; resolved environment values leave no trace there.
const WIRE_COMPLETIONS: ReadonlySet<string> = new Set([
  "image-entrypoint",
  "helper-bind",
  "assigned-host-ports",
  "private-file-copies",
]);

const descriptionFacts = (described: ServiceCreateDescription) => ({
  name: described.name,
  hostname: described.hostname,
  entrypoint: described.entrypoint ?? [],
  imageEntrypoint: described.supervision?.wraps === "image" ? IMAGE_ENTRYPOINT : [],
  command: described.command ?? [],
  user: described.user,
  workingDir: described.workingDir,
  environment: described.environment.map(({ name }) => name),
  labels: described.labels,
  exposedPorts: described.exposedPorts,
  ports: described.ports,
  tmpfs: described.tmpfs,
  healthcheck:
    described.healthcheck.source === "plan"
      ? {
          interval: described.healthcheck.interval.nanoseconds,
          timeout: described.healthcheck.timeout.nanoseconds,
          retries: described.healthcheck.retries,
        }
      : { interval: undefined, timeout: undefined, retries: undefined },
  stop: described.stop,
  init: described.init,
  resources: described.resources ?? {},
  networks: described.networks,
  completedAtStart: described.completedAtStart.filter((fact) => WIRE_COMPLETIONS.has(fact)),
});

const createAll = async (plan: AppPlan, dialect: LifecycleDialect, dataRoot: string) => {
  const fake = networkApi();
  const request = fake.api.request;
  if (request === undefined) throw new TypeError("Missing engine API");
  const api = {
    ...fake.api,
    request: (input: EngineHttpRequest) =>
      input.method === "GET" && input.path.startsWith("/images/")
        ? Effect.succeed({ status: 200, body: JSON.stringify({ Config: { Entrypoint: IMAGE_ENTRYPOINT } }) })
        : request(input),
  };
  await Effect.runPromise(
    bringUp(plan, {
      api,
      ctx,
      dialect,
      userDataRoot: dataRoot,
      probeBind: () => Effect.succeed({ kind: "success" }),
      resolveServiceEnvironment: (service) =>
        Effect.succeed(
          Object.fromEntries(
            Object.entries(service.environment).map(([name, value]) => [
              name,
              typeof value === "string" ? value : "resolved",
            ]),
          ),
        ),
    }),
  );
  return fake.requests;
};

describe("the create-config view and the create request agree", () => {
  for (const dialect of [libpodLifecycleDialect, dockerLifecycleDialect]) {
    test(`${dialect.engine}: every service's description matches the request apply sends`, async () => {
      // Given a corpus covering supervision, ports, networks, labels, env kinds, a staged file, and knobs
      const root = await mkdtemp(join(tmpdir(), "lando-create-parity-"));
      try {
        const fileSource = join(root, "app.ini");
        await writeFile(fileSource, "mode=parity\n");
        const plan = planFor(fileSource);
        // When the provider creates every container
        const requests = await createAll(plan, dialect, join(root, "data"));
        // Then each description reports what its create request and network connects carry
        const owned = new Map([
          ["owned-app-bridge", "lando-networks"],
          ["owned-authored-network", "lando-networks_private"],
        ]);
        for (const service of Object.values(plan.services)) {
          const described = describeServiceCreate(plan, service, dialect);
          if (described.status !== "described") throw new TypeError(`${service.name} was not described`);
          const create = requests.find(
            (request) =>
              request.path.startsWith("/containers/create?") &&
              new URL(`http://engine${request.path}`).searchParams.get("name") === described.name,
          );
          if (create === undefined) throw new TypeError(`${service.name} was not created`);
          const connects = requests.filter(
            (request) =>
              request.path.endsWith("/connect") && field(request.body, "Container") === described.name,
          );
          expect<unknown>(requestFacts(create, connects, service, owned)).toEqual(
            descriptionFacts(described),
          );
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});
