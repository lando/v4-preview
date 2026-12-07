import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContainerArtifact } from "@lando/container-runtime/image-build";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";

const providerId = ProviderId.make("docker");
const appId = AppId.make("build-boundary-app");
const serviceName = ServiceName.make("web");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-07-21T00:00:00Z"),
  source: "container-runtime/image-build-boundary.test.ts",
  runtime: 4 as const,
};

const service = (input: Partial<Omit<ServicePlan, "nonSqlCreds" | "sqlite">>): ServicePlan => ({
  name: serviceName,
  type: "node",
  provider: providerId,
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
  ...input,
});

const plan = (servicePlan: ServicePlan): AppPlan => ({
  id: appId,
  name: "Build Boundary App",
  slug: "build-boundary-app",
  root: AbsolutePath.make("/tmp/build-boundary-app"),
  provider: providerId,
  services: { [serviceName]: servicePlan },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
});

const derivedService = (artifact: ServicePlan["artifact"]): ServicePlan =>
  service({
    ...(artifact === undefined ? {} : { artifact }),
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [{ id: "step", phase: "build", command: ["echo", "ok"] }],
      },
    },
  });

test.each([
  ['{"error":"executor failed"}\n', "executor failed"],
  ['{"errorDetail":{"message":"container command failed"}}\n', "container command failed"],
])("fails a 2xx build when its JSON stream reports an error", async (body, message) => {
  const api = {
    request: (request: { readonly method: "GET" | "POST"; readonly path: `/${string}` }) =>
      Effect.succeed(request.method === "POST" ? { status: 200, body } : { status: 200, body: "{}" }),
  };

  const failure = await Effect.runPromise(
    Effect.flip(
      buildContainerArtifact(
        {
          app: appId,
          service: serviceName,
          plan: plan(derivedService({ kind: "ref", ref: "alpine:3.22" })),
          buildKey: "stream-error",
          labels: { "dev.lando.test": "boundary" },
          ref: "lando-build-docker-web-stream-error",
        },
        { providerId, api, sourceEnv: {} },
      ),
    ),
  );

  expect(failure._tag).toBe("ArtifactBuildError");
  expect(failure.operation).toBe("buildArtifact");
  expect(JSON.stringify(failure)).toContain(message);
});

test("finds a valid error frame among malformed and partial JSON lines", async () => {
  const api = {
    request: (request: { readonly method: "GET" | "POST"; readonly path: `/${string}` }) =>
      Effect.succeed({
        status: 200,
        body:
          request.method === "POST"
            ? 'not-json\n{"stream":"working"}\n{"error":"valid failure"}\n{"partial"'
            : "{}",
      }),
  };

  const failure = await Effect.runPromise(
    Effect.flip(
      buildContainerArtifact(
        {
          app: appId,
          service: serviceName,
          plan: plan(derivedService({ kind: "ref", ref: "alpine:3.22" })),
          buildKey: "malformed-stream",
          labels: { "dev.lando.test": "boundary" },
          ref: "lando-build-docker-web-malformed-stream",
        },
        { providerId, api, sourceEnv: {} },
      ),
    ),
  );

  expect(JSON.stringify(failure)).toContain("valid failure");
});

test("returns an artifact without a digest when exact-tag image inspect succeeds", async () => {
  const requests: Array<{ readonly method: string; readonly path: string }> = [];
  const api = {
    request: (request: { readonly method: "GET" | "POST"; readonly path: `/${string}` }) =>
      Effect.sync(() => {
        requests.push(request);
        return request.method === "POST"
          ? { status: 200, body: "" }
          : { status: 200, body: '{"Id":"image"}' };
      }),
  };

  const artifact = await Effect.runPromise(
    buildContainerArtifact(
      {
        app: appId,
        service: serviceName,
        plan: plan(derivedService({ kind: "ref", ref: "alpine:3.22" })),
        buildKey: "inspect-success",
        labels: { "dev.lando.test": "boundary" },
        ref: "lando-build-docker-web-inspect-success",
      },
      { providerId, api, sourceEnv: {} },
    ),
  );

  expect(artifact).toEqual({ providerId, ref: "lando-build-docker-web-inspect-success" });
  expect(requests.at(-1)).toEqual({
    method: "GET",
    path: "/images/lando-build-docker-web-inspect-success/json",
  });
});

test("fails buildArtifact when exact-tag image inspect returns 404", async () => {
  const api = {
    request: (request: { readonly method: "GET" | "POST"; readonly path: `/${string}` }) =>
      Effect.succeed(
        request.method === "POST"
          ? { status: 200, body: "" }
          : { status: 404, body: '{"message":"No such image"}' },
      ),
  };

  const failure = await Effect.runPromise(
    Effect.flip(
      buildContainerArtifact(
        {
          app: appId,
          service: serviceName,
          plan: plan(derivedService({ kind: "ref", ref: "alpine:3.22" })),
          buildKey: "inspect-missing",
          labels: { "dev.lando.test": "boundary" },
          ref: "lando-build-docker-web-inspect-missing",
        },
        { providerId, api, sourceEnv: {} },
      ),
    ),
  );

  expect(failure._tag).toBe("ProviderUnavailableError");
  expect(failure.operation).toBe("buildArtifact");
  expect(failure.details).toEqual(expect.objectContaining({ status: 404 }));
});

test("verifies an untagged base by ID and the final build by tag", async () => {
  const context = await mkdtemp(join(tmpdir(), "lando-build-boundary-"));
  try {
    await writeFile(join(context, "Containerfile"), "FROM alpine\n");
    const inspected: string[] = [];
    const api = {
      request: (request: { readonly method: "GET" | "POST"; readonly path: `/${string}` }) =>
        Effect.sync(() => {
          if (request.method === "GET") inspected.push(request.path);
          return {
            status: 200,
            body: request.method === "GET" ? "{}" : '{"aux":{"ID":"sha256:base-image"}}',
          };
        }),
    };

    await Effect.runPromise(
      buildContainerArtifact(
        {
          labels: { "dev.lando.test": "boundary" },
          app: appId,
          service: serviceName,
          plan: plan(
            derivedService({
              kind: "build",
              context: AbsolutePath.make(context),
              spec: PortablePath.make("Containerfile"),
            }),
          ),
          buildKey: "two-builds",
          ref: "lando-build-docker-web-two-builds",
        },
        { providerId, api, sourceEnv: {} },
      ),
    );

    expect(inspected).toEqual(["/images/base-image/json", "/images/lando-build-docker-web-two-builds/json"]);
  } finally {
    await rm(context, { recursive: true, force: true });
  }
});

test("redacts build arguments from surfaced stream errors", async () => {
  const secret = "top secret/+?";
  const context = await mkdtemp(join(tmpdir(), "lando-build-secret-boundary-"));
  try {
    await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
    const api = {
      request: () =>
        Effect.succeed({
          status: 200,
          body: `{"errorDetail":{"message":"failed with TOKEN=${secret} (${encodeURIComponent(secret)})"}}\n`,
        }),
    };

    const failure = await Effect.runPromise(
      Effect.flip(
        buildContainerArtifact(
          {
            labels: { "dev.lando.test": "boundary" },
            app: appId,
            service: serviceName,
            plan: plan(
              service({
                artifact: {
                  kind: "build",
                  context: AbsolutePath.make(context),
                  args: { TOKEN: secret },
                },
              }),
            ),
            buildKey: "secret-stream",
            ref: "lando-build-docker-web-secret-stream",
          },
          { providerId, api, sourceEnv: {} },
        ),
      ),
    );

    expect(JSON.stringify(failure)).not.toContain(secret);
    expect(JSON.stringify(failure)).toContain("[redacted]");
  } finally {
    await rm(context, { recursive: true, force: true });
  }
});
