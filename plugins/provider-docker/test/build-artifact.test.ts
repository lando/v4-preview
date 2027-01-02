import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DockerApiClient,
  type DockerHttpRequest,
  dockerCapabilitiesForPlatform,
  makeRuntimeProvider,
} from "@lando/provider-docker";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";

const providerId = ProviderId.make("docker");
const appId = AppId.make("build-app");
const serviceName = ServiceName.make("web");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-07-12T00:00:00Z"),
  source: "provider-docker/build-artifact.test.ts",
  runtime: 4 as const,
};

const service = (
  artifact: ServicePlan["artifact"] | undefined,
  extensions: ServicePlan["extensions"] = {},
): ServicePlan =>
  makeServicePlanFixture({
    name: serviceName,
    type: "node",
    provider: providerId,
    ...(artifact === undefined ? {} : { artifact }),
    environment: {},
    mounts: [],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata,
    extensions,
  });

const plan = (servicePlan: ServicePlan): AppPlan =>
  makeAppPlanFixture({
    id: appId,
    name: "Build App",
    slug: "build-app",
    root: AbsolutePath.make("/tmp/build-app"),
    provider: providerId,
    services: { [serviceName]: servicePlan },
  });

const collect = async (input: AsyncIterable<Uint8Array> | undefined): Promise<string> => {
  if (input === undefined) return "";
  const chunks: Uint8Array[] = [];
  for await (const chunk of input) chunks.push(chunk);
  return new TextDecoder().decode(Buffer.concat(chunks));
};

test("advertises artifactBuild for Docker", () => {
  expect(dockerCapabilitiesForPlatform("linux").artifactBuild).toBe(true);
});

test("buildArtifact sends Docker build requests for build specs", async () => {
  const context = await mkdtemp(join(tmpdir(), "lando-docker-build-"));
  try {
    await writeFile(join(context, "Containerfile"), "FROM alpine\n");
    const requests: DockerHttpRequest[] = [];
    const dockerApi: DockerApiClient = {
      info: Effect.succeed({ ID: "fixture-docker", Architecture: "x86_64" }),
      request: (request) =>
        Effect.sync(() => {
          requests.push(request);
          return request.method === "POST"
            ? { status: 200, body: '{"aux":{"Digest":"sha256:built"}}\n' }
            : { status: 200, body: '{"Id":"sha256:built"}' };
        }),
    };
    const provider = await Effect.runPromise(makeRuntimeProvider({ dockerApi, platform: "linux", env: {} }));
    const servicePlan = service({
      kind: "build",
      context: AbsolutePath.make(context),
      spec: PortablePath.make("Containerfile"),
      args: { NODE_ENV: "production" },
      target: "runtime",
    });

    const artifact = await Effect.runPromise(
      Effect.scoped(
        provider.buildArtifact({
          labels: { "dev.lando.test": crypto.randomUUID() },
          app: appId,
          service: serviceName,
          plan: plan(servicePlan),
          buildKey: "abc123",
          ref: "lando-build-docker-web-abc123",
        }),
      ),
    );

    expect(artifact).toEqual({ providerId, ref: "lando-build-docker-web-abc123", digest: "sha256:built" });
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.path).toContain("/build?t=lando-build-docker-web-abc123");
    expect(requests[0]?.path).toContain("dockerfile=Containerfile");
    expect(requests[0]?.path).toContain("target=runtime");
    expect(requests[0]?.path).toContain("buildargs=%7B%22NODE_ENV%22%3A%22production%22%7D");
    expect(requests[1]).toEqual({
      method: "GET",
      path: "/images/lando-build-docker-web-abc123/json",
    });
    expect(await Effect.runPromise(provider.removeArtifact(artifact))).toEqual({ kind: "removed" });
    expect(requests.at(-1)?.method).toBe("DELETE");
    expect(requests).toHaveLength(3);
  } finally {
    await rm(context, { recursive: true, force: true });
  }
});

test("buildArtifact applies build steps after a context build", async () => {
  const context = await mkdtemp(join(tmpdir(), "lando-docker-derived-build-"));
  try {
    await writeFile(join(context, "Containerfile"), "FROM alpine AS runtime\n");
    const requests: DockerHttpRequest[] = [];
    const bodies: string[] = [];
    const dockerApi: DockerApiClient = {
      info: Effect.succeed({ ID: "fixture-docker", Architecture: "x86_64" }),
      request: (request) =>
        Effect.promise(async () => {
          requests.push(request);
          bodies.push(await collect(request.stdin));
          return request.method === "GET"
            ? { status: 200, body: '{"Os":"linux","Architecture":"arm64","Config":{}}' }
            : { status: 200, body: "" };
        }),
    };
    const provider = await Effect.runPromise(makeRuntimeProvider({ dockerApi, platform: "linux", env: {} }));
    const servicePlan = service(
      {
        kind: "build",
        context: AbsolutePath.make(context),
        spec: PortablePath.make("Containerfile"),
        target: "runtime",
      },
      {
        "@lando/core/service-features": {
          buildSteps: [
            { id: "redirect-mkdir", phase: "build", command: ["mkdir", "-p", "/logs"] },
            { id: "redirect", phase: "build", command: ["ln", "-sf", "/dev/stdout", "/logs/access.log"] },
          ],
        },
      },
    );

    await Effect.runPromise(
      Effect.scoped(
        provider.buildArtifact({
          labels: { "dev.lando.test": crypto.randomUUID() },
          app: appId,
          service: serviceName,
          plan: plan(servicePlan),
          buildKey: "derived-key",
          ref: "lando-build-docker-web-derived-key",
        }),
      ),
    );

    const builds = requests.flatMap((request, index) =>
      request.path.startsWith("/build?")
        ? [{ query: new URL(request.path, "http://engine").searchParams, body: bodies[index] }]
        : [],
    );
    expect(builds.map(({ query }) => query.get("version"))).toEqual(["2", "2"]);
    expect(builds.map(({ query }) => query.get("target"))).toEqual(["runtime", null]);
    const base = builds[0]?.query.get("t") ?? "";
    expect(base).toStartWith("lando-build-docker-web-derived-key:base-");
    expect(builds[1]?.query.get("t")).toBe("lando-build-docker-web-derived-key");
    expect(builds[1]?.query.get("platform")).toBe("linux/arm64");
    expect(requests.at(-1)).toEqual({ method: "DELETE", path: `/images/${encodeURIComponent(base)}` });
    expect(builds[1]?.body).toContain(`FROM ${base}\n`);
    expect(builds[1]?.body).toContain(
      'RUN ["mkdir","-p","/logs"]\nRUN ["ln","-sf","/dev/stdout","/logs/access.log"]',
    );
  } finally {
    await rm(context, { recursive: true, force: true });
  }
});

test("buildArtifact derives a Dockerfile for ref builds with build steps", async () => {
  let requestBody = "";
  let tagged = "";
  const dockerApi: DockerApiClient = {
    info: Effect.succeed({ ID: "fixture-docker", Architecture: "x86_64" }),
    request: (request) =>
      Effect.promise(async () => {
        if (request.path.startsWith("/build?")) requestBody = await collect(request.stdin);
        if (request.path.includes("/tag?")) tagged = request.path;
        return { status: 200, body: request.method === "GET" ? '{"Config":{}}' : "" };
      }),
  };
  const provider = await Effect.runPromise(makeRuntimeProvider({ dockerApi, platform: "linux", env: {} }));
  const servicePlan = service(
    { kind: "ref", ref: "debian:12.11-slim" },
    {
      "@lando/core/service-features": {
        buildSteps: [
          { id: "redirect-mkdir", phase: "build", command: ["mkdir", "-p", "/logs"] },
          { id: "redirect", phase: "build", command: ["ln", "-sf", "/dev/stdout", "/logs/access.log"] },
        ],
      },
    },
  );

  await Effect.runPromise(
    Effect.scoped(
      provider.buildArtifact({
        labels: { "dev.lando.test": crypto.randomUUID() },
        app: appId,
        service: serviceName,
        plan: plan(servicePlan),
        buildKey: "redirect-key",
        ref: "lando-build-docker-web-redirect-key",
      }),
    ),
  );

  expect(tagged).toStartWith("/images/debian%3A12.11-slim/tag?repo=lando-build-docker-web-redirect-key&");
  const tag = new URL(tagged, "http://engine").searchParams.get("tag");
  expect(requestBody).toContain(`FROM lando-build-docker-web-redirect-key:${tag}\n`);
  expect(requestBody).toContain(
    'RUN ["mkdir","-p","/logs"]\nRUN ["ln","-sf","/dev/stdout","/logs/access.log"]',
  );
});
