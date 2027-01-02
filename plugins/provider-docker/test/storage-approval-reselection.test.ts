import { expect, test } from "bun:test";
import { PODMAN_STORAGE_IDENTITY_VOLUME } from "@lando/container-runtime/podman/storage-identity";
import { withAppStorageActivation, withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import type { DockerApiClient } from "@lando/provider-docker";
import { ProviderId } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import { makeRuntimeProvider } from "./provider-fixture.ts";

const providerId = ProviderId.make("docker");
const endpoint = "unix:///fixture-engine.sock";
const ref = "example.invalid/team/web:1";
const service = makeServicePlanFixture({ provider: providerId, artifact: { kind: "ref", ref } });
const plan = makeExecutableAppPlanFixture({ provider: providerId, services: { [service.name]: service } });
const marker = {
  Name: PODMAN_STORAGE_IDENTITY_VOLUME,
  Driver: "local",
  Options: null,
  Labels: {
    "dev.lando.storage-identity-version": "1",
    "dev.lando.storage-identity": "2d80609e-9ae7-4860-98db-b1b54f2336ed",
  },
};

const backend = (engine: "podman" | "docker") => {
  const writes: string[] = [];
  const nonRetryingWrites: string[] = [];
  const api: DockerApiClient = {
    info: Effect.succeed(engine === "podman" ? { BuildahVersion: "1.44.0" } : { ID: "docker-fixture" }),
    request: ({ method, path, retryApiVersion }) =>
      Effect.sync(() => {
        if (method !== "GET" && method !== "HEAD") {
          const target = `request ${method} ${path.split("?")[0]}`;
          writes.push(target);
          if (retryApiVersion === false) nonRetryingWrites.push(target);
          return { status: 500, body: '{"message":"fixture stops at dispatch"}' };
        }
        if (engine === "podman" && path === `/volumes/${marker.Name}`)
          return { status: 200, body: JSON.stringify(marker) };
        if (path.startsWith("/images/"))
          return { status: 200, body: '{"Id":"sha256:fixture","Os":"linux","Architecture":"amd64"}' };
        return { status: 404, body: "" };
      }),
    stream: ({ method, path, retryApiVersion }) =>
      Stream.fromEffect(
        Effect.sync(() => {
          const target = `stream ${method} ${path.split("?")[0]}`;
          writes.push(target);
          if (retryApiVersion === false) nonRetryingWrites.push(target);
          return new TextEncoder().encode('{"status":"Pull complete"}\n');
        }),
      ),
  };
  return {
    select: () => makeRuntimeProvider({ platform: "linux", dockerHost: endpoint, dockerApi: api }),
    writes,
    nonRetryingWrites,
  };
};

test.each([
  ["request", "same key"],
  ["stream", "same key"],
  ["request", "unbound"],
  ["stream", "unbound"],
  ["request", "different key"],
  ["stream", "different key"],
] as const)("Docker %s after same-endpoint reselection (%s)", async (transport, approval) => {
  const original = await Effect.runPromise(backend("podman").select());
  const replacement = backend("docker");
  const operation = Effect.gen(function* () {
    const docker = yield* replacement.select();
    expect(docker.runtimeIdentity).toBe(original.runtimeIdentity);
    expect(docker.readEngineIdentity).toBeUndefined();
    expect(yield* docker.findArtifact({ ref })).toMatchObject({ ref });
    if (transport === "stream") return yield* docker.pullArtifact({ ref, policy: "always" });
    const run = docker.runEphemeralService;
    if (run === undefined) throw new Error("Fixture provider cannot run an ephemeral service.");
    return yield* Stream.runDrain(run({ app: plan.id, service: service.name, plan }, { command: ["true"] }));
  }).pipe(Effect.scoped);
  const identity = original.engineIdentity;
  if (identity === undefined) throw new Error("Fixture provider has no Podman storage identity.");
  const result = await Effect.runPromise(
    Effect.result(
      approval === "unbound"
        ? operation
        : approval === "same key"
          ? withAppStorageActivation(original, plan, operation)
          : withTeardownStorage({ providerId: "podman", identity }, operation),
    ),
  );
  if (approval === "same key") {
    expect(replacement.writes).toEqual([]);
    const refusal = { _tag: "ProviderUnavailableError", operation: "storage-identity" };
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: transport === "stream" ? { _tag: "ProviderUnavailableError", cause: refusal } : refusal,
    });
    return;
  }
  expect(replacement.writes).toContain(
    transport === "stream" ? "stream POST /images/create" : "request POST /containers/create",
  );
  expect(replacement.nonRetryingWrites).toEqual([]);
});
