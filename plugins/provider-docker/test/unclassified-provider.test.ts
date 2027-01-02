import { expect, test } from "bun:test";
import { PODMAN_STORAGE_IDENTITY_VOLUME } from "@lando/container-runtime/podman/storage-identity";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { engineIdentityFor } from "@lando/sdk/engine-placement";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  ProviderId,
  appliedPlanRecord,
  landoNetworkingPlan,
  planAppIdentity,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import {
  loadAppliedPlanStrict,
  makeDockerApiClient,
  makeRuntimeProvider,
  persistAppliedPlan,
} from "../src/index.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

const providerId = ProviderId.make("docker");
const web = makeServicePlanFixture({ provider: providerId, artifact: { kind: "ref", ref: "busybox:1.37" } });
const plan = makeExecutableAppPlanFixture({ provider: providerId, services: { [web.name]: web } });
const previous = appliedPlanRecord({
  ...plan,
  networking: landoNetworkingPlan({
    slug: plan.slug,
    serviceNames: [web.name],
    sharedCrossAppNetwork: false,
    authoredNetworks: [{ key: "old", external: false, members: { [web.name]: [] } }],
  }),
});

const empty = makeExecutableAppPlanFixture({ provider: providerId, services: {} });

test.each([
  ["apply", "Podman", 503, "default"],
  ["remove existing", "Podman", 503, "default"],
  ["remove absent", "Podman", 503, "default"],
  ["remove absent", "Docker", 503, "default"],
  ["remove existing", "Podman", "", "default"],
  ["remove existing", "Podman", "{}", "default"],
  ["remove existing", "Podman", '{"ID":""}', "default"],
  ["remove existing", "Podman", '{"ID":"  "}', "default"],
  ["remove existing", "Podman", '{"ServerVersion":"28.0.0"}', "default"],
  ["remove existing", "Podman", "{}", "client"],
  ["remove existing", "Podman", "{}", "factory"],
] as const)(
  "a held unclassified provider refuses %s after recovery as %s (initial /info: %p, source: %s)",
  async (operation, engine, initialInfo, source) => {
    const root = AbsolutePath.make(makeProcessTestDir("docker-unclassified-"));
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: ownerOnlyFileAccess }),
      root,
      ownerOnlyFileAccess,
    );
    await Effect.runPromise(
      persistAppliedPlan(state, operation === "apply" ? previous : appliedPlanRecord(plan)),
    );
    let available = false;
    const writes: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname.replace(/^\/v\d+\.\d+/u, "");
        if (request.method !== "GET") {
          writes.push(`${request.method} ${path}`);
          return new Response(null, { status: 204 });
        }
        if (path === "/info")
          return available
            ? Response.json(engine === "Podman" ? { BuildahVersion: "1.44.0" } : { ID: "fixture-docker" })
            : initialInfo === 503
              ? new Response(null, { status: 503 })
              : new Response(initialInfo);
        if (path === "/containers/json") return Response.json([]);
        const labels = { "dev.lando.app": plan.id, "dev.lando.app-root": plan.root };
        if (operation === "remove existing" && path.startsWith("/containers/") && path.endsWith("/json"))
          return Response.json({
            Id: "recovered-container",
            Config: { Labels: { ...labels, "dev.lando.service": web.name } },
            State: { Running: false, Status: "exited" },
          });
        if (operation === "apply" && path === "/networks/lando-myapp_old")
          return Response.json({
            Id: "recovered-network",
            Name: "lando-myapp_old",
            Labels: {
              ...labels,
              "dev.lando.owner": planAppIdentity(plan).ownerKey,
              "dev.lando.provider": providerId,
            },
          });
        return new Response(null, { status: 404 });
      },
    });
    try {
      const dockerHost = `tcp://${server.hostname}:${server.port}`;
      const select = makeRuntimeProvider({
        platform: "linux",
        env: {},
        dockerHost,
        ...(source === "client"
          ? { dockerApi: makeDockerApiClient({ host: dockerHost, transport: { kind: "plain" } }) }
          : source === "factory"
            ? { dockerApiFactory: makeDockerApiClient }
            : {}),
        appliedPlanState: state,
        appliedPlanStateDir: root,
      });
      const held = await Effect.runPromise(select);
      const initiallyAvailable = await Effect.runPromise(held.isAvailable);
      expect((await Effect.runPromise(held.appliedPlans ?? Effect.succeed([]))).map(({ id }) => id)).toEqual([
        plan.id,
      ]);

      available = true;
      const result =
        operation === "apply"
          ? await Effect.runPromise(Effect.scoped(held.apply(empty, { reconcile: true })).pipe(Effect.result))
          : await Effect.runPromise(
              held.bringDown({ app: plan.id }, { containers: "remove", volumes: false }).pipe(Effect.result),
            );
      const saved = await Effect.runPromise(loadAppliedPlanStrict(state, plan.id));

      expect({ writes, saved: saved?.id, outcome: result._tag }).toEqual({
        writes: [],
        saved: plan.id,
        outcome: "Failure",
      });
      expect(initiallyAvailable).toBe(false);
      expect(held.engineIdentity).toBeUndefined();
      expect(await Effect.runPromise(held.isAvailable)).toBe(false);
      expect(await Effect.runPromise(held.getStatus.pipe(Effect.result))).toMatchObject({ _tag: "Failure" });
      const fresh = await Effect.runPromise(select);
      expect(await Effect.runPromise(fresh.isAvailable)).toBe(true);
      if (engine === "Docker") {
        await Effect.runPromise(fresh.bringDown({ app: plan.id }, { containers: "remove", volumes: false }));
        expect(await Effect.runPromise(loadAppliedPlanStrict(state, plan.id))).toBeUndefined();
      }
    } finally {
      await server.stop(true);
    }
  },
);

test.each([
  ["Docker", 503],
  ["Podman", 503],
  ["Docker", 200],
  ["Docker", 500],
  ["Docker", "malformed"],
] as const)("classifies %s with an initial /info response of %p", async (engine, first) => {
  const id = "fixture-engine";
  const marker = "2d80609e-9ae7-4860-98db-b1b54f2336ed";
  const markerPath = `/volumes/${PODMAN_STORAGE_IDENTITY_VOLUME}`;
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname.replace(/^\/v\d+\.\d+/u, "");
      requests.push(`${request.method} ${path}`);
      if (request.method !== "GET") return new Response(null, { status: 405 });
      if (path === "/info") {
        if (requests.length === 1 && first !== 200)
          return first === "malformed" ? new Response("{") : new Response(null, { status: first });
        return Response.json(engine === "Podman" ? { BuildahVersion: "1.44.0" } : { ID: id });
      }
      if (path === markerPath)
        return Response.json({
          Name: PODMAN_STORAGE_IDENTITY_VOLUME,
          Driver: "local",
          Options: null,
          Labels: { "dev.lando.storage-identity-version": "1", "dev.lando.storage-identity": marker },
        });
      return new Response(null, { status: 404 });
    },
  });
  try {
    const dockerHost = `tcp://${server.hostname}:${server.port}`;
    const provider = await Effect.runPromise(makeRuntimeProvider({ platform: "linux", env: {}, dockerHost }));

    const expectedIdentity =
      engine === "Podman"
        ? `podman-storage-v1:${engineIdentityFor(["podman-storage-v1", marker], dockerHost).fingerprint}`
        : engineIdentityFor(["docker", id], dockerHost).fingerprint;
    expect(provider.engineIdentity?.fingerprint).toBe(
      first === 503 || first === 200 ? expectedIdentity : undefined,
    );
    expect(requests).toEqual([
      "GET /info",
      ...(first === 503 ? ["GET /info"] : []),
      ...(engine === "Podman" ? [`GET ${markerPath}`] : []),
    ]);
  } finally {
    await server.stop(true);
  }
});

test.each(["client", "factory"] as const)(
  "does not retry an injected Docker %s after HTTP 503",
  async (source) => {
    const unavailable = new ProviderUnavailableError({
      providerId,
      operation: "capabilities",
      message: "Docker info unavailable.",
      remediation: "Retry selection.",
      details: { status: 503 },
    });
    let reads = 0;
    const api = {
      info: Effect.suspend(() =>
        reads++ === 0 ? Effect.fail(unavailable) : Effect.succeed({ ID: "fixture-engine" }),
      ),
    };
    const failure = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        env: {},
        ...(source === "client" ? { dockerApi: api } : { dockerApiFactory: () => api }),
      }).pipe(Effect.flip),
    );

    expect(failure).toBe(unavailable);
    expect(reads).toBe(1);
  },
);
