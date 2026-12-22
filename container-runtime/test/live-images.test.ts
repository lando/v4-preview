import { describe, expect, test } from "bun:test";
import { AbsolutePath, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import type { EngineHttpApi } from "../src/engine-api.ts";
import { acquirePlanImages } from "./support/live-images.ts";

const plan = (artifacts: readonly ServicePlan["artifact"][]) => ({
  services: Object.fromEntries(
    artifacts.map((artifact, index) => {
      const name = ServiceName.make(`svc${index}`);
      return [
        name,
        makeServicePlanFixture({
          name,
          ...(artifact === undefined ? {} : { artifact }),
        }),
      ];
    }),
  ),
});

const fakeEngine = (present: ReadonlyArray<string>) => {
  const images = new Set(present);
  const requests: string[] = [];
  const api: EngineHttpApi = {
    request: (request) => {
      requests.push(`${request.method} ${request.path}`);
      const ref = decodeURIComponent(request.path.split("/").at(-2) ?? "");
      return Effect.succeed(
        images.has(ref)
          ? { status: 200, body: JSON.stringify({ RepoDigests: [`${ref}@sha256:test`] }) }
          : { status: 404, body: "{}" },
      );
    },
    stream: (request) => {
      requests.push(`${request.method} ${request.path}`);
      const reference = new URL(request.path, "http://engine").searchParams.get("reference");
      if (reference !== null) images.add(reference);
      return Stream.make(new TextEncoder().encode('{"status":"Pull complete"}\n'));
    },
  };
  return { api, requests };
};

describe("live plan image acquisition", () => {
  test("inspects distinct refs in plan order and pulls only missing ones", async () => {
    const { api, requests } = fakeEngine(["nginx:1.27"]);
    await Effect.runPromise(
      acquirePlanImages(
        plan([
          { kind: "ref", ref: "nginx:1.27" },
          { kind: "ref", ref: "nginx:1.27" },
          { kind: "ref", ref: "traefik:v3" },
          { kind: "build", context: AbsolutePath.make("/tmp") },
          { kind: "ref", ref: "lando-build-web", origin: "build" },
          undefined,
        ]),
        api,
      ),
    );
    expect(requests).toEqual([
      "GET /libpod/images/nginx%3A1.27/json",
      "GET /libpod/images/traefik%3Av3/json",
      "POST /libpod/images/pull?reference=traefik%3Av3&pullProgress=true",
      "GET /libpod/images/traefik%3Av3/json",
    ]);
  });

  test("a plan with no registry artifacts touches no images", async () => {
    const { api, requests } = fakeEngine([]);
    await Effect.runPromise(
      acquirePlanImages(
        plan([
          { kind: "build", context: AbsolutePath.make("/tmp") },
          { kind: "ref", ref: "lando-build-web", origin: "build" },
          undefined,
        ]),
        api,
      ),
    );
    expect(requests).toEqual([]);
  });
});
