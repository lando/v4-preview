import { describe, expect, test } from "bun:test";
import { libpodPullDialect } from "@lando/container-runtime/dialect";
import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
} from "@lando/container-runtime/engine-api";
import { buildImagePullRequest } from "@lando/container-runtime/image-pull";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";
import { makeRuntimeProvider } from "./provider-fixture.ts";

const providerId = ProviderId.make("podman");
const appId = AppId.make("mailpit-app");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
  source: "provider-podman/image-pull-provider.test.ts",
  runtime: 4 as const,
};
const mailpitRef = "axllent/mailpit:v1.30.1";

const makeService = (
  name: string,
  ref: string,
  compose?: Record<string, unknown>,
  artifact: ServicePlan["artifact"] = { kind: "ref", ref },
): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "test",
    provider: providerId,
    artifact,
    extensions: compose === undefined ? {} : { compose },
  });

const makePlan = (services: ReadonlyArray<ServicePlan>): AppPlan =>
  makeExecutableAppPlanFixture({
    id: appId,
    name: "Mailpit App",
    slug: "mailpit-app",
    root: AbsolutePath.make("/tmp/mailpit-app"),
    provider: providerId,
    services: Object.fromEntries(services.map((entry) => [entry.name, entry])),
    primaryService: undefined,
    networking: { perAppBridge: { name: "lando-mailpit-app", driver: "bridge" } },
    metadata,
  });

interface FakeApiOptions {
  readonly inspectStatus?: number;
  readonly inspectBody?: unknown;
  readonly createStatuses?: ReadonlyArray<number>;
}

const makeFakeApi = (options: FakeApiOptions = {}) => {
  const requests: string[] = [];
  const pulledImages = new Set<string>();
  const existing = new Set<string>();
  const running = new Set<string>();
  let createIndex = 0;
  const api = {
    info: Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } }),
    ping: Effect.void,
    request: (request: EngineHttpRequest) => {
      requests.push(`${request.method} ${request.path}`);
      const responseFor = (): EngineHttpResponse => {
        if (request.path.startsWith("/containers/json?")) return { status: 200, body: "[]" };
        if (request.method === "GET" && request.path.startsWith("/networks/"))
          return { status: 404, body: "" };
        if (request.path === "/networks/create" || request.path === "/libpod/networks/create")
          return { status: 201, body: "" };
        if (request.method === "GET" && request.path.includes("/images/") && request.path.endsWith("/json")) {
          const ref = decodeURIComponent(request.path.slice("/libpod/images/".length, -"/json".length));
          return {
            status: pulledImages.has(ref) ? 200 : (options.inspectStatus ?? 404),
            body: JSON.stringify(
              options.inspectBody ?? {
                Os: "linux",
                Architecture: "arm64",
                RepoDigests: [`${ref}@sha256:test`],
              },
            ),
          };
        }
        if (request.method === "POST" && request.path.startsWith("/libpod/images/pull")) {
          pulledImages.add(new URL(`http://localhost${request.path}`).searchParams.get("reference") ?? "");
          return { status: 200, body: '{"status":"Pull complete"}\n' };
        }
        if (
          request.method === "GET" &&
          request.path.startsWith("/containers/") &&
          request.path.endsWith("/json")
        ) {
          const name = decodeURIComponent(request.path.slice("/containers/".length, -"/json".length));
          return existing.has(name)
            ? { status: 200, body: JSON.stringify({ State: { Running: running.has(name) } }) }
            : { status: 404, body: "" };
        }
        if (request.path.startsWith("/containers/create?")) {
          const status = options.createStatuses?.[createIndex] ?? 201;
          createIndex += 1;
          if (status === 201 || status === 409) {
            const name = new URL(`http://localhost${request.path}`).searchParams.get("name");
            if (name !== null) existing.add(name);
          }
          return { status, body: "" };
        }
        if (request.path.endsWith("/start")) {
          running.add(request.path.slice("/containers/".length, -"/start".length));
          return { status: 204, body: "" };
        }
        return { status: 500, body: `unexpected ${request.method} ${request.path}` };
      };
      return Effect.succeed(responseFor());
    },
  } satisfies PodmanApiClient;
  return { api, requests };
};

const apply = async (plan: AppPlan, api: PodmanApiClient) => {
  const provider = await Effect.runPromise(
    makeRuntimeProvider({
      platform: "linux",
      env: {},
      podmanApi: api,
      conflictDetector: () => Effect.void,
    }),
  );
  return Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: false })));
};

const applyFailure = async (plan: AppPlan, api: PodmanApiClient) => {
  const provider = await Effect.runPromise(
    makeRuntimeProvider({
      platform: "linux",
      env: {},
      podmanApi: api,
      conflictDetector: () => Effect.void,
    }),
  );
  return Effect.runPromise(Effect.flip(Effect.scoped(provider.apply(plan, { reconcile: false }))));
};

describe("provider-podman apply image pull", () => {
  test.each(["always", "missing", "never"] as const)(
    "reports the observed pinned digest for %s",
    async (policy) => {
      // Given
      const ref = `team/helper@sha256:${"a".repeat(64)}`;
      const fake = makeFakeApi({
        inspectStatus: 200,
        inspectBody: { RepoDigests: ["team/helper@sha256:other", ref] },
      });
      const provider = await Effect.runPromise(
        makeRuntimeProvider({
          platform: "linux",
          env: {},
          podmanApi: fake.api,
          conflictDetector: () => Effect.void,
        }),
      );
      // When
      const artifact = await Effect.runPromise(provider.pullArtifact({ ref, policy }));
      // Then
      expect(artifact).toEqual({ providerId, ref, digest: `sha256:${"a".repeat(64)}` });
      expect(fake.requests).toEqual([
        ...(policy === "always" ? [`POST ${buildImagePullRequest(ref, libpodPullDialect).path}`] : []),
        `GET /libpod/images/${encodeURIComponent(ref)}/json`,
      ]);
    },
  );

  test("forwards the requested platform on an artifact pull", async () => {
    // Given
    const ref = "docker.io/library/alpine:3.20";
    const fake = makeFakeApi({ inspectStatus: 200 });
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        env: {},
        podmanApi: fake.api,
        conflictDetector: () => Effect.void,
      }),
    );

    // When
    await Effect.runPromise(provider.pullArtifact({ ref, policy: "always", platform: "linux/arm64" }));

    // Then
    expect(fake.requests).toContain(
      `POST ${buildImagePullRequest(ref, libpodPullDialect, { platform: "linux/arm64" }).path}`,
    );
  });

  test("apply forwards the complete resolved environment callback", async () => {
    // Given
    const service = {
      ...makeService("mailpit", mailpitRef),
      environment: {
        PLAIN: "visible",
        TOKEN: { _tag: "SecretRef", reference: "API_TOKEN" } as const,
        SSH_AUTH_SOCK: "/run/lando/ssh-agent/agent.sock",
      },
    };
    const fake = makeFakeApi();
    const creates: unknown[] = [];
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        env: {},
        conflictDetector: () => Effect.void,
        podmanApi: {
          ...fake.api,
          request: (request) => {
            if (request.path.startsWith("/containers/create?")) creates.push(request.body);
            return fake.api.request(request);
          },
        },
      }),
    );
    // When
    await Effect.runPromise(
      Effect.scoped(
        provider.apply(makePlan([service]), {
          reconcile: false,
          resolveServiceEnvironment: () =>
            Effect.succeed({ ...service.environment, TOKEN: "resolved-canary" }),
        }),
      ),
    );
    // Then
    expect(creates).toEqual([
      expect.objectContaining({
        Env: ["PLAIN=visible", "TOKEN=resolved-canary", "SSH_AUTH_SOCK=/run/lando/ssh-agent/agent.sock"],
      }),
    ]);
  });

  test("pre-pulls a missing image through the same ensure path", async () => {
    const fake = makeFakeApi();
    const plan = makePlan([makeService("mailpit", mailpitRef)]);

    await apply(plan, fake.api);

    const inspect = fake.requests.findIndex(
      (entry) => entry === `GET /libpod/images/${encodeURIComponent(mailpitRef)}/json`,
    );
    const pull = fake.requests.findIndex((entry) =>
      entry.startsWith(`POST ${buildImagePullRequest(mailpitRef, libpodPullDialect).path}`),
    );
    const create = fake.requests.findIndex((entry) => entry.startsWith("POST /containers/create?"));
    expect(inspect).toBeGreaterThan(-1);
    expect(pull).toBeGreaterThan(inspect);
    expect(create).toBeGreaterThan(pull);
  });

  test("forwards an explicit service platform on the libpod pull", async () => {
    const fake = makeFakeApi();
    const plan = makePlan([makeService("mailpit", mailpitRef, { platform: "linux/amd64" })]);

    await apply(plan, fake.api);

    expect(fake.requests).toContain(
      `POST ${buildImagePullRequest(mailpitRef, libpodPullDialect, { platform: "linux/amd64" }).path}`,
    );
    expect(
      fake.requests.some(
        (entry) => entry.startsWith("POST /libpod/images/pull") && entry.includes("platform="),
      ),
    ).toBe(false);
  });

  test("pulls a wrong-arch registry image with the service platform", async () => {
    const fake = makeFakeApi({
      inspectStatus: 200,
      inspectBody: { Os: "linux", Architecture: "arm64", RepoDigests: [`${mailpitRef}@sha256:test`] },
    });
    const plan = makePlan([makeService("mailpit", mailpitRef, { platform: "linux/amd64" })]);

    await apply(plan, fake.api);

    expect(fake.requests).toContain(
      `POST ${buildImagePullRequest(mailpitRef, libpodPullDialect, { platform: "linux/amd64" }).path}`,
    );
  });

  test("starts from a local image whose inspect reports no variant against a linux/arm/v7 pin", async () => {
    const fake = makeFakeApi({
      inspectStatus: 200,
      inspectBody: { Os: "linux", Architecture: "arm", RepoDigests: [`${mailpitRef}@sha256:test`] },
    });
    const plan = makePlan([makeService("mailpit", mailpitRef, { platform: "linux/arm/v7" })]);

    await apply(plan, fake.api);

    expect(fake.requests.some((entry) => entry.startsWith("POST /libpod/images/pull"))).toBe(false);
    expect(fake.requests.some((entry) => entry.startsWith("POST /containers/create"))).toBe(true);
  });

  test("re-pulls a registry image of another variant against a linux/arm/v7 pin", async () => {
    const fake = makeFakeApi({
      inspectStatus: 200,
      inspectBody: {
        Os: "linux",
        Architecture: "arm",
        Variant: "v6",
        RepoDigests: [`${mailpitRef}@sha256:test`],
      },
    });
    const plan = makePlan([makeService("mailpit", mailpitRef, { platform: "linux/arm/v7" })]);

    await apply(plan, fake.api);

    expect(fake.requests).toContain(
      `POST ${buildImagePullRequest(mailpitRef, libpodPullDialect, { platform: "linux/arm/v7" }).path}`,
    );
  });

  test("fails a local build of another variant against a variant pin without pulling", async () => {
    const fake = makeFakeApi({
      inspectStatus: 200,
      inspectBody: { Os: "linux", Architecture: "arm", Variant: "v6", RepoDigests: [] },
    });
    const plan = makePlan([makeService("mailpit", mailpitRef, { platform: "linux/arm/v7" })]);

    const failure = await applyFailure(plan, fake.api);

    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect((failure as ProviderUnavailableError).message).toContain("linux/arm/v6");
    expect((failure as ProviderUnavailableError).message).toContain("linux/arm/v7");
    expect(fake.requests.some((entry) => entry.startsWith("POST /libpod/images/pull"))).toBe(false);
    expect(fake.requests.some((entry) => entry.startsWith("POST /containers/create"))).toBe(false);
  });

  test("fails a wrong-arch local build without pulling", async () => {
    const fake = makeFakeApi({
      inspectStatus: 200,
      inspectBody: { Os: "linux", Architecture: "arm64", RepoDigests: [] },
    });
    const plan = makePlan([makeService("mailpit", mailpitRef, { platform: "linux/amd64" })]);

    const failure = await applyFailure(plan, fake.api);

    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect((failure as ProviderUnavailableError).message).toContain("linux/arm64");
    expect(fake.requests.some((entry) => entry.startsWith("POST /libpod/images/pull"))).toBe(false);
    expect(fake.requests.some((entry) => entry.startsWith("POST /containers/create"))).toBe(false);
  });

  test("does not pull-pin a build-only service from build.platforms", async () => {
    const fake = makeFakeApi();
    const plan = makePlan([
      makeService(
        "mailpit",
        mailpitRef,
        { build: { platforms: ["linux/amd64"] } },
        { kind: "build", context: AbsolutePath.make("/tmp/mailpit-build"), specInline: "FROM scratch" },
      ),
    ]);

    const failure = await applyFailure(plan, fake.api);

    expect(failure).toMatchObject({ _tag: "ServiceStartError" });
    expect(fake.requests.some((entry) => entry.startsWith("POST /libpod/images/pull"))).toBe(false);
  });
});
