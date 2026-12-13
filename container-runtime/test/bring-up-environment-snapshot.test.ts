import { expect, test } from "bun:test";
import { ServiceStartError } from "@lando/sdk/errors";
import { AppId, PortablePath, ProviderId, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import type { EngineHttpApi } from "../src/engine-api.ts";
import { ownedNetworkInspection } from "./network-inspection-fixture.ts";
import { FakeEngine } from "./support/fake-engine.ts";
import { json } from "./support/fake-engine-state.ts";
import { bringUp, commonContainerLabels } from "./support/service-creation.ts";

const provider = ProviderId.make("podman");
const name = ServiceName.make("sshd");
const containerName = "lando-environment-snapshot--sshd";
const target = "/etc/lando-service-environment";
const secret = "snapshot canary with a space";
const projectUser = { name: "www-data", uid: 33, gid: 34 };
const mount = (target: string) => ({
  type: "bind" as const,
  target: PortablePath.make(target),
  source: "/tmp/authored",
  readOnly: true,
  realization: "passthrough" as const,
});

type FixtureOptions = {
  readonly service?: Partial<ServicePlan>;
  readonly readonlyRootfs?: boolean;
  readonly imageVolume?: string;
  readonly status?: "created" | "running" | "exited";
  readonly createConflict?: boolean;
};

const fixture = ({
  service: overrides,
  readonlyRootfs,
  imageVolume,
  status,
  createConflict,
}: FixtureOptions = {}) => {
  const service = makeServicePlanFixture({
    name,
    type: "generic",
    provider,
    artifact: { kind: "ref", ref: "fixture" },
    command: ["sshd", "-D"],
    projectUser,
    environment: { APP_CANARY: secret },
    ...overrides,
  });
  const plan = makeExecutableAppPlanFixture({
    id: AppId.make("environment-snapshot"),
    slug: "environment-snapshot",
    provider,
    services: { [name]: service },
    networking: { perAppBridge: { name: "snapshot-network", driver: "bridge" } },
    primaryService: undefined,
  });
  const engine = new FakeEngine();
  engine.assets.images.set("fixture", { Id: "sha256:image", Size: 1, Config: { Labels: {} } });
  const seedContainer = () =>
    engine.seedContainer(containerName, { Image: "fixture", Labels: commonContainerLabels(plan, service) });
  if (status !== undefined && createConflict !== true) {
    seedContainer();
    const container = engine.containers.get(containerName);
    if (container === undefined) throw new TypeError("Missing seeded container");
    container.status = status;
  }
  const api: EngineHttpApi = {
    request: (request) => {
      if (request.method === "GET" && request.path.startsWith("/networks/"))
        return Effect.succeed(json(200, ownedNetworkInspection(plan, "snapshot-network")));
      if (request.method === "POST" && request.path.endsWith("/stop")) return Effect.succeed(json(204, {}));
      return Effect.suspend(() => {
        if (
          createConflict === true &&
          request.method === "POST" &&
          request.path.startsWith("/containers/create?")
        )
          seedContainer();
        return engine.request(request);
      }).pipe(
        Effect.orDie,
        Effect.map((response) => {
          if (
            response.status !== 200 ||
            request.method !== "GET" ||
            !request.path.startsWith("/containers/") ||
            !request.path.endsWith("/json")
          )
            return response;
          const ref = request.path.slice("/containers/".length, -"/json".length);
          const container = engine.containers.get(ref);
          if (container === undefined) return response;
          return json(200, {
            Id: container.id,
            Config: {
              ...container.config,
              Env: ["IMAGE_CANARY=yes", "PATH=/opt/php/bin:/bin", ...(container.config.Env ?? [])],
            },
            HostConfig: { ReadonlyRootfs: readonlyRootfs ?? false },
            Mounts: imageVolume === undefined ? [] : [{ Destination: imageVolume }],
            State: {
              Status: container.status,
              Running: container.status === "running",
              StartedAt: container.status === "created" ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:01Z",
            },
          });
        }),
      );
    },
  };
  const apply = bringUp(plan, {
    api,
    ctx: { providerId: provider, env: {}, remediation: "Retry." },
    platform: "linux",
    probeBind: () => Effect.succeed({ kind: "success" }),
  });
  return { engine, apply };
};

const text = (archive: Uint8Array, offset: number, size: number): string =>
  new TextDecoder().decode(archive.subarray(offset, offset + size)).split("\0")[0] ?? "";

test("installs the merged environment archive in the new container before first start", async () => {
  const { engine, apply } = fixture();
  let archiveAtStart: Uint8Array | undefined;
  engine.observers.set("container.start", () => {
    archiveAtStart = engine.containers.get(containerName)?.archives.get(target);
  });

  await Effect.runPromise(apply);

  if (archiveAtStart === undefined) throw new TypeError("The snapshot was missing when the engine started");
  const archive: Uint8Array = archiveAtStart;
  expect(engine.requests.filter(({ operation }) => operation === "archive.put")).toEqual([
    { operation: "archive.put", method: "PUT", path: "/containers/fake-container-1/archive?path=%2Fetc" },
  ]);
  expect(text(archive, 0, 100)).toBe("lando-service-environment");
  expect(Number.parseInt(text(archive, 100, 8), 8)).toBe(0o400);
  expect(Number.parseInt(text(archive, 108, 8), 8)).toBe(33);
  expect(Number.parseInt(text(archive, 116, 8), 8)).toBe(34);
  // Stamped with the delivery time, not the Unix epoch (2026-01-01 is a floor).
  expect(Number.parseInt(text(archive, 136, 12), 8)).toBeGreaterThan(1_767_225_600);
  expect(text(archive, 512, Number.parseInt(text(archive, 124, 12), 8))).toBe(
    "# lando service environment v1\nIMAGE_CANARY=yes\nPATH=/opt/php/bin:/bin\nAPP_CANARY=snapshot\\0040canary\\0040with\\0040a\\0040space\n",
  );
});

test.each([
  ["no Lando profile stub", { service: { mounts: [mount("/etc/profile.d")] } }],
  ["parked", { service: { parked: true } }],
  ["read-only root", { readonlyRootfs: true }],
  ["read-only plan", { service: { extensions: { compose: { read_only: "yes" } } } }],
  ["covered snapshot", { service: { mounts: [mount(target)] } }],
  ["image volume covering the snapshot", { imageVolume: "/etc" }],
  ["running", { status: "running" }],
  ["previously started", { status: "exited" }],
  ["409 adoption", { status: "created", createConflict: true }],
] satisfies ReadonlyArray<readonly [string, FixtureOptions]>)("skips delivery for %s", async (_, options) => {
  const { engine, apply } = fixture(options);

  await Effect.runPromise(apply);

  expect(engine.requests.filter(({ operation }) => operation === "archive.put")).toEqual([]);
  expect(engine.containers.get(containerName)?.status).toBe("running");
});

test("seeds an owned container that survived an interrupted create before start", async () => {
  const { engine, apply } = fixture({ status: "created" });

  await Effect.runPromise(apply);

  expect(engine.requests.filter(({ operation }) => operation === "container.create")).toEqual([]);
  expect(engine.containers.get(containerName)?.archives.has(target)).toBe(true);
});

test("installs the snapshot in the replacement before retrying a failed host-port bind", async () => {
  const { engine, apply } = fixture({
    service: {
      endpoints: [
        {
          kind: "published",
          protocol: "tcp",
          port: 22,
          publication: { bindAddress: "127.0.0.1" },
        },
      ],
    },
  });
  engine.fail("container.start", json(500, { message: "bind: address already in use" }));
  const archivesAtStart: Array<readonly [string, boolean]> = [];
  engine.observers.set("container.start", () => {
    const container = engine.containers.get(containerName);
    if (container !== undefined) archivesAtStart.push([container.id, container.archives.has(target)]);
  });

  await Effect.runPromise(apply);

  expect(archivesAtStart).toEqual([
    ["fake-container-1", true],
    ["fake-container-2", true],
  ]);
});

test("starts a container without a profile when /etc is absent", async () => {
  const { engine, apply } = fixture();
  engine.fail("archive.put", { status: 404, body: "" });

  await Effect.runPromise(apply);

  expect(engine.requests.filter(({ operation }) => operation === "archive.put")).toHaveLength(1);
  expect(engine.containers.get(containerName)?.status).toBe("running");
});

test.each([403, 500])(
  "rejects unexpected archive HTTP %i before starting without leaking environment bytes",
  async (status) => {
    const { engine, apply } = fixture();
    engine.fail("archive.put", json(status, { message: secret }));

    const error = await Effect.runPromise(Effect.flip(apply));

    if (!(error instanceof ServiceStartError)) throw error;
    expect(error.operation).toBe("bringUp.environmentSnapshot");
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(engine.requests.filter(({ operation }) => operation === "container.start")).toEqual([]);
    expect(engine.containers.get(containerName)?.status).toBe("created");
  },
);
