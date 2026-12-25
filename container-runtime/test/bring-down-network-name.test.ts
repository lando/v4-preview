import { expect, test } from "bun:test";
import { AbsolutePath, AppId, ProviderId, landoNetworkingPlan } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";

import { networkOwnershipLabels } from "../src/native-ownership.ts";
import { bringDown } from "../src/podman/bring-down.ts";
import { networkPlan } from "./authored-network-fixture.ts";

test.each([false, true])(
  "removes bridge and owned authored networks by verified id (bridge missing=%s)",
  async (bridgeMissing) => {
    // Given
    const plan = networkPlan;
    const requests: string[] = [];
    // When
    const result = await Effect.runPromise(
      bringDown(plan, {
        ctx: { providerId: "docker", remediation: "Retry.", env: {} },
        api: {
          request: (request) =>
            Effect.sync(() => {
              requests.push(`${request.method} ${request.path}`);
              if (request.method === "GET" && request.path.startsWith("/containers/json?"))
                return { status: 200, body: "[]" };
              if (request.path.startsWith("/containers/")) return { status: 404, body: "{}" };
              if (request.method === "DELETE") return { status: 204, body: "" };
              if (bridgeMissing && request.path === "/networks/lando-networks")
                return { status: 404, body: "{}" };
              return {
                status: 200,
                body: JSON.stringify({
                  Id: `verified-${request.path.slice(10)}`,
                  Labels: networkOwnershipLabels(plan),
                }),
              };
            }),
        },
      }),
    );
    // Then
    expect(result.changed).toBe(true);
    expect(requests.filter((request) => request.includes("/networks/"))).toEqual([
      "GET /networks/lando-networks",
      ...(bridgeMissing ? [] : ["DELETE /networks/verified-lando-networks"]),
      "GET /networks/lando-networks_private",
      "DELETE /networks/verified-lando-networks_private",
    ]);
  },
);

test("narrowed teardown retains authored networks with unselected members", async () => {
  // Given
  const networking = networkPlan.networking;
  if (networking === undefined) throw new TypeError("Missing networking fixture");
  const plan = {
    ...networkPlan,
    services: Object.fromEntries(Object.entries(networkPlan.services).filter(([name]) => name === "web")),
    networking: {
      ...networking,
      authoredNetworks: (networking.authoredNetworks ?? []).map((network) => ({
        ...network,
        members: { ...network.members, worker: { aliases: [] } },
      })),
    },
  };
  const requests: string[] = [];
  // When
  await Effect.runPromise(
    bringDown(plan, {
      ctx: { providerId: "docker", remediation: "Retry.", env: {} },
      api: {
        request: (request) =>
          Effect.sync(() => {
            requests.push(`${request.method} ${request.path}`);
            if (request.method === "GET" && request.path.startsWith("/containers/json?"))
              return { status: 200, body: "[]" };
            return { status: 404, body: "{}" };
          }),
      },
    }),
  );
  // Then
  expect(requests.filter((request) => request.includes("/networks/"))).toEqual([
    "GET /networks/lando-networks",
  ]);
});

const teardownWithMissingMember = async (options: {
  readonly recorded: readonly string[];
  readonly inUse?: boolean;
  readonly removeState?: boolean;
}) => {
  const networking = networkPlan.networking;
  if (networking === undefined) throw new TypeError("Missing networking fixture");
  const select = (names: readonly string[]) => ({
    ...networkPlan,
    services: Object.fromEntries(
      Object.entries(networkPlan.services).filter(([name]) => names.includes(name)),
    ),
    networking: {
      ...networking,
      authoredNetworks: (networking.authoredNetworks ?? []).map((network) => ({
        ...network,
        members: { ...network.members, worker: { aliases: [] } },
      })),
    },
  });
  const requests: string[] = [];
  const result = await Effect.runPromise(
    bringDown(select(["web"]), {
      ctx: { providerId: "docker", remediation: "Retry.", env: {} },
      recordedPlan: select(options.recorded),
      ...(options.removeState === undefined ? {} : { removeState: options.removeState }),
      api: {
        request: (request) =>
          Effect.sync(() => {
            requests.push(`${request.method} ${request.path}`);
            if (request.method === "GET" && request.path.startsWith("/containers/json?"))
              return { status: 200, body: "[]" };
            if (request.path === "/networks/lando-networks_private")
              return {
                status: 200,
                body: JSON.stringify({ Id: "private-id", Labels: networkOwnershipLabels(networkPlan) }),
              };
            if (request.method === "DELETE" && options.inUse)
              return { status: 403, body: '{"message":"network has active endpoints"}' };
            return request.method === "DELETE" ? { status: 204, body: "" } : { status: 404, body: "{}" };
          }),
      },
    }).pipe(Effect.result),
  );
  return { result, deleted: requests.filter((entry) => entry.startsWith("DELETE /networks/")) };
};

test("#2312 teardown removes an authored network whose missing member was never recorded", async () => {
  const { result, deleted } = await teardownWithMissingMember({ recorded: ["web"] });

  expect(Result.isSuccess(result)).toBe(true);
  expect(deleted).toEqual(["DELETE /networks/private-id"]);
});

test("a selected teardown keeps an authored network that a recorded sibling still uses", async () => {
  const { result, deleted } = await teardownWithMissingMember({ recorded: ["web", "worker"] });

  expect(Result.isSuccess(result)).toBe(true);
  expect(deleted).toEqual([]);
});

// Forgetting the record would leave nothing that names the network, so only a kept record may leave it.
test.each([
  { removeState: false, outcome: "Success" },
  { removeState: true, outcome: "Failure" },
] as const)(
  "#2312 such a network used by another container ends teardown in $outcome when removeState is $removeState",
  async ({ removeState, outcome }) => {
    const { result, deleted } = await teardownWithMissingMember({
      recorded: ["web"],
      inUse: true,
      removeState,
    });

    expect(result._tag).toBe(outcome);
    expect(deleted).toEqual(["DELETE /networks/private-id"]);
  },
);

test.each([
  { id: "global", removeState: false, outcome: "Success" },
  { id: "global", removeState: true, outcome: "Failure" },
  { id: "networks", removeState: false, outcome: "Failure" },
] as const)(
  "a network another container uses ends teardown of $id in $outcome when removeState is $removeState",
  async ({ id, removeState, outcome }) => {
    const plan = { ...networkPlan, id: AppId.make(id) };
    const result = await Effect.runPromise(
      bringDown(plan, {
        ctx: { providerId: "docker", remediation: "Retry.", env: {} },
        removeState,
        api: {
          request: (request) =>
            Effect.sync(() => {
              if (request.method === "GET" && request.path.startsWith("/containers/json?"))
                return { status: 200, body: "[]" };
              if (request.path === "/networks/lando-networks_private")
                return {
                  status: 200,
                  body: JSON.stringify({ Id: "private-id", Labels: networkOwnershipLabels(plan) }),
                };
              return request.method === "DELETE"
                ? { status: 409, body: '{"message":"network is in use"}' }
                : { status: 404, body: "{}" };
            }),
        },
      }).pipe(Effect.result),
    );

    expect(result._tag).toBe(outcome);
  },
);

test.each([{ Labels: {} }, { Labels: null }, {}])(
  "planful teardown refuses unlabeled authored networks: %j",
  async (legacy) => {
    // Given
    const requests: string[] = [];
    // When
    const result = await Effect.runPromise(
      bringDown(networkPlan, {
        ctx: { providerId: "docker", remediation: "Retry.", env: {} },
        api: {
          request: (request) =>
            Effect.sync(() => {
              requests.push(`${request.method} ${request.path}`);
              if (request.method === "GET" && request.path.startsWith("/containers/json?"))
                return { status: 200, body: "[]" };
              if (request.path !== "/networks/lando-networks_private") return { status: 404, body: "{}" };
              return {
                status: 200,
                body: JSON.stringify({ Id: "unlabeled", Name: "lando-networks_private", ...legacy }),
              };
            }),
        },
      }).pipe(Effect.result),
    );
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({
        _tag: "ProviderUnavailableError",
        operation: "resource-ownership",
      });
    expect(requests.some((request) => request.startsWith("DELETE"))).toBe(false);
  },
);

test("Podman bring-down removes the private network named in the realized plan", async () => {
  const requests: string[] = [];
  const plan = {
    id: "site",
    slug: "site",
    root: "/app",
    provider: "lando",
    extensions: {},
    services: {},
    networking: {
      perAppBridge: { name: "lando-vm-aabbccddeeff-112233445566", driver: "bridge" },
      sharedNetworkMembership: { name: "lando-vm-aabbccddeeff-66778899aabb", aliases: {} },
    },
  } as Parameters<typeof bringDown>[0];
  const result = await Effect.runPromise(
    bringDown(plan, {
      api: {
        request: (request) =>
          Effect.sync(() => {
            requests.push(`${request.method} ${request.path}`);
            if (request.method === "GET" && request.path.startsWith("/containers/json?"))
              return { status: 200, body: "[]" };
            if (request.method === "GET")
              return {
                status: 200,
                body: JSON.stringify({
                  Id: "observed-private-network",
                  Labels: networkOwnershipLabels(plan),
                }),
              };
            return { status: 204, headers: {}, body: "" };
          }),
      },
      ctx: { providerId: "lando", remediation: "retry", env: {} },
    }),
  );
  expect(result.changed).toBe(true);
  expect(requests).toEqual([
    "GET /containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Dsite%22%5D%7D",
    "GET /networks/lando-vm-aabbccddeeff-112233445566",
    // The global router still attached to the app network would block its removal.
    `GET /containers/json?${new URLSearchParams({
      all: "true",
      filters: JSON.stringify({ label: ["dev.lando.app=global"], network: ["observed-private-network"] }),
    })}`,
    "DELETE /networks/observed-private-network",
  ]);
});

test.each([dockerLifecycleDialect, libpodLifecycleDialect])(
  "$engine leaves shared-only networks untouched on teardown",
  async (dialect) => {
    const requests: string[] = [];
    const plan = makeAppPlanFixture({
      id: AppId.make("global"),
      name: "global",
      slug: "global",
      root: AbsolutePath.make("/global"),
      provider: ProviderId.make("docker"),
      services: {},
      networking: landoNetworkingPlan({
        slug: "global",
        serviceNames: [],
        perAppBridge: false,
        sharedCrossAppNetwork: true,
      }),
    });
    const result = await Effect.runPromise(
      bringDown(plan, {
        dialect,
        ctx: { providerId: "docker", remediation: "retry", env: {} },
        api: {
          request: (request) =>
            Effect.sync(() => {
              requests.push(request.path);
              if (request.method === "GET" && request.path.startsWith("/containers/json?"))
                return { status: 200, body: "[]" };
              return { status: 404, body: "" };
            }),
        },
      }),
    );
    expect(requests).toEqual([
      "/containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Dglobal%22%5D%7D",
    ]);
    expect(result.changed).toBe(false);
  },
);
