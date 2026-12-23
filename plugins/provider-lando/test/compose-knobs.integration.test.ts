import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { containerHelperTestOptions } from "@lando/container-runtime/testing/exec-supervision";
import { withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, makePodmanApiClient } from "@lando/provider-lando";
import {
  AppId,
  type AppPlan,
  ProviderId,
  type ServicePlan,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";

// Runtime counterpart to `compose-knobs-bringup.test.ts`. That suite pins the
// create-request body this provider sends; this one pins that Podman actually
// applied it to the resulting container.

const providerId = ProviderId.make("lando");
const liveSocketPath = process.env.LANDO_TEST_PODMAN_SOCKET ?? "";

const web: ServicePlan = makeServicePlanFixture({
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "-e", "setInterval(() => {}, 1000)"],
  extensions: {
    compose: {
      privileged: true,
      ulimits: { nofile: { soft: 20_000, hard: 40_000 } },
      extra_hosts: { "knob-check.lando": "10.42.0.9" },
    },
  },
});

const limited: ServicePlan = makeServicePlanFixture({
  ...web,
  extensions: {
    compose: {
      deploy: {
        resources: {
          limits: { memory: 134_217_728, cpus: "0.5", pids: 100 },
          reservations: { memory: 67_108_864 },
        },
      },
    },
  },
});

const makeLivePlan = (
  root: {
    readonly appRoot: AppPlan["root"];
    readonly uniqueName: (prefix: string) => string;
    readonly identityFor: () => AppPlan["identity"];
    readonly networkingFor: (slug: string, serviceNames: readonly string[]) => AppPlan["networking"];
  },
  service: ServicePlan,
): { readonly plan: AppPlan; readonly containerName: string } => {
  const slug = root.uniqueName("composeknobsapp");
  const plan = makeExecutableAppPlanFixture({
    id: AppId.make(slug),
    name: "Compose Knobs App",
    slug,
    root: root.appRoot,
    identity: root.identityFor(),
    networking: root.networkingFor(slug, [service.name]),
    provider: providerId,
    services: { [service.name]: service },
    primaryService: undefined,
  });
  return { plan, containerName: landoServiceContainerName(slug, service.name) };
};

// A container that has its own cgroup holds every requested limit in its cgroup files.
const expectedCgroupFiles = {
  "memory.max": "134217728",
  "pids.max": "100",
  "cpu.max": "50000 100000",
  "memory.low": "67108864",
} as const;

const readText = (path: string): Promise<string | undefined> =>
  readFile(path, "utf8").then(
    (text) => text.trim(),
    () => undefined,
  );

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

const ulimitNames = (ulimits: unknown): ReadonlyArray<string> =>
  Array.isArray(ulimits) ? ulimits.map((entry) => String(field(entry, "Name"))) : [];

describe("provider-lando Compose runtime knobs (live)", () => {
  test.skipIf(liveSocketPath.length === 0)(
    "Given privileged, ulimit, and host-entry knobs, when Podman creates the container, then inspect reports their live effects",
    async () => {
      const api = makePodmanApiClient(liveSocketPath);
      const liveRequest = api.request;
      if (liveRequest === undefined) throw new Error("live Podman client exposes no request transport");

      await withLiveDataRoot({ api, prefix: "lando-compose-knobs-" }, async (root) => {
        const { plan, containerName } = makeLivePlan(root, web);
        const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
        await Effect.runPromise(acquirePlanImages(plan, api));
        await Effect.runPromise(bringUp(plan, { api, ...helperOptions }));

        const response = await Effect.runPromise(
          liveRequest({ method: "GET", path: `/containers/${containerName}/json` }),
        );
        expect(response.status).toBe(200);
        const inspect: unknown = JSON.parse(response.body);
        const hostConfig = field(inspect, "HostConfig");

        expect(field(hostConfig, "Privileged")).toBe(true);

        // Podman reports ulimits under its own naming, so the knob's bounds are
        // pinned against whichever entry carries the requested `nofile` limit.
        const ulimits = field(hostConfig, "Ulimits");
        const nofile = Array.isArray(ulimits)
          ? ulimits.find((entry) => String(field(entry, "Name")).toLowerCase().includes("nofile"))
          : undefined;
        expect(nofile, `no nofile ulimit among ${ulimitNames(ulimits).join(", ")}`).toBeDefined();
        expect(field(nofile, "Soft")).toBe(20_000);
        expect(field(nofile, "Hard")).toBe(40_000);

        expect(field(hostConfig, "ExtraHosts")).toEqual(
          expect.arrayContaining(["knob-check.lando:10.42.0.9"]),
        );
        await Effect.runPromise(
          bringDown(plan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    60_000,
  );

  test.skipIf(liveSocketPath.length === 0)(
    "Given a service that authors no logging, when Podman creates the container, then its console log is capped at 30 MB",
    async () => {
      const api = makePodmanApiClient(liveSocketPath);
      const liveRequest = api.request;
      if (liveRequest === undefined) throw new Error("live Podman client exposes no request transport");

      await withLiveDataRoot({ api, prefix: "lando-compose-knobs-log-" }, async (root) => {
        const { plan, containerName } = makeLivePlan(root, web);
        const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
        await Effect.runPromise(acquirePlanImages(plan, api));
        await Effect.runPromise(bringUp(plan, { api, ...helperOptions }));

        // Podman's own inspect reports the cap; its Docker-compatible inspect leaves it out.
        const response = await Effect.runPromise(
          liveRequest({ method: "GET", path: `/libpod/containers/${containerName}/json` }),
        );
        expect(response.status).toBe(200);
        const inspect: unknown = JSON.parse(response.body);
        expect(field(field(field(inspect, "HostConfig"), "LogConfig"), "Size")).toBe("30MB");
        await Effect.runPromise(
          bringDown(plan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    60_000,
  );

  test.skipIf(liveSocketPath.length === 0)(
    "Given deploy.resources, when Podman creates the container, then HostConfig carries every limit and a container with its own cgroup enforces them",
    async () => {
      const api = makePodmanApiClient(liveSocketPath);
      const liveRequest = api.request;
      if (liveRequest === undefined) throw new Error("live Podman client exposes no request transport");

      await withLiveDataRoot({ api, prefix: "lando-compose-knobs-limits-" }, async (root) => {
        const { plan: limitedPlan, containerName } = makeLivePlan(root, limited);
        const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
        await Effect.runPromise(acquirePlanImages(limitedPlan, api));
        await Effect.runPromise(bringUp(limitedPlan, { api, ...helperOptions }));

        const response = await Effect.runPromise(
          liveRequest({ method: "GET", path: `/containers/${containerName}/json` }),
        );
        expect(response.status).toBe(200);
        const inspect: unknown = JSON.parse(response.body);
        const hostConfig = field(inspect, "HostConfig");
        expect(field(hostConfig, "Memory")).toBe(134_217_728);
        expect(field(hostConfig, "NanoCpus")).toBe(500_000_000);
        expect(field(hostConfig, "PidsLimit")).toBe(100);
        expect(field(hostConfig, "MemoryReservation")).toBe(67_108_864);

        // Enforcement needs a runtime service delegated to the user; the managed Linux launcher
        // provides one, an arbitrary test socket may not. Read the cgroup back when the container
        // got its own.
        const pid = field(field(inspect, "State"), "Pid");
        const id = String(field(inspect, "Id"));
        const cgroup = (await readText(`/proc/${String(pid)}/cgroup`))
          ?.split("\n")
          .find((line) => line.startsWith("0::"))
          ?.slice(3);
        if (cgroup?.includes(id) === true) {
          for (const [file, value] of Object.entries(expectedCgroupFiles)) {
            expect(await readText(`/sys/fs/cgroup${cgroup}/${file}`)).toBe(value);
          }
        }
        await Effect.runPromise(
          bringDown(limitedPlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    60_000,
  );
});
