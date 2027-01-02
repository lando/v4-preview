import { expect, test } from "bun:test";
import { PODMAN_STORAGE_IDENTITY_VOLUME } from "@lando/container-runtime/podman/storage-identity";
import type { DockerApiClient, DockerHttpResponse } from "@lando/provider-docker";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import { makeRuntimeProvider } from "./provider-fixture.ts";

const providerId = ProviderId.make("docker");
const ref = "example.invalid/team/web:1";
const web = makeServicePlanFixture({ provider: providerId, artifact: { kind: "ref", ref } });
const plan = makeExecutableAppPlanFixture({
  provider: providerId,
  services: { [web.name]: web },
});

test.each(["initial pull", "forced retry pull"] as const)(
  "apply blocks a Docker-compatible Podman %s when storage changes",
  async (phase) => {
    let marker = "2d80609e-9ae7-4860-98db-b1b54f2336ed";
    const replaceMarker = () => {
      marker = "a1fed325-f01b-4950-94f8-ea436254125f";
    };
    let creates = 0;
    const pulls: string[] = [];
    const api: DockerApiClient = {
      info: Effect.succeed({ BuildahVersion: "1.44.0" }),
      request: ({ method, path }) =>
        Effect.sync((): DockerHttpResponse => {
          if (method === "GET" && path === `/volumes/${PODMAN_STORAGE_IDENTITY_VOLUME}`) {
            return {
              status: 200,
              body: JSON.stringify({
                Name: PODMAN_STORAGE_IDENTITY_VOLUME,
                Driver: "local",
                Options: null,
                Labels: { "dev.lando.storage-identity-version": "1", "dev.lando.storage-identity": marker },
              }),
            };
          }
          if (method === "GET" && path === `/images/${encodeURIComponent(ref)}/json`) {
            if (phase === "initial pull") {
              replaceMarker();
              return { status: 404, body: "" };
            }
            return { status: 200, body: '{"Id":"sha256:fixture"}' };
          }
          if (method === "POST" && path.startsWith("/containers/create?")) {
            creates += 1;
            replaceMarker();
            return { status: 404, body: JSON.stringify({ message: `No such image: ${ref}` }) };
          }
          if (method === "POST" && path === "/networks/create") return { status: 201, body: "" };
          if (method === "GET" && path.startsWith("/containers/json?")) return { status: 200, body: "[]" };
          return { status: 404, body: "" };
        }),
      stream: ({ method, path }) =>
        Stream.fromEffect(
          Effect.sync(() => {
            pulls.push(`${method} ${path}`);
            return new TextEncoder().encode('{"error":"manifest unknown"}\n');
          }),
        ),
    };
    const provider = await Effect.runPromise(makeRuntimeProvider({ platform: "linux", dockerApi: api }));

    const failure = await Effect.runPromise(
      Effect.flip(Effect.scoped(provider.apply(plan, { reconcile: false }))),
    );

    expect(creates).toBe(phase === "forced retry pull" ? 1 : 0);
    expect(pulls).toEqual([]);
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure).toMatchObject({
      cause: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
    });
  },
);
