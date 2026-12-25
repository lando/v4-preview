import { describe, expect, test } from "bun:test";
import { ProviderConfigError, ProviderUnavailableError } from "@lando/sdk/errors";
import { ProviderId, type ServicePlan } from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { dockerPullDialect, libpodPullDialect } from "../src/dialect.ts";
import type { EngineHttpApi, EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";
import { ensureImage, makeEnsureImage, serviceImagePlatform } from "../src/image-ensure.ts";

const dockerCtx = {
  providerId: "docker",
  remediation: "Run `lando doctor --provider=docker` and retry.",
  env: {},
} as const;
const podmanCtx = {
  providerId: "podman",
  remediation: "Run `lando doctor --provider=podman` and retry.",
  env: {},
} as const;

const service = (compose?: Record<string, unknown>): ServicePlan =>
  makeServicePlanFixture({
    type: "test",
    provider: ProviderId.make("docker"),
    artifact: { kind: "ref", ref: "nginx:1.27" },
    extensions: compose === undefined ? {} : { compose },
  });

const inspectBody = (input: {
  readonly os?: string;
  readonly architecture?: string;
  readonly variant?: string;
  readonly repoDigests?: ReadonlyArray<string>;
}): string =>
  JSON.stringify({
    ...(input.os === undefined ? {} : { Os: input.os }),
    ...(input.architecture === undefined ? {} : { Architecture: input.architecture }),
    ...(input.variant === undefined ? {} : { Variant: input.variant }),
    RepoDigests: input.repoDigests ?? [],
  });

const makeApi = (options: {
  readonly inspectStatus?: number;
  readonly inspectBody?: string;
  readonly pullStatus?: number;
}) => {
  const requests: EngineHttpRequest[] = [];
  let pulled = false;
  const api: EngineHttpApi = {
    request: (request) => {
      requests.push(request);
      if (request.method === "GET" && request.path.endsWith("/json")) {
        return Effect.succeed({
          status: pulled ? 200 : (options.inspectStatus ?? 200),
          body: options.inspectBody ?? inspectBody({ os: "linux", architecture: "amd64" }),
        } satisfies EngineHttpResponse);
      }
      if (request.method === "POST") {
        pulled = true;
        return Effect.succeed({
          status: options.pullStatus ?? 200,
          body: '{"status":"Pull complete"}\n',
        });
      }
      return Effect.succeed({ status: 500, body: `unexpected ${request.method} ${request.path}` });
    },
  };
  return { api, requests };
};

describe("serviceImagePlatform", () => {
  test("reads an explicit compose platform and ignores build.platforms", () => {
    expect(serviceImagePlatform(service({ platform: "linux/amd64" }))).toBe("linux/amd64");
    expect(serviceImagePlatform(service())).toBeUndefined();
    expect(
      serviceImagePlatform(
        service({
          build: { platforms: ["linux/amd64"] },
          platforms: ["linux/arm64"],
        }),
      ),
    ).toBeUndefined();
  });
});

describe("ensureImage", () => {
  test("forwards an explicit platform on Docker and libpod pulls when the image is missing", async () => {
    const docker = makeApi({ inspectStatus: 404 });
    const libpod = makeApi({ inspectStatus: 404 });

    await Effect.runPromise(
      ensureImage(docker.api, "nginx:1.27", {
        ctx: dockerCtx,
        dialect: dockerPullDialect,
        platform: "linux/amd64",
      }),
    );
    await Effect.runPromise(
      ensureImage(libpod.api, "nginx:1.27", {
        ctx: podmanCtx,
        dialect: libpodPullDialect,
        platform: "linux/amd64",
      }),
    );

    expect(docker.requests[1]?.path).toContain("platform=linux%2Famd64");
    expect(libpod.requests[1]?.path).toContain("OS=linux");
    expect(libpod.requests[1]?.path).toContain("Arch=amd64");
    expect(libpod.requests[1]?.path).not.toContain("platform=");
  });

  test("keeps the current pull call when no platform is pinned", async () => {
    const docker = makeApi({ inspectStatus: 404 });
    const libpod = makeApi({ inspectStatus: 404 });

    await Effect.runPromise(
      ensureImage(docker.api, "nginx:1.27", { ctx: dockerCtx, dialect: dockerPullDialect }),
    );
    await Effect.runPromise(
      ensureImage(libpod.api, "nginx:1.27", { ctx: podmanCtx, dialect: libpodPullDialect }),
    );

    expect(docker.requests[1]?.path).toBe("/images/create?fromImage=nginx&tag=1.27");
    expect(libpod.requests[1]?.path).toBe("/libpod/images/pull?reference=nginx%3A1.27&pullProgress=true");
  });

  test("treats a present matching image as already available", async () => {
    const fake = makeApi({
      inspectBody: inspectBody({
        os: "linux",
        architecture: "amd64",
        repoDigests: ["nginx@sha256:test"],
      }),
    });

    await Effect.runPromise(
      ensureImage(fake.api, "nginx:1.27", {
        ctx: dockerCtx,
        dialect: dockerPullDialect,
        platform: "linux/amd64",
      }),
    );

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.method).toBe("GET");
  });

  test("pulls a wrong-arch registry image with the pin", async () => {
    const fake = makeApi({
      inspectBody: inspectBody({
        os: "linux",
        architecture: "arm64",
        repoDigests: ["nginx@sha256:test"],
      }),
    });

    await Effect.runPromise(
      ensureImage(fake.api, "nginx:1.27", {
        ctx: dockerCtx,
        dialect: dockerPullDialect,
        platform: "linux/amd64",
      }),
    );

    expect(fake.requests.some((request) => request.path.includes("platform=linux%2Famd64"))).toBe(true);
  });

  test("pulls a registry image when libpod inspect omits Variant against a variant pin", async () => {
    const fake = makeApi({
      inspectBody: inspectBody({
        os: "linux",
        architecture: "arm",
        repoDigests: ["nginx@sha256:test"],
      }),
    });

    await Effect.runPromise(
      ensureImage(fake.api, "nginx:1.27", {
        ctx: podmanCtx,
        dialect: libpodPullDialect,
        platform: "linux/arm/v7",
      }),
    );

    expect(fake.requests.some((request) => request.path.includes("OS=linux"))).toBe(true);
    expect(fake.requests.some((request) => request.path.includes("Arch=arm"))).toBe(true);
    expect(fake.requests.some((request) => request.path.includes("Variant=v7"))).toBe(true);
  });

  test("pulls a registry image when inspect Variant v6 does not match a v7 pin", async () => {
    const fake = makeApi({
      inspectBody: inspectBody({
        os: "linux",
        architecture: "arm",
        variant: "v6",
        repoDigests: ["nginx@sha256:test"],
      }),
    });

    await Effect.runPromise(
      ensureImage(fake.api, "nginx:1.27", {
        ctx: dockerCtx,
        dialect: dockerPullDialect,
        platform: "linux/arm/v7",
      }),
    );

    expect(fake.requests.some((request) => request.path.includes("platform=linux%2Farm%2Fv7"))).toBe(true);
  });

  test("fails a Variant-less local build against a variant pin and does not pull", async () => {
    const fake = makeApi({
      inspectBody: inspectBody({ os: "linux", architecture: "arm", repoDigests: [] }),
    });

    const failure = await Effect.runPromise(
      ensureImage(fake.api, "nginx:1.27", {
        ctx: podmanCtx,
        dialect: libpodPullDialect,
        platform: "linux/arm/v7",
      }).pipe(Effect.flip),
    );

    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.message).toContain("linux/arm");
    expect(failure.message).toContain("linux/arm/v7");
    expect(failure.remediation).toContain("Rebuild the image");
    expect(fake.requests.every((request) => request.method !== "POST")).toBe(true);
  });

  test("rejects malformed references locally before inspecting the engine API (#3665)", async () => {
    const fake = makeApi({ inspectStatus: 200 });

    const failure = await Effect.runPromise(
      ensureImage(fake.api, "busybox:$BB_TAG", {
        ctx: podmanCtx,
        dialect: libpodPullDialect,
      }).pipe(Effect.flip),
    );

    expect(failure).toBeInstanceOf(ProviderConfigError);
    expect(failure.remediation).not.toContain("lando doctor");
    expect(failure.remediation).toContain("image reference");
    expect(fake.requests).toHaveLength(0);
  });

  test("classifies pre-pull inspect reference-format refusals as ProviderConfigError while keeping unrelated HTTP 400 generic (#3665)", async () => {
    const refFailure = await Effect.runPromise(
      ensureImage(
        makeApi({
          inspectStatus: 400,
          inspectBody: '{"message":"invalid reference format"}',
        }).api,
        "busybox:1.36",
        {
          ctx: podmanCtx,
          dialect: libpodPullDialect,
        },
      ).pipe(Effect.flip),
    );

    expect(refFailure).toBeInstanceOf(ProviderConfigError);
    expect(refFailure.remediation).not.toContain("lando doctor");
    expect(refFailure.remediation).toContain("image reference");

    const other400Failure = await Effect.runPromise(
      ensureImage(
        makeApi({
          inspectStatus: 400,
          inspectBody: '{"message":"unsupported inspect option"}',
        }).api,
        "busybox:1.36",
        {
          ctx: podmanCtx,
          dialect: libpodPullDialect,
        },
      ).pipe(Effect.flip),
    );

    expect(other400Failure).toBeInstanceOf(ProviderUnavailableError);
    expect(other400Failure.remediation).toBe(podmanCtx.remediation);
  });

  test("fails closed on an unparseable platform pin instead of keeping the local tag", async () => {
    const fake = makeApi({
      inspectBody: inspectBody({
        os: "linux",
        architecture: "amd64",
        repoDigests: ["nginx@sha256:test"],
      }),
    });

    const failure = await Effect.runPromise(
      ensureImage(fake.api, "nginx:1.27", {
        ctx: dockerCtx,
        dialect: dockerPullDialect,
        platform: "amd64",
      }).pipe(Effect.flip),
    );

    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.message).toContain("amd64");
    expect(failure.remediation).toContain("linux/amd64");
    expect(fake.requests).toHaveLength(0);
  });

  test("fails a wrong-arch local build and does not pull", async () => {
    const fake = makeApi({
      inspectBody: inspectBody({ os: "linux", architecture: "arm64", repoDigests: [] }),
    });

    const failure = await Effect.runPromise(
      ensureImage(fake.api, "nginx:1.27", {
        ctx: dockerCtx,
        dialect: dockerPullDialect,
        platform: "linux/amd64",
      }).pipe(Effect.flip),
    );

    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure.message).toContain("linux/arm64");
    expect(failure.message).toContain("linux/amd64");
    expect(failure.remediation).toContain("Rebuild the image");
    expect(fake.requests.every((request) => request.method !== "POST")).toBe(true);
  });

  test("force:true pulls with the platform pin", async () => {
    const fake = makeApi({
      inspectBody: inspectBody({
        os: "linux",
        architecture: "amd64",
        repoDigests: ["nginx@sha256:test"],
      }),
    });

    await Effect.runPromise(
      ensureImage(fake.api, "nginx:1.27", {
        ctx: dockerCtx,
        dialect: dockerPullDialect,
        force: true,
        platform: "linux/amd64",
      }),
    );

    expect(fake.requests[0]?.method).toBe("POST");
    expect(fake.requests[0]?.path).toContain("platform=linux%2Famd64");
    expect(fake.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  });

  test("makeEnsureImage reads compose.platform and ignores build.platforms", async () => {
    const pinned = makeApi({ inspectStatus: 404 });
    const buildOnly = makeApi({ inspectStatus: 404 });

    await Effect.runPromise(
      makeEnsureImage(pinned.api, { ctx: dockerCtx, dialect: dockerPullDialect })({
        service: service({ platform: "linux/arm64" }),
        ref: "nginx:1.27",
        force: false,
      }),
    );
    await Effect.runPromise(
      makeEnsureImage(buildOnly.api, { ctx: dockerCtx, dialect: dockerPullDialect })({
        service: service({ build: { platforms: ["linux/amd64"] } }),
        ref: "nginx:1.27",
        force: false,
      }),
    );

    expect(pinned.requests[1]?.path).toContain("platform=linux%2Farm64");
    expect(buildOnly.requests[1]?.path).toBe("/images/create?fromImage=nginx&tag=1.27");
  });

  test.each([
    ["a missing image", { inspectStatus: 404 }, false, undefined],
    ["a forced retry after a missing-image create", { inspectStatus: 404 }, true, undefined],
    [
      "a registry image for the wrong platform",
      {
        inspectBody: inspectBody({ os: "linux", architecture: "amd64", repoDigests: ["nginx@sha256:test"] }),
      },
      false,
      "linux/arm64",
    ],
  ] as const)("pull_policy never fails without pulling for %s", async (_label, api, force, platform) => {
    // Given
    const fake = makeApi(api);
    const neverService = {
      ...service(platform === undefined ? undefined : { platform }),
      pullPolicy: "never" as const,
    };

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        makeEnsureImage(fake.api, { ctx: dockerCtx, dialect: dockerPullDialect })({
          service: neverService,
          ref: "nginx:1.27",
          force,
        }),
      ),
    );

    // Then
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error.message).toContain("pull_policy: never");
    expect(error.remediation).toContain("remove pull_policy: never");
    expect(fake.requests.filter((request) => request.method === "POST")).toEqual([]);
  });

  test("pull_policy never accepts a local image on a forced retry without pulling", async () => {
    // Given
    const fake = makeApi({});

    // When
    await Effect.runPromise(
      makeEnsureImage(fake.api, { ctx: dockerCtx, dialect: dockerPullDialect })({
        service: { ...service(), pullPolicy: "never" as const },
        ref: "nginx:1.27",
        force: true,
      }),
    );

    // Then
    expect(fake.requests.map((request) => request.method)).toEqual(["GET"]);
  });
});

describe("ensureImage for a Lando-built image", () => {
  const producedService = (compose?: Record<string, unknown>): ServicePlan =>
    makeServicePlanFixture({
      ...service(compose),
      artifact: { kind: "ref", ref: "lando-build-docker-web-key", origin: "build" },
    });

  test.each([
    ["a missing image", { inspectStatus: 404 }, false, undefined],
    ["a forced retry after a missing-image create", { inspectStatus: 404 }, true, undefined],
    [
      "an image for the wrong platform even when its base left RepoDigests",
      {
        inspectBody: inspectBody({ os: "linux", architecture: "amd64", repoDigests: ["nginx@sha256:base"] }),
      },
      false,
      "linux/arm64",
    ],
  ] as const)("never contacts a registry for %s", async (_label, api, force, platform) => {
    // Given
    const fake = makeApi(api);

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        makeEnsureImage(fake.api, { ctx: dockerCtx, dialect: dockerPullDialect })({
          service: producedService(platform === undefined ? undefined : { platform }),
          ref: "lando-build-docker-web-key",
          force,
        }),
      ),
    );

    // Then
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error.message).toContain("lando-build-docker-web-key");
    expect(error.message).toContain("web");
    expect(error.remediation).toBe("Run `lando rebuild -s web` to build it again.");
    expect(fake.requests.filter((request) => request.method === "POST")).toEqual([]);
  });

  test("accepts a present image on a forced retry without pulling", async () => {
    // Given
    const fake = makeApi({});

    // When
    await Effect.runPromise(
      makeEnsureImage(fake.api, { ctx: dockerCtx, dialect: dockerPullDialect })({
        service: producedService(),
        ref: "lando-build-docker-web-key",
        force: true,
      }),
    );

    // Then
    expect(fake.requests.map((request) => request.method)).toEqual(["GET"]);
  });
});
