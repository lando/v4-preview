import { describe, expect, test } from "bun:test";
import { PortablePath, type ServicePlan } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { dockerPullDialect, libpodPullDialect } from "../src/dialect.ts";
import { makeDockerApiClient, resetDockerApiPrefixCache } from "../src/docker/api-client.ts";
import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import { ensureImage, makeEnsureImage } from "../src/image-ensure.ts";
import { findImage, pullImage } from "../src/image-pull.ts";
import { commonContainerLabels } from "../src/plan.ts";
import { bringUpRecreateReasons } from "../src/podman/bring-up-recreate.ts";
import { containerName, ctx, fakeApi, planFor, servicePlan } from "./command-supervision-create-fixture.ts";
import { bringUp } from "./support/service-creation.ts";

const CHECKED = "a".repeat(64);
const MOVED = "b".repeat(64);
const reference = "mariadb:latest";

const inspectedImage = (id: string, extra: Readonly<Record<string, unknown>> = {}) =>
  JSON.stringify({
    Id: id,
    RepoDigests: [`mariadb@sha256:${"d".repeat(64)}`],
    Config: { Env: ["PATH=/usr/bin", "MARIADB_VERSION=1:13.1.2+maria~ubu2404", "SECRET_TOKEN=hunter2"] },
    ...extra,
  });

/** An engine holding one local image, replaced by `pulled` when something pulls. */
const engine = (local: string | undefined, pulled = local) => {
  const requests: EngineHttpRequest[] = [];
  let current = local;
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(request);
        if (request.method === "POST") {
          current = pulled;
          return { status: 200, body: "" };
        }
        return current === undefined ? { status: 404, body: "{}" } : { status: 200, body: current };
      }),
  };
  return { api, pulls: () => requests.filter(({ method }) => method === "POST").length };
};

describe.each([
  ["docker", dockerPullDialect, `sha256:${CHECKED}`],
  ["libpod", libpodPullDialect, CHECKED],
] as const)("%s image facts", (_name, dialect, id) => {
  test.each(["missing", "never", "always"] as const)(
    "a %s pull reads only the variables asked for",
    async (policy) => {
      const { api } = engine(inspectedImage(id));
      const pulled = await Effect.runPromise(
        pullImage(api, reference, { ctx, dialect, policy, readEnv: ["MARIADB_VERSION", "PG_MAJOR"] }),
      );
      expect(pulled).toMatchObject({ imageId: id });
      expect(pulled.env).toEqual({ MARIADB_VERSION: "1:13.1.2+maria~ubu2404" });
    },
  );

  test("only a lookup asking for the image command gets it", async () => {
    const command = ["postgres", "-c", "shared_preload_libraries=pg_stat_statements"];
    const { api } = engine(inspectedImage(id, { Config: { Cmd: command } }));
    expect(await Effect.runPromise(findImage(api, reference, { ctx, dialect }))).not.toHaveProperty(
      "command",
    );
    const found = await Effect.runPromise(findImage(api, reference, { ctx, dialect, readCommand: true }));
    expect(found?.command).toEqual(command);
  });

  test("a lookup reports what a pull without a registry reports", async () => {
    const { api, pulls } = engine(inspectedImage(id));
    const options = { ctx, dialect, readEnv: ["MARIADB_VERSION"] } as const;
    const found = await Effect.runPromise(findImage(api, reference, options));
    expect(found).toEqual(
      await Effect.runPromise(pullImage(api, reference, { ...options, policy: "never" })),
    );
    expect(found).toMatchObject({ imageId: id, env: { MARIADB_VERSION: "1:13.1.2+maria~ubu2404" } });
    expect(pulls()).toBe(0);
  });

  test("a pull that asks for no variables returns none", async () => {
    const { api } = engine(inspectedImage(id));
    const pulled = await Effect.runPromise(pullImage(api, reference, { ctx, dialect, policy: "missing" }));
    expect(pulled).not.toHaveProperty("env");
  });

  test.each([
    ["present", inspectedImage(id)],
    ["missing", undefined],
  ] as const)("ensuring a %s image reports the id a pull reports", async (_state, local) => {
    const { api } = engine(local, inspectedImage(id));
    expect(await Effect.runPromise(ensureImage(api, reference, { ctx, dialect }))).toBe(id);
  });
});

describe("a local image for another platform", () => {
  const other = { Os: "linux", Architecture: "arm64" };
  const pinned = { ctx, dialect: dockerPullDialect, platform: "linux/amd64" } as const;

  test("is replaced by the pull that reports the image, so creating the container pulls nothing new", async () => {
    const { api, pulls } = engine(
      inspectedImage(CHECKED, other),
      inspectedImage(MOVED, { Os: "linux", Architecture: "amd64" }),
    );
    const pulled = await Effect.runPromise(pullImage(api, reference, { ...pinned, policy: "missing" }));
    const ensured = await Effect.runPromise(ensureImage(api, reference, pinned));
    expect([pulled.imageId, ensured]).toEqual([MOVED, MOVED]);
    expect(pulls()).toBe(1);
  });

  test("is not what a lookup for the pinned platform finds, because a start would replace it", async () => {
    const { api, pulls } = engine(inspectedImage(CHECKED, other));
    expect(await Effect.runPromise(findImage(api, reference, pinned))).toBeUndefined();
    const builtHere = engine(inspectedImage(CHECKED, { ...other, RepoDigests: [] }));
    expect(await Effect.runPromise(findImage(builtHere.api, reference, pinned))).toMatchObject({
      imageId: CHECKED,
    });
    expect(pulls()).toBe(0);
  });

  /**
   * Docker with its containerd store, which names an image by its registry digest. Moby answers
   * `platform` from API 1.49 and drops `Descriptor` below 1.48, by the version of each request.
   */
  const containerdStore = async (input: { readonly api: string; readonly holdsPinned: boolean }) => {
    let holdsPinned = input.holdsPinned;
    let id = `sha256:${CHECKED}`;
    let pulls = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const { pathname, searchParams } = new URL(request.url);
        const minor = Number(/^\/v1\.(\d+)\//u.exec(pathname)?.[1]);
        const headers = { "Api-Version": input.api, "Min-API-Version": "1.24" };
        if (request.method === "POST") {
          pulls += 1;
          holdsPinned = true;
          id = `sha256:${MOVED}`;
          return new Response("", { headers });
        }
        const asked = searchParams.get("platform");
        if (asked !== null && minor >= 49) {
          expect(JSON.parse(asked)).toEqual({ os: "linux", architecture: "amd64" });
          if (!holdsPinned) return Response.json({ message: "No such image" }, { status: 404, headers });
        }
        return Response.json(
          {
            ...other,
            Id: id,
            RepoDigests: [`mariadb@${id}`],
            ...(minor >= 48 ? { Descriptor: { digest: id } } : {}),
          },
          { headers },
        );
      },
    });
    resetDockerApiPrefixCache();
    const { request } = makeDockerApiClient(
      { host: server.url.origin, transport: { kind: "plain" } },
      { ...ctx, env: {} },
      { env: {} },
    );
    if (request === undefined) throw new TypeError("Expected a Docker request client.");
    const acquire = async () => {
      const pulled = await Effect.runPromise(
        pullImage({ request }, reference, { ...pinned, policy: "missing" }),
      );
      return [pulled.imageId, await Effect.runPromise(ensureImage({ request }, reference, pinned))];
    };
    return {
      acquire,
      pulls: () => pulls,
      [Symbol.asyncDispose]: async () => {
        resetDockerApiPrefixCache();
        await server.stop(true);
      },
    };
  };

  test.each([
    ["a daemon that can say it holds the platform", "1.51", true],
    ["a daemon too old to say, which holds it", "1.47", true],
    // Creating the container reports the missing platform, which pulls it once.
    ["a daemon too old to say, which lacks it", "1.47", false],
  ])("is kept on every start by %s", async (_name, api, holdsPinned) => {
    await using store = await containerdStore({ api, holdsPinned });
    const kept = `sha256:${CHECKED}`;
    expect(await store.acquire()).toEqual([kept, kept]);
    expect(await store.acquire()).toEqual([kept, kept]);
    expect(store.pulls()).toBe(0);
  });

  test("is replaced once, before the change, by a daemon that says it lacks the platform", async () => {
    await using store = await containerdStore({ api: "1.51", holdsPinned: false });
    const moved = `sha256:${MOVED}`;
    expect(await store.acquire()).toEqual([moved, moved]);
    expect(await store.acquire()).toEqual([moved, moved]);
    expect(store.pulls()).toBe(1);
  });
});

describe("a local image that already answers for the platform pin", () => {
  test.each([
    ["a variant the engine does not report", "linux/arm64/v8", { Architecture: "arm64" }],
    ["a 32-bit variant the engine does not report", "linux/arm/v7", { Architecture: "arm" }],
    ["the kernel spelling of amd64", "linux/x86_64", { Architecture: "amd64" }],
    ["the kernel spelling of arm64", "linux/aarch64", { Architecture: "arm64" }],
    ["an image labelled with the kernel spelling", "linux/arm64", { Architecture: "aarch64" }],
  ] as const)("pulls nothing for %s", async (_name, platform, image) => {
    const { api, pulls } = engine(inspectedImage(CHECKED, { Os: "linux", ...image }), inspectedImage(MOVED));
    const options = { ctx, dialect: libpodPullDialect, platform } as const;
    const pulled = await Effect.runPromise(pullImage(api, reference, { ...options, policy: "missing" }));
    const ensured = await Effect.runPromise(ensureImage(api, reference, options));
    expect([pulled.imageId, ensured]).toEqual([CHECKED, CHECKED]);
    expect(pulls()).toBe(0);
  });
});

const database = (overrides: Partial<ServicePlan> = {}): ServicePlan =>
  servicePlan({
    artifact: { kind: "ref", ref: reference },
    extensions: {},
    dataVersion: {
      target: PortablePath.make("/var/lib/mysql"),
      label: "MariaDB",
      series: { image: "13.1", imageId: `sha256:${CHECKED}`, depth: 2, records: [], upgrade: "in-place" },
      refusals: [],
    },
    ...overrides,
  });

const { dataVersion: _dataVersion, ...unread } = database();
const built = database({ artifact: { kind: "ref", ref: "lando-build-db", origin: "build" } });

describe("creating a database container", () => {
  const replace = (service: ServicePlan, image: string) => {
    const plan = planFor(service);
    const fake = fakeApi(plan, {
      existing: [containerName(service)],
      existingLabels: Result.getOrThrow(commonContainerLabels(plan, service)),
      image: { status: 200, body: JSON.stringify({ Id: image, Config: {} }) },
    });
    const run = bringUp(plan, {
      api: fake.api,
      ctx,
      reconcile: true,
      ensureImage: makeEnsureImage(fake.api, { ctx, dialect: dockerPullDialect }),
    });
    return { ...fake, run };
  };
  const touched = (requests: readonly EngineHttpRequest[]) =>
    requests.filter(
      ({ method, path }) =>
        method === "DELETE" || path.endsWith("/stop") || path.startsWith("/containers/create?"),
    );

  test("goes ahead when the engine spells the checked id without its algorithm", async () => {
    const app = replace(database(), CHECKED);
    await Effect.runPromise(app.run);
    expect(app.requests.some(({ path }) => path.startsWith("/containers/create?"))).toBe(true);
  });

  test.each([
    ["the tag moved", database(), reference],
    ["another command built the image again", built, "lando-build-db"],
  ])("fails before touching the old container when %s after the check", async (_name, service, ref) => {
    const app = replace(service, `sha256:${MOVED}`);
    const error = await Effect.runPromise(Effect.flip(app.run));
    expect(error).toMatchObject({
      _tag: "ServiceStartError",
      operation: "bringUp.create",
      message: expect.stringContaining(ref),
      remediation: expect.stringContaining("Run the same command again"),
    });
    expect(touched(app.requests)).toEqual([]);
  });

  test("does not compare a plan no image was read for", async () => {
    const app = replace(unread, `sha256:${MOVED}`);
    await Effect.runPromise(app.run);
    expect(app.requests.some(({ path }) => path.startsWith("/containers/create?"))).toBe(true);
  });

  test("checks again after a forced pull", async () => {
    const service = database();
    const fake = fakeApi(planFor(service), { firstCreateMissingImage: true });
    const error = await Effect.runPromise(
      Effect.flip(
        bringUp(planFor(service), {
          api: fake.api,
          ctx,
          retryCreateOnMissingImage: true,
          ensureImage: ({ force }) => Effect.succeed(force ? MOVED : CHECKED),
        }),
      ),
    );
    expect(error).toMatchObject({ _tag: "ServiceStartError", operation: "bringUp.create" });
    expect(fake.requests.filter(({ path }) => path.startsWith("/containers/create?"))).toHaveLength(1);
  });
});

test.each([
  ["another image under the same digestless tag", database(), `sha256:${MOVED}`, ["config"]],
  ["another image under the same build name", built, `sha256:${MOVED}`, ["config"]],
  ["the same image", database(), CHECKED, []],
  ["the same built image", built, CHECKED, []],
  [
    "a tag whose digest is already in the create fingerprint",
    database({ artifact: { kind: "ref", ref: reference, digest: `sha256:${"d".repeat(64)}` } }),
    `sha256:${MOVED}`,
    [],
  ],
  ["a plan no image was read for", unread, `sha256:${MOVED}`, []],
] as const)("recreate reasons for a container running %s", (_name, service, imageId, expected) => {
  const plan = planFor(service);
  const labels = Result.getOrThrow(commonContainerLabels(plan, service));
  // A preview that can't settle another setting yet still knows the image.
  for (const open of [[], ["route-urls"], ["private-file-copies"]] as const)
    expect(
      Result.getOrThrow(bringUpRecreateReasons(plan, service, { labels, imageId }, new Set(open))),
    ).toEqual([...expected]);
});
