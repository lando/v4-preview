import { describe, expect, test } from "bun:test";
import { dockerPullDialect } from "@lando/container-runtime/dialect";
import { buildImagePullRequest } from "@lando/container-runtime/image-pull";
import type { DockerApiClient, DockerHttpRequest, DockerHttpResponse } from "@lando/provider-docker";
import { ProviderUnavailableError, type ServiceStartError } from "@lando/sdk/errors";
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

const providerId = ProviderId.make("docker");
const appId = AppId.make("mailpit-app");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-08-21T00:00:00Z"),
  source: "provider-docker/image-pull.test.ts",
  runtime: 4 as const,
};

const mailpitRef = "axllent/mailpit:v1.30.1";
const builtRef = "lando-build-docker-mailpit-key";

const makeService = (name: string, ref: string, compose?: Record<string, unknown>): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "test",
    provider: providerId,
    artifact: { kind: "ref", ref },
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

const recordImagePull = (images: Set<string>, path: string): void => {
  const params = new URLSearchParams(path.slice(path.indexOf("?") + 1));
  const fromImage = params.get("fromImage") ?? "";
  const tag = params.get("tag") ?? "";
  if (fromImage.length === 0) return;
  images.add(fromImage);
  if (tag.length > 0) {
    images.add(`${fromImage}:${tag}`);
    images.add(`${fromImage}@${tag}`);
  }
};

interface FakeApiOptions {
  readonly images?: Set<string>;
  readonly pullBody?: string;
  readonly pullStatus?: number;
  readonly inspectStatus?: number;
  readonly inspectBody?: unknown;
  readonly createStatus?: number;
  readonly createStatuses?: ReadonlyArray<number>;
  readonly createBody?: string;
}

const makeFakeApi = (options: FakeApiOptions = {}) => {
  const requests: string[] = [];
  const images = options.images ?? new Set<string>();
  const createStatus = options.createStatus ?? 201;
  const createStatuses = options.createStatuses;
  const createBody = options.createBody ?? "";
  const existing = new Set<string>();
  const running = new Set<string>();
  let createIndex = 0;
  const responseFor = (method: string, path: string): DockerHttpResponse => {
    if (method === "GET" && path.startsWith("/networks/")) return { status: 404, body: "" };
    if (path === "/networks/create") return { status: 201, body: "" };
    if (method === "GET" && path.startsWith("/images/") && path.endsWith("/json")) {
      const ref = decodeURIComponent(path.slice("/images/".length, -"/json".length));
      if (options.inspectStatus !== undefined) {
        return {
          status: options.inspectStatus,
          body: JSON.stringify({ message: `inspect HTTP ${options.inspectStatus}` }),
        };
      }
      if (!images.has(ref)) {
        return { status: 404, body: JSON.stringify({ message: `No such image: ${ref}` }) };
      }
      return {
        status: 200,
        body: JSON.stringify(
          options.inspectBody ?? {
            Id: "sha256:test",
            Os: "linux",
            Architecture: "amd64",
            RepoDigests: [`${ref}@sha256:test`],
          },
        ),
      };
    }
    if (method === "POST" && path.startsWith("/images/create?")) {
      if ((options.pullStatus ?? 200) >= 200 && (options.pullStatus ?? 200) < 300) {
        recordImagePull(images, path);
      }
      return {
        status: options.pullStatus ?? 200,
        body: options.pullBody ?? '{"status":"Pull complete"}\n',
      };
    }
    if (method === "GET" && path.startsWith("/containers/") && path.endsWith("/json")) {
      const name = path.slice("/containers/".length, -"/json".length);
      return existing.has(name)
        ? { status: 200, body: JSON.stringify({ State: { Running: running.has(name) } }) }
        : { status: 404, body: "" };
    }
    if (path.startsWith("/containers/create?")) {
      const status = createStatuses?.[createIndex] ?? createStatus;
      createIndex += 1;
      if (status === 201 || status === 409) {
        const name = new URL(`http://localhost${path}`).searchParams.get("name");
        if (name !== null) existing.add(name);
      }
      return { status, body: createBody };
    }
    if (path.endsWith("/start")) {
      running.add(path.slice("/containers/".length, -"/start".length));
      return { status: 204, body: "" };
    }
    if (path.endsWith("/stop")) return { status: 204, body: "" };
    if (method === "DELETE") return { status: 204, body: "" };
    if (method === "GET" && path.startsWith("/containers/json?")) {
      return {
        status: 200,
        body: JSON.stringify(
          Array.from(existing).map((name) => ({
            Id: `${name}-id`,
            Names: [`/${name}`],
            State: running.has(name) ? "running" : "exited",
            Labels: { "dev.lando.app": "mailpit-app" },
          })),
        ),
      };
    }
    return { status: 500, body: '{"message":"unexpected request"}' };
  };
  const api = {
    info: Effect.succeed({ ID: "fixture-docker" }),
    request: ({ method, path }: DockerHttpRequest) => {
      requests.push(`${method} ${path}`);
      return Effect.succeed(responseFor(method, path));
    },
  } satisfies DockerApiClient;
  return { api, requests };
};

const apply = async (plan: AppPlan, api: DockerApiClient) => {
  const provider = await Effect.runPromise(makeRuntimeProvider({ platform: "linux", dockerApi: api }));
  return Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: false })));
};

const applyFailure = async (plan: AppPlan, api: DockerApiClient) => {
  const provider = await Effect.runPromise(makeRuntimeProvider({ platform: "linux", dockerApi: api }));
  return Effect.runPromise(Effect.flip(Effect.scoped(provider.apply(plan, { reconcile: false }))));
};

describe("provider-docker pullArtifact", () => {
  test.each(["always", "missing", "never"] as const)(
    "reports the observed pinned digest for %s",
    async (policy) => {
      // Given
      const ref = `team/helper@sha256:${"a".repeat(64)}`;
      const fake = makeFakeApi({
        images: new Set([ref]),
        inspectBody: { RepoDigests: ["team/helper@sha256:other", ref] },
      });
      const provider = await Effect.runPromise(
        makeRuntimeProvider({ platform: "linux", dockerApi: fake.api }),
      );
      // When
      const artifact = await Effect.runPromise(provider.pullArtifact({ ref, policy }));
      // Then
      expect(artifact).toEqual({ providerId, ref, digest: `sha256:${"a".repeat(64)}` });
      expect(fake.requests).toEqual([
        ...(policy === "always" ? [`POST ${buildImagePullRequest(ref, dockerPullDialect).path}`] : []),
        `GET /images/${encodeURIComponent(ref)}/json`,
      ]);
    },
  );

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
        dockerApi: {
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

  test("reuses a present image when policy is missing even if registry pulls would fail", async () => {
    // Given
    const fake = makeFakeApi({ images: new Set([mailpitRef]), pullStatus: 429 });
    const provider = await Effect.runPromise(makeRuntimeProvider({ platform: "linux", dockerApi: fake.api }));

    // When
    const result = await Effect.runPromise(provider.pullArtifact({ ref: mailpitRef, policy: "missing" }));

    // Then
    expect(result).toEqual({ providerId, ref: mailpitRef, digest: "sha256:test", imageId: "sha256:test" });
    expect(fake.requests).toEqual([`GET /images/${encodeURIComponent(mailpitRef)}/json`]);
  });

  test("forwards the requested platform on an artifact pull", async () => {
    // Given
    const fake = makeFakeApi();
    const provider = await Effect.runPromise(makeRuntimeProvider({ platform: "linux", dockerApi: fake.api }));

    // When
    await Effect.runPromise(
      provider.pullArtifact({ ref: mailpitRef, policy: "always", platform: "linux/arm64" }),
    );

    // Then
    expect(fake.requests).toContain(
      `POST ${buildImagePullRequest(mailpitRef, dockerPullDialect, { platform: "linux/arm64" }).path}`,
    );
  });

  test("POSTs /images/create and returns providerId docker with the ref", async () => {
    const fake = makeFakeApi();
    const provider = await Effect.runPromise(makeRuntimeProvider({ platform: "linux", dockerApi: fake.api }));

    const result = await Effect.runPromise(provider.pullArtifact({ ref: mailpitRef }));

    expect(result).toMatchObject({ providerId: "docker", ref: mailpitRef, digest: "sha256:test" });
    expect(fake.requests).toContain(`POST ${buildImagePullRequest(mailpitRef, dockerPullDialect).path}`);
    expect(fake.requests.some((entry) => entry.startsWith("POST /images/create?"))).toBe(true);
    expect(fake.requests.some((entry) => entry.includes("/libpod/images/pull"))).toBe(false);
  });

  test("publishes pull progress events through eventService", async () => {
    const fake = makeFakeApi({
      pullBody: '{"status":"Downloading","id":"layer1"}\n{"status":"Pull complete","id":"layer1"}\n',
    });
    const published: unknown[] = [];
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        dockerApi: fake.api,
        eventService: {
          publish: (event) =>
            Effect.sync(() => {
              published.push(event);
            }),
        },
      }),
    );

    await Effect.runPromise(provider.pullArtifact({ ref: mailpitRef, policy: "always" }));

    expect(published.length).toBeGreaterThan(0);
  });

  test("treats HTTP 200 NDJSON with error/errorDetail as a pull failure", async () => {
    const fake = makeFakeApi({
      pullBody:
        '{"status":"Pulling"}\n{"error":"manifest unknown","errorDetail":{"message":"manifest unknown"}}\n',
    });
    const provider = await Effect.runPromise(makeRuntimeProvider({ platform: "linux", dockerApi: fake.api }));

    const failure = await Effect.runPromise(Effect.flip(provider.pullArtifact({ ref: mailpitRef })));

    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure._tag).toBe("ProviderUnavailableError");
    expect(failure.message).toContain("manifest unknown");
    expect(failure.remediation ?? "").not.toMatch(/lando destroy/u);
    expect(failure.remediation).toContain("image reference");
    expect(failure.remediation).not.toContain("lando doctor");
  });

  test("fails the pull when post-pull inspect is not 200", async () => {
    const fake = makeFakeApi({ inspectStatus: 404 });
    const provider = await Effect.runPromise(makeRuntimeProvider({ platform: "linux", dockerApi: fake.api }));

    const failure = await Effect.runPromise(Effect.flip(provider.pullArtifact({ ref: mailpitRef })));

    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(failure._tag).toBe("ProviderUnavailableError");
    expect(failure.message).toContain("post-pull inspect HTTP 404");
    expect(failure.remediation ?? "").not.toMatch(/lando destroy/u);
    expect(failure.remediation).toContain("lando doctor --provider=docker");
    expect(fake.requests.some((entry) => entry.startsWith("POST /images/create?"))).toBe(true);
    expect(fake.requests.some((entry) => entry.startsWith("GET /images/") && entry.endsWith("/json"))).toBe(
      true,
    );
  });
});

describe("provider-docker apply image pull", () => {
  test("pulls a missing image before container create", async () => {
    const fake = makeFakeApi();
    const plan = makePlan([makeService("mailpit", mailpitRef)]);

    await apply(plan, fake.api);

    const inspect = fake.requests.indexOf(`GET /images/${encodeURIComponent(mailpitRef)}/json`);
    const pull = fake.requests.indexOf(`POST ${buildImagePullRequest(mailpitRef, dockerPullDialect).path}`);
    const create = fake.requests.indexOf("POST /containers/create?name=lando-mailpit-app--mailpit");
    expect(inspect).toBeGreaterThan(-1);
    expect(pull).toBeGreaterThan(inspect);
    expect(create).toBeGreaterThan(pull);
    expect(fake.requests.filter((entry) => entry.startsWith("POST /containers/create")).length).toBe(1);
  });

  test("inspect-200 plus create-404 pulls once and retries create", async () => {
    const fake = makeFakeApi({
      images: new Set([mailpitRef]),
      createStatuses: [404, 201],
      createBody: JSON.stringify({ message: `No such image: ${mailpitRef}` }),
    });
    const plan = makePlan([makeService("mailpit", mailpitRef)]);

    await apply(plan, fake.api);

    const firstCreate = fake.requests.findIndex((entry) => entry.startsWith("POST /containers/create"));
    const pull = fake.requests.findIndex((entry) => entry.startsWith("POST /images/create?"));
    const secondCreate = fake.requests.findIndex(
      (entry, index) => index > pull && entry.startsWith("POST /containers/create"),
    );
    expect(pull).toBeGreaterThan(firstCreate);
    expect(secondCreate).toBeGreaterThan(pull);
    expect(fake.requests.filter((entry) => entry.startsWith("POST /images/create?"))).toHaveLength(1);
    expect(fake.requests.filter((entry) => entry.startsWith("POST /containers/create"))).toHaveLength(2);
  });

  test("inspect-200 plus create-404 still fails after one pull if retry create is not 201", async () => {
    const fake = makeFakeApi({
      images: new Set([mailpitRef]),
      createStatus: 404,
      createBody: JSON.stringify({ message: `No such image: ${mailpitRef}` }),
    });
    const plan = makePlan([makeService("mailpit", mailpitRef)]);

    const failure = await applyFailure(plan, fake.api);

    expect(failure).toMatchObject({ _tag: "ServiceStartError", service: "mailpit" });
    const startError = failure as ServiceStartError;
    expect(startError.message).toContain("No such image");
    expect(startError.remediation ?? "").not.toMatch(/lando destroy/u);
    expect(startError.remediation).toContain("lando doctor --provider=docker");
    expect(fake.requests.filter((entry) => entry.startsWith("POST /images/create?"))).toHaveLength(1);
    expect(fake.requests.filter((entry) => entry.startsWith("POST /containers/create"))).toHaveLength(2);
  });

  test.each([
    ["is missing before create", {}],
    [
      "is missing only at create",
      {
        images: new Set([builtRef]),
        createStatuses: [404, 201],
        createBody: JSON.stringify({ message: `No such image: ${builtRef}` }),
      },
    ],
  ] as const)("never pulls a Lando-built image that %s", async (_label, options) => {
    // Given a service whose image a Lando build produced.
    const fake = makeFakeApi(options);
    const plan = makePlan([
      { ...makeService("mailpit", builtRef), artifact: { kind: "ref", ref: builtRef, origin: "build" } },
    ]);

    // When
    const failure = await applyFailure(plan, fake.api);

    // Then
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect((failure as ProviderUnavailableError).remediation).toBe(
      "Run `lando rebuild -s mailpit` to build it again.",
    );
    expect(fake.requests.some((entry) => entry.startsWith("POST /images/create?"))).toBe(false);
  });

  test("forwards an explicit service platform on pull", async () => {
    const fake = makeFakeApi();
    const plan = makePlan([makeService("mailpit", mailpitRef, { platform: "linux/amd64" })]);

    await apply(plan, fake.api);

    const pull = fake.requests.find((entry) => entry.startsWith("POST /images/create?"));
    expect(pull).toContain("platform=linux%2Famd64");
  });

  test("pulls a wrong-arch registry image with the service platform", async () => {
    const fake = makeFakeApi({
      images: new Set([mailpitRef]),
      inspectBody: {
        Os: "linux",
        Architecture: "arm64",
        RepoDigests: [`${mailpitRef}@sha256:test`],
      },
    });
    const plan = makePlan([makeService("mailpit", mailpitRef, { platform: "linux/amd64" })]);

    await apply(plan, fake.api);

    expect(fake.requests.filter((entry) => entry.startsWith("POST /images/create?"))).toEqual([
      `POST ${buildImagePullRequest(mailpitRef, dockerPullDialect, { platform: "linux/amd64" }).path}`,
    ]);
  });

  test("fails a wrong-arch local build without pulling", async () => {
    const fake = makeFakeApi({
      images: new Set([mailpitRef]),
      inspectBody: { Os: "linux", Architecture: "arm64", RepoDigests: [] },
    });
    const plan = makePlan([makeService("mailpit", mailpitRef, { platform: "linux/amd64" })]);

    const failure = await applyFailure(plan, fake.api);

    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect((failure as ProviderUnavailableError).message).toContain("linux/arm64");
    expect((failure as ProviderUnavailableError).message).toContain("linux/amd64");
    expect(fake.requests.some((entry) => entry.startsWith("POST /images/create?"))).toBe(false);
    expect(fake.requests.some((entry) => entry.startsWith("POST /containers/create"))).toBe(false);
  });

  test("force:true includes the service platform on the retry pull", async () => {
    const fake = makeFakeApi({
      images: new Set([mailpitRef]),
      createStatuses: [404, 201],
      createBody: JSON.stringify({ message: `No such image: ${mailpitRef}` }),
    });
    const plan = makePlan([makeService("mailpit", mailpitRef, { platform: "linux/amd64" })]);

    await apply(plan, fake.api);

    const pulls = fake.requests.filter((entry) => entry.startsWith("POST /images/create?"));
    expect(pulls).toHaveLength(1);
    expect(pulls[0]).toContain("platform=linux%2Famd64");
  });

  test("does not pull-pin a build-only service from build.platforms", async () => {
    const fake = makeFakeApi();
    const plan = makePlan([
      {
        ...makeService("mailpit", mailpitRef, { build: { platforms: ["linux/amd64"] } }),
        artifact: {
          kind: "build",
          context: AbsolutePath.make("/tmp/mailpit-build"),
          specInline: "FROM scratch",
        },
      },
    ]);

    const failure = await applyFailure(plan, fake.api);

    expect(failure).toMatchObject({ _tag: "ServiceStartError" });
    expect(fake.requests.some((entry) => entry.startsWith("POST /images/create?"))).toBe(false);
    expect(fake.requests.some((entry) => entry.includes("platform="))).toBe(false);
  });

  test("does not recommend lando destroy when image pull fails during apply", async () => {
    const fake = makeFakeApi({
      pullBody: '{"errorDetail":{"message":"denied for axllent/mailpit:v1.30.1"},"error":"denied"}\n',
    });
    const plan = makePlan([makeService("mailpit", mailpitRef)]);

    const failure = await applyFailure(plan, fake.api);

    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect((failure as ProviderUnavailableError).remediation ?? "").not.toMatch(/lando destroy/u);
    expect(fake.requests.some((entry) => entry.startsWith("POST /containers/create"))).toBe(false);
  });
});
