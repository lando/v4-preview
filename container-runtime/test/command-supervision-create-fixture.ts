import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  type ServicePlan,
  ServicePlan as ServicePlanSchema,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import { Effect, Schema, Stream } from "effect";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "../src/command-supervision.ts";
import { CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE } from "../src/container-helper.ts";
import type { EngineHttpApi, EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";
import { field } from "./authored-network-fixture.ts";
import { ownedNetworkInspection } from "./network-inspection-fixture.ts";

export const ctx = { providerId: "podman", remediation: "Retry.", env: {} } as const;
const providerId = ProviderId.make("podman");
const metadata = {
  resolvedAt: "2026-11-01T00:00:00Z",
  source: "container-runtime/command-supervision-create.test.ts",
  runtime: 4 as const,
};

export const servicePlan = (overrides: Readonly<Record<string, unknown>> = {}): ServicePlan =>
  Schema.decodeUnknownSync(ServicePlanSchema)({
    name: "web",
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "node:22-alpine" },
    environment: {},
    mounts: [],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata,
    extensions: { [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run" },
    ...overrides,
  });

export const planFor = (service: ServicePlan): AppPlan => ({
  valueModel: 1,
  id: AppId.make("supervision-create"),
  name: "Supervision Create",
  slug: "supervision-create",
  root: AbsolutePath.make("/tmp/supervision-create"),
  provider: providerId,
  services: { [service.name]: service },
  routes: [],
  stores: [],
  fileSync: [],
  metadata: service.metadata,
  extensions: {},
});

export const containerName = (service: ServicePlan) =>
  landoServiceContainerName("supervision-create", service.name);

export const fakeApi = (
  plan: AppPlan,
  options: {
    readonly image?: EngineHttpResponse | (() => EngineHttpResponse);
    readonly existing?: ReadonlyArray<string>;
    readonly existingLabels?: unknown;
    readonly firstCreateMissingImage?: boolean;
    readonly firstStartBindRejection?: boolean;
  } = {},
) => {
  const requests: EngineHttpRequest[] = [];
  let createdOnce = false;
  let startedOnce = false;
  const containers = new Map<string, { readonly id: string; readonly labels: unknown; running: boolean }>();
  for (const name of options.existing ?? [])
    containers.set(name, { id: `id-${name}`, labels: options.existingLabels ?? {}, running: true });
  const nameFor = (ref: string): string | undefined => {
    if (containers.has(ref)) return ref;
    for (const [name, entry] of containers) if (entry.id === ref) return name;
    return undefined;
  };
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync((): EngineHttpResponse => {
        requests.push(request);
        const { method, path } = request;
        if (method === "GET" && path.startsWith("/containers/json?")) return { status: 200, body: "[]" };
        if (method === "GET" && /^\/images\/.+\/json$/u.test(path)) {
          const image = typeof options.image === "function" ? options.image() : options.image;
          return (
            image ?? {
              status: 200,
              body: JSON.stringify({ Config: { User: "node", Entrypoint: ["docker-entrypoint.sh"] } }),
            }
          );
        }
        if (method === "GET" && path.startsWith("/networks/")) {
          const name = decodeURIComponent(path.slice("/networks/".length));
          return { status: 200, body: JSON.stringify(ownedNetworkInspection(plan, name)) };
        }
        if (method === "POST" && path.startsWith("/containers/create?")) {
          if (options.firstCreateMissingImage === true && !createdOnce) {
            createdOnce = true;
            return { status: 404, body: '{"message":"no such image"}' };
          }
          const name = new URL(`http://engine${path}`).searchParams.get("name") ?? "";
          containers.set(name, { id: `id-${name}`, labels: field(request.body, "Labels"), running: false });
          return { status: 201, body: JSON.stringify({ Id: `id-${name}` }) };
        }
        const match = /^\/containers\/([^/?]+)(?:\/(json|start|stop|wait))?/u.exec(path);
        const name = match?.[1] === undefined ? undefined : nameFor(decodeURIComponent(match[1]));
        const entry = name === undefined ? undefined : containers.get(name);
        if (method === "POST" && match?.[2] === "start" && entry !== undefined) {
          if (options.firstStartBindRejection === true && !startedOnce) {
            startedOnce = true;
            return { status: 500, body: '{"message":"bind: address already in use"}' };
          }
          entry.running = true;
          return { status: 204, body: "" };
        }
        if (method === "POST" && match?.[2] === "wait") return { status: 200, body: "0" };
        if (method === "GET" && match?.[2] === "json") {
          return entry === undefined
            ? { status: 404, body: "{}" }
            : {
                status: 200,
                body: JSON.stringify({
                  Id: entry.id,
                  Config: { Labels: entry.labels },
                  State: { Running: entry.running, Status: entry.running ? "running" : "created" },
                }),
              };
        }
        if (method === "DELETE") {
          if (name !== undefined) containers.delete(name);
          return { status: 204, body: "" };
        }
        return { status: 204, body: "" };
      }),
    stream: () => Stream.empty,
  };
  return { api, requests, containers };
};

export const createBody = (requests: ReadonlyArray<EngineHttpRequest>, name: string) => {
  const create = requests.findLast(
    (request) =>
      request.method === "POST" &&
      request.path.startsWith("/containers/create?") &&
      request.path.includes(`name=${name}`),
  );
  if (create === undefined) throw new TypeError(`No create request for ${name}`);
  return create.body as Record<string, unknown>;
};

export const supervisorEntrypoint = (signal: number, timeout: number, ...inherited: string[]) => [
  CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE,
  "service-run",
  "--stop-signal",
  String(signal),
  "--stop-timeout",
  String(timeout),
  "--",
  ...inherited,
];
