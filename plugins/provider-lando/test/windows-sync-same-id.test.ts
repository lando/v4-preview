import { expect, test } from "bun:test";
import { volumeWitnessImage } from "@lando/container-runtime/data-plane";
import type { EngineHttpRequest, PodmanApiClient } from "@lando/container-runtime/engine-api";
import { containerHostConfigFragment } from "@lando/container-runtime/plan";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  SCRATCH_PLAN_EXTENSION_KEY,
  ServiceName,
  appliedPlanRecord,
  fileSyncVolumeName,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { makeRuntimeProvider } from "./provider-fixture.ts";

const id = AppId.make("scratch-shop-a1b2c3");
const web = ServiceName.make("web");
const provider = ProviderId.make("lando");
const imageId = `sha256:${"b".repeat(64)}`;

const makePlan = (kind: "user" | "scratch"): AppPlan => {
  const root = AbsolutePath.make(`C:\\Users\\me\\${kind}`);
  const extensions = kind === "scratch" ? { [SCRATCH_PLAN_EXTENSION_KEY]: { id } } : {};
  return makeAppPlanFixture({
    id,
    name: id,
    slug: id,
    root,
    provider,
    extensions,
    services: {
      [web]: makeServicePlanFixture({
        name: web,
        type: "node",
        provider,
        artifact: { kind: "ref", ref: "node:22-alpine" },
        mounts: [
          {
            type: "bind",
            role: "app",
            source: root,
            target: PortablePath.make("/app"),
            readOnly: false,
            realization: "accelerated",
            excludes: [],
            includes: [],
            mountKey: "app-mount",
          },
        ],
      }),
    },
    fileSync: [
      {
        engineId: "mutagen",
        session: {
          app: { kind, id, root },
          service: web,
          mountKey: "app-mount",
          source: root,
          target: {
            _tag: "volume",
            name: fileSyncVolumeName({ slug: id, extensions }, web, "app-mount"),
            path: PortablePath.make("/app"),
          },
          mode: "two-way-safe",
          excludes: [".git"],
        },
      },
    ],
    primaryService: undefined,
  });
};

/** Volumes and containers by name, as the managed machine's Podman would hold them. */
const makePodman = () => {
  const volumes = new Map<string, Record<string, unknown>>();
  const containers = new Map<string, Record<string, unknown> & { Id: string }>();
  const answer = (request: EngineHttpRequest): { status: number; body?: unknown } => {
    const { method } = request;
    const url = new URL(`http://podman.test${request.path.replace(/^\/libpod/u, "")}`);
    const [, kind, encoded = "", action] = url.pathname.split("/");
    const name = decodeURIComponent(encoded);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const container = containers.get(name) ?? [...containers.values()].find(({ Id }) => Id === name);
    if (method === "GET" && kind === "images")
      return { status: 200, body: { Id: imageId, RepoDigests: [volumeWitnessImage.ref] } };
    if (method === "GET" && kind === "volumes")
      return volumes.has(name) ? { status: 200, body: volumes.get(name) } : { status: 404 };
    if (method === "POST" && url.pathname === "/volumes/create") {
      const volume = { ...body, CreatedAt: "2026-09-23T00:00:00Z" };
      volumes.set(String(body.Name), volume);
      return { status: 201, body: volume };
    }
    if (method === "POST" && url.pathname === "/containers/create") {
      const created = url.searchParams.get("name") ?? "";
      const { Entrypoint, Cmd, User, Labels, Image } = body;
      const { Binds, NetworkMode, RestartPolicy } = body.HostConfig as Record<string, unknown>;
      const Id = `${created}-id`;
      containers.set(created, {
        Id,
        Name: `/${created}`,
        Image: imageId,
        Config: { Image, Entrypoint, Cmd, User, Labels },
        HostConfig: { NetworkMode, RestartPolicy },
        Mounts: [
          { Type: "volume", Name: (Binds as string[])[0]?.split(":")[0], Destination: "/sync", RW: true },
        ],
        State: { Running: false },
      });
      return { status: 201, body: { Id } };
    }
    // The helper's volume-root `chown`.
    if (method === "POST" && action === "exec") return { status: 201, body: { Id: "chown" } };
    if (kind === "exec")
      return method === "POST" ? { status: 204 } : { status: 200, body: { Running: false, ExitCode: 0 } };
    if (kind === "containers" && container === undefined) return { status: 404 };
    if (method === "GET" && kind === "containers" && action === "json")
      return { status: 200, body: container };
    if (method === "POST" && action === "start" && container !== undefined) {
      container.State = { Running: true };
      return { status: 204 };
    }
    throw new Error(`Unexpected Podman request: ${method} ${request.path}`);
  };
  const api: PodmanApiClient = {
    info: Effect.succeed({ host: { arch: "x64" } }),
    ping: Effect.void,
    request: (request) =>
      Effect.sync(() => {
        const { status, body } = answer(request);
        return { status, body: JSON.stringify(body ?? {}) };
      }),
  };
  return { api, volumes, containers };
};

test("a scratch app and a user app named like its id sync into separate volumes", async () => {
  const podman = makePodman();
  const runtime = await Effect.runPromise(
    makeRuntimeProvider({
      platform: "win32",
      providerSocketPath: "\\\\.\\pipe\\podman-lando",
      podmanApi: podman.api,
      podmanMachine: {
        inspect: Effect.succeed("running"),
        createdAt: Effect.succeed("created"),
        create: Effect.void,
        start: Effect.void,
        stop: Effect.void,
        upgrade: Effect.void,
        teardown: Effect.void,
      },
      sanitizeAppliedPlan: appliedPlanRecord,
    }),
  );
  const { prepareFileSyncTargets } = runtime;
  if (prepareFileSyncTargets === undefined) throw new Error("expected managed Windows sync targets");
  const prepare = async (plan: AppPlan) => {
    const { targets } = await Effect.runPromise(prepareFileSyncTargets(plan));
    const endpoint = targets[0]?.endpoint;
    if (endpoint?._tag !== "container") throw new Error("expected one container endpoint");
    return endpoint;
  };
  const mounted = (plan: AppPlan) => {
    const service = plan.services[web];
    if (service === undefined) throw new Error("expected a planned web service");
    const { Binds } = Result.getOrThrow(containerHostConfigFragment(plan, service));
    return (Binds as string[]).find((bind) => bind.includes(":/app"))?.split(":")[0];
  };

  const [userPlan, scratchPlan] = [makePlan("user"), makePlan("scratch")];
  const user = await prepare(userPlan);
  const scratch = await prepare(scratchPlan);

  expect(user.volumeName).toBe(`${id}-web-app-mount`);
  expect(user.volumeName).toBe(mounted(userPlan) ?? "no volume");
  expect(scratch.volumeName).toBe(mounted(scratchPlan) ?? "no volume");
  expect(scratch.volumeName).not.toBe(user.volumeName);
  expect(scratch.containerId).not.toBe(user.containerId);
  expect([...podman.volumes.keys()].sort()).toEqual([scratch.volumeName, user.volumeName].sort());

  // Each app still finds its own helper once the other has recorded one.
  expect((await prepare(userPlan)).containerId).toBe(user.containerId);
  expect((await prepare(scratchPlan)).containerId).toBe(scratch.containerId);
  expect(podman.containers.size).toBe(2);
});
