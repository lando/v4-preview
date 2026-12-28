import { describe, expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { LANDO_DATA_ROOT_LABEL } from "@lando/sdk/schema";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { makeDataRootResources } from "../src/data-root-resources.ts";
import type { EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";

const ctx = { providerId: "podman", remediation: "Check the engine and retry.", env: {} };

const filters = encodeURIComponent(JSON.stringify({ label: [LANDO_DATA_ROOT_LABEL] }));

const respond = (
  handler: (request: EngineHttpRequest) => EngineHttpResponse | undefined,
  calls: EngineHttpRequest[] = [],
) => ({
  calls,
  api: {
    request: (request: EngineHttpRequest) =>
      Effect.sync(() => {
        calls.push(request);
        const response = handler(request);
        if (response === undefined) throw new Error(`Unexpected ${request.method} ${request.path}`);
        return response;
      }),
  },
});

const json = (body: unknown): EngineHttpResponse => ({ status: 200, body: JSON.stringify(body) });

describe("makeDataRootResources", () => {
  test("lists labeled containers and networks with their labels", async () => {
    const { api, calls } = respond((request) => {
      if (request.path === `/containers/json?all=true&filters=${filters}`)
        return json([
          {
            Id: "c1",
            Names: ["/lando-a--web"],
            State: "running",
            Labels: {
              [LANDO_DATA_ROOT_LABEL]: "/roots/a",
              "dev.lando.app": "a",
              "dev.lando.service": "web",
            },
          },
          { Id: "c2", Names: ["/unlabeled"], State: "exited", Labels: {} },
        ]);
      if (request.path === `/networks?filters=${filters}`)
        return json([
          { Id: "n1", Name: "lando-net", Labels: { [LANDO_DATA_ROOT_LABEL]: "/roots/a" } },
          { Id: "n2", Name: "other", Labels: {} },
        ]);
      return undefined;
    });
    const resources = await Effect.runPromise(makeDataRootResources(api, ctx).list(["container", "network"]));

    expect(resources).toEqual([
      {
        kind: "container",
        id: "c1",
        name: "lando-a--web",
        dataRoot: "/roots/a",
        app: "a",
        service: "web",
        running: true,
        state: "running",
      },
      { kind: "network", id: "n1", name: "lando-net", dataRoot: "/roots/a" },
    ]);
    expect(calls.map((call) => call.path)).toEqual([
      `/containers/json?all=true&filters=${filters}`,
      `/networks?filters=${filters}`,
    ]);
  });

  test("lists and removes labeled volumes when requested", async () => {
    const { api } = respond((request) => {
      if (request.path === `/volumes?filters=${filters}`)
        return json({
          Volumes: [{ Name: "vol-a", Labels: { [LANDO_DATA_ROOT_LABEL]: "/roots/a" } }],
        });
      if (request.method === "GET" && request.path === "/volumes/vol-a")
        return json({ Name: "vol-a", Labels: { [LANDO_DATA_ROOT_LABEL]: "/roots/a" } });
      if (request.method === "DELETE" && request.path === "/volumes/vol-a") return { status: 204, body: "" };
      return undefined;
    });
    const port = makeDataRootResources(api, ctx);
    const listed = await Effect.runPromise(port.list(["volume"]));
    expect(listed).toEqual([{ kind: "volume", id: "vol-a", name: "vol-a", dataRoot: "/roots/a" }]);
    const volume = listed[0];
    if (volume === undefined) throw new Error("Expected a listed volume");
    const outcome = await Effect.runPromise(port.remove(volume, Effect.succeed(true)));
    expect(outcome).toBe("removed");
  });

  test("reports a relabeled container changed without stopping or deleting it", async () => {
    const { api, calls } = respond((request) => {
      if (request.method === "GET" && request.path === "/containers/c1/json")
        return json({
          Id: "c1",
          Name: "/lando-a--web",
          Config: { Labels: { [LANDO_DATA_ROOT_LABEL]: "/roots/other" } },
        });
      return undefined;
    });
    const outcome = await Effect.runPromise(
      makeDataRootResources(api, ctx).remove(
        { kind: "container", id: "c1", name: "lando-a--web", dataRoot: "/roots/a" },
        Effect.succeed(true),
      ),
    );

    expect(outcome).toBe("changed");
    expect(calls).toEqual([{ method: "GET", path: "/containers/c1/json" }]);
  });

  test("reports changed without stopping when stillOrphaned is false", async () => {
    const { api, calls } = respond((request) => {
      if (request.method === "GET" && request.path === "/containers/c1/json")
        return json({
          Id: "c1",
          Name: "/lando-a--web",
          Config: { Labels: { [LANDO_DATA_ROOT_LABEL]: "/roots/a" } },
        });
      return undefined;
    });
    const outcome = await Effect.runPromise(
      makeDataRootResources(api, ctx).remove(
        { kind: "container", id: "c1", name: "lando-a--web", dataRoot: "/roots/a" },
        Effect.succeed(false),
      ),
    );

    expect(outcome).toBe("changed");
    expect(calls).toEqual([{ method: "GET", path: "/containers/c1/json" }]);
  });

  test("reports absent when the container is already gone", async () => {
    const { api, calls } = respond((request) => {
      if (request.method === "GET" && request.path === "/containers/c1/json")
        return { status: 404, body: "" };
      return undefined;
    });
    const outcome = await Effect.runPromise(
      makeDataRootResources(api, ctx).remove(
        { kind: "container", id: "c1", name: "lando-a--web", dataRoot: "/roots/a" },
        Effect.succeed(true),
      ),
    );

    expect(outcome).toBe("absent");
    expect(calls).toEqual([{ method: "GET", path: "/containers/c1/json" }]);
  });

  test("stops then force-removes a verified container with its anonymous volumes", async () => {
    const { api, calls } = respond((request) => {
      if (request.method === "GET" && request.path === "/containers/c1/json")
        return json({
          Id: "c1",
          Name: "/lando-a--web",
          Config: { Labels: { [LANDO_DATA_ROOT_LABEL]: "/roots/a" } },
        });
      if (request.method === "POST" && request.path === "/containers/c1/stop")
        return { status: 204, body: "" };
      if (request.method === "DELETE" && request.path === "/containers/c1?force=true&v=true")
        return { status: 204, body: "" };
      return undefined;
    });
    const outcome = await Effect.runPromise(
      makeDataRootResources(api, ctx).remove(
        { kind: "container", id: "c1", name: "lando-a--web", dataRoot: "/roots/a" },
        Effect.succeed(true),
      ),
    );

    expect(outcome).toBe("removed");
    expect(calls).toEqual([
      { method: "GET", path: "/containers/c1/json" },
      { method: "POST", path: "/containers/c1/stop" },
      { method: "DELETE", path: "/containers/c1?force=true&v=true" },
    ]);
  });

  test("keeps a container whose stop outlasts the grace it was created with", async () => {
    const { api, calls } = respond((request) =>
      request.method === "GET"
        ? json({
            Id: "c1",
            Name: "/lando-a--web",
            Config: { Labels: { [LANDO_DATA_ROOT_LABEL]: "/roots/a" }, StopTimeout: 60 },
          })
        : undefined,
    );
    const stalled: typeof api = {
      ...api,
      request: (request) =>
        request.method === "POST" ? Effect.never : (api.request?.(request) ?? Effect.never),
    };
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const child = yield* Effect.forkChild(
          makeDataRootResources(stalled, ctx)
            .remove(
              { kind: "container", id: "c1", name: "lando-a--web", dataRoot: "/roots/a" },
              Effect.succeed(true),
            )
            .pipe(Effect.flip),
        );
        yield* TestClock.adjust("89 seconds");
        const early = child.pollUnsafe();
        yield* TestClock.adjust("1 second");
        return { early, failure: yield* Fiber.join(child) };
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result.early).toBeUndefined();
    expect(result.failure).toMatchObject({
      _tag: "ProviderUnavailableError",
      details: { containerId: "c1", stopDeadlineSeconds: 90 },
    });
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  test("fails when a network removal is refused by the engine", async () => {
    const { api } = respond((request) => {
      if (request.method === "GET" && request.path === "/networks/n1")
        return json({ Id: "n1", Name: "lando-net", Labels: { [LANDO_DATA_ROOT_LABEL]: "/roots/a" } });
      if (request.method === "DELETE" && request.path === "/networks/n1")
        return { status: 409, body: JSON.stringify({ message: "network is in use" }) };
      return undefined;
    });
    const result = await Effect.runPromise(
      Effect.result(
        makeDataRootResources(api, ctx).remove(
          { kind: "network", id: "n1", name: "lando-net", dataRoot: "/roots/a" },
          Effect.succeed(true),
        ),
      ),
    );

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(ProviderUnavailableError);
      expect(result.failure.message).toContain("Remove returned HTTP 409.");
    }
  });
});
