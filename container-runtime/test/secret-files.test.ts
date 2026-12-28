import { describe, expect, test } from "bun:test";
import { ProviderUnavailableError, SecretNotFoundError } from "@lando/sdk/errors";
import {
  AppId,
  PortablePath,
  ProviderId,
  type SecretFilePlan,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ApplyOptions, ContainerSecretsRequest, ProviderError } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Redacted, Schema, Stream } from "effect";
import { holdsSecretFiles } from "../src/app-secret-files.ts";
import { makeProviderDataPlane } from "../src/data-plane.ts";
import { type LifecycleDialect, dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import type { EngineHttpApi } from "../src/engine-api.ts";
import { prepareEphemeralServiceRun } from "../src/podman/bring-up.ts";
import { redactorFor } from "../src/redact.ts";
import { readContainerSecrets } from "../src/runtime-provider.ts";
import { encodeUstarHeader, endOfArchive, padToBlock } from "../src/tar.ts";
import { ownedNetworkInspection } from "./network-inspection-fixture.ts";
import { fixtureHelperOptions } from "./support/exec-supervision.ts";
import { FakeEngine } from "./support/fake-engine.ts";
import { json } from "./support/fake-engine-state.ts";
import { tarFiles } from "./support/secret-file-archives.ts";
import { bringUp, commonContainerLabels } from "./support/service-creation.ts";

const provider = ProviderId.make("podman");
const name = ServiceName.make("web");
const app = AppId.make("secret-files");
const containerName = "lando-secret-files--web";
const canary = "delivered secret canary";
const ctx = { providerId: provider, env: {}, remediation: "Retry." };
const decodeTarget = Schema.decodeUnknownSync(PortablePath);

const secretFile = (target: string, overrides: Partial<SecretFilePlan> = {}): SecretFilePlan => ({
  name: "token",
  target: decodeTarget(target),
  uid: 0,
  gid: 0,
  mode: 0o444,
  source: { kind: "environment", variable: "TOKEN" },
  ...overrides,
});
const TOKEN = secretFile("/run/secrets/token");

interface FixtureOptions {
  readonly service?: Partial<ServicePlan>;
  readonly secretFiles?: ReadonlyArray<SecretFilePlan>;
  readonly seeded?: "created" | "running" | "exited";
  /** What the seeded container's secret file holds; unset when it has none. */
  readonly held?: string;
  /** False when a mounted host file is gone, so Docker finds no path in the container. */
  readonly opens?: boolean;
  readonly createConflict?: boolean;
  readonly createResponse?: { readonly status: number; readonly body: string };
  readonly imageVolume?: string;
  readonly imageVolumeType?: string;
  readonly dialect?: LifecycleDialect;
  readonly reconcile?: boolean;
  readonly resolve?: ApplyOptions["resolveSecretFiles"];
}

const fixture = (options: FixtureOptions = {}) => {
  const secretFiles = options.secretFiles ?? [TOKEN];
  const service = makeServicePlanFixture({
    name,
    type: "generic",
    provider,
    artifact: { kind: "ref", ref: "fixture" },
    command: ["serve"],
    ...(secretFiles.length === 0 ? {} : { secretFiles }),
    ...options.service,
  });
  const plan = makeExecutableAppPlanFixture({
    id: app,
    slug: app,
    provider,
    services: { [name]: service },
    networking: { perAppBridge: { name: "secret-network", driver: "bridge" } },
    primaryService: undefined,
  });
  const engine = new FakeEngine();
  engine.assets.images.set("fixture", { Id: "sha256:image", Size: 1, Config: { Labels: {} } });
  const seed = (status: "created" | "running" | "exited") => {
    engine.seedContainer(containerName, { Image: "fixture", Labels: commonContainerLabels(plan, service) });
    const container = engine.containers.get(containerName);
    if (container === undefined) throw new TypeError("Missing seeded container");
    container.status = status;
    if (options.held !== undefined) container.archives.set("//seeded", tarOf(TOKEN.target, options.held));
  };
  if (options.seeded !== undefined && options.createConflict !== true) seed(options.seeded);
  const seedAs = (name: string) => {
    engine.seedContainer(name, { Image: "fixture", Labels: commonContainerLabels(plan, service) });
    const container = engine.containers.get(name);
    if (container !== undefined) container.status = "running";
  };
  /** What the container held at each start, by path. */
  const starts: Array<ReturnType<typeof tarFiles>> = [];
  engine.observers.set("container.start", () => {
    const container = engine.containers.get(containerName);
    starts.push([...(container?.archives.values() ?? [])].flatMap(tarFiles));
  });
  const request: NonNullable<EngineHttpApi["request"]> = (input) => {
    if (input.method === "HEAD") return Effect.succeed(json(options.opens === false ? 404 : 200, {}));
    if (input.method === "GET" && input.path.startsWith("/networks/"))
      return Effect.succeed(json(200, ownedNetworkInspection(plan, "secret-network")));
    if (input.method === "POST" && input.path.endsWith("/stop")) {
      engine.requests.push({ operation: "container.start", method: "POST", path: "stop" });
      return Effect.succeed(json(204, {}));
    }
    return Effect.suspend(() => {
      if (input.method === "POST" && input.path.startsWith("/containers/create?")) {
        if (options.createConflict === true) seed(options.seeded ?? "created");
        if (options.createResponse !== undefined) return Effect.succeed(options.createResponse);
      }
      return engine.request(input);
    }).pipe(
      Effect.orDie,
      Effect.map((response) => {
        if (options.imageVolume === undefined || !/^\/containers\/[^/?]+\/json$/u.test(input.path))
          return response;
        const body = JSON.parse(response.body);
        return response.status === 200
          ? json(200, {
              ...body,
              Mounts: [{ Type: options.imageVolumeType ?? "volume", Destination: options.imageVolume }],
            })
          : response;
      }),
    );
  };
  const resolved: string[] = [];
  const resolveSecretFiles: ApplyOptions["resolveSecretFiles"] =
    options.resolve ??
    ((target) =>
      Effect.sync(() => {
        resolved.push(target.name);
        return (target.secretFiles ?? []).map(({ source: _source, name: _name, ...file }) => ({
          ...file,
          content: Redacted.make(new TextEncoder().encode(canary)),
        }));
      }));
  const stream: NonNullable<EngineHttpApi["stream"]> = (input) =>
    Stream.suspend(() => {
      const url = new URL(input.path, "http://engine");
      const container = engine.containers.get(url.pathname.split("/")[2] ?? "");
      const held = [...(container?.archives.values() ?? [])]
        .flatMap(tarFiles)
        .findLast(({ path }) => path === url.searchParams.get("path"));
      return held === undefined || options.opens === false
        ? Stream.fail(
            new ProviderUnavailableError({
              providerId: provider,
              operation: "archive",
              message: "No such file.",
              remediation: "Retry.",
              details: { status: 404 },
            }),
          )
        : Stream.make(held.archive);
    });
  const apply = (hook: Pick<ApplyOptions, "resolveSecretFiles"> = { resolveSecretFiles }) =>
    bringUp(plan, {
      api: { request, stream },
      ctx,
      ...hook,
      ...(options.dialect === undefined ? {} : { dialect: options.dialect }),
      ...(options.reconcile === undefined ? {} : { reconcile: options.reconcile }),
      platform: "linux",
      probeBind: () => Effect.succeed({ kind: "success" }),
    });
  const secretUploads = () =>
    engine.httpRequests.filter(({ method, path }) => method === "PUT" && path.includes("path=%2F&"));
  const createBody = () =>
    engine.httpRequests.find(({ path }) => path.startsWith("/containers/create?"))?.body as
      | {
          readonly Env?: unknown;
          readonly Labels: Record<string, string>;
          readonly HostConfig: Record<string, unknown>;
        }
      | undefined;
  return {
    engine,
    plan,
    request,
    stream,
    seedAs,
    apply,
    starts,
    resolved,
    secretUploads,
    createBody,
    resolveSecretFiles,
  };
};

/** One written file, as the engine keeps it. */
const tarOf = (path: string, content: string): Uint8Array => {
  const bytes = new TextEncoder().encode(content);
  return Buffer.concat([
    encodeUstarHeader({ name: path.slice(1), typeflag: "0", size: bytes.byteLength, mode: 0o444 }),
    bytes,
    new Uint8Array(padToBlock(bytes.byteLength)),
    endOfArchive(),
  ]);
};

const deliveredAt = (start: ReturnType<typeof tarFiles> | undefined, path: string) =>
  start?.find((file) => file.path === path);

describe("delivering secret files", () => {
  test("a new container holds every file, as planned, before it first starts", async () => {
    const long = `/srv/${"nested/".repeat(18)}deep.key`;
    const f = fixture({
      secretFiles: [TOKEN, secretFile(long, { name: "deep", uid: 33, gid: 34, mode: 0o400 })],
    });

    await Effect.runPromise(f.apply());

    expect(f.starts).toHaveLength(1);
    expect(deliveredAt(f.starts[0], "/run/secrets/token")).toMatchObject({
      text: canary,
      mode: 0o444,
      uid: 0,
      gid: 0,
    });
    expect(deliveredAt(f.starts[0], long)).toMatchObject({ text: canary, mode: 0o400, uid: 33, gid: 34 });
    expect(f.secretUploads().map(({ path }) => path)).toEqual([
      "/containers/fake-container-1/archive?path=%2F&noOverwriteDirNonDir=true",
    ]);
    expect(JSON.stringify(f.createBody())).not.toContain(canary);
  });

  test.each([
    ["created but never started", { seeded: "created" }],
    ["adopted after a create conflict", { seeded: "created", createConflict: true }],
    ["parked", { service: { parked: true } }],
    ["read-only", { service: { extensions: { compose: { read_only: true } } } }],
  ] satisfies ReadonlyArray<readonly [string, FixtureOptions]>)(
    "a container that is %s gets the current value before it starts",
    async (_label, options) => {
      const f = fixture(options);

      await Effect.runPromise(f.apply());

      expect(f.starts.map((start) => deliveredAt(start, TOKEN.target)?.text)).toEqual([canary]);
    },
  );

  test("a stopped container that holds the current value starts as it is", async () => {
    const f = fixture({ seeded: "exited", held: canary });

    const result = await Effect.runPromise(f.apply());

    expect(f.starts).toHaveLength(1);
    expect(f.secretUploads()).toEqual([]);
    expect(f.createBody()).toBeUndefined();
    expect(result.services).toEqual({ web: { action: "started" } });
    expect(f.resolved).toEqual(["web"]);
  });

  test.each([
    ["another value", "an earlier value"],
    ["a longer file", `${canary}!`],
    ["no such file", undefined],
  ])("a stopped container that holds %s is replaced, and never written to", async (_label, held) => {
    const f = fixture({ seeded: "exited", ...(held === undefined ? {} : { held }) });

    const result = await Effect.runPromise(f.apply());

    expect(result.services).toEqual({ web: { action: "replaced", reason: "secret-file" } });
    expect(f.starts.map((start) => start.filter(({ path }) => path === TOKEN.target))).toMatchObject([
      [{ text: canary }],
    ]);
    expect(f.secretUploads().map(({ path }) => path.split("/")[2])).toEqual(["fake-container-2"]);
    const created = JSON.stringify(f.createBody());
    expect(created).not.toContain(canary);
    expect(created).not.toContain(new Bun.CryptoHasher("sha256").update(canary).digest("hex"));
  });

  test("a stopped container the engine can't open is kept, and the start says what to do", async () => {
    const f = fixture({ seeded: "exited", held: canary, opens: false });

    const error = await Effect.runPromise(Effect.flip(f.apply()));

    expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "readContainerSecrets" });
    expect(error.remediation).toContain(`lando rebuild --service ${name}`);
    expect(error.remediation).not.toContain("lando start");
    expect(f.engine.containers.get(containerName)?.status).toBe("exited");
    expect(f.starts).toEqual([]);
  });

  test("a container that appears during the create and ran with another value never starts", async () => {
    const f = fixture({ seeded: "exited", held: "another value", createConflict: true });

    const error = await Effect.runPromise(Effect.flip(f.apply()));

    expect(error).toMatchObject({ _tag: "ServiceStartError", operation: "bringUp.secretFiles" });
    expect(f.secretUploads()).toEqual([]);
    expect(f.starts).toEqual([]);
  });

  test("a missing source leaves a container under an earlier name running", async () => {
    const missing = new SecretNotFoundError({
      secret: "token",
      message: "TOKEN is not set.",
      remediation: "Set TOKEN.",
    });
    const f = fixture({ resolve: () => Effect.fail(missing) });
    f.seedAs("earlier-name");

    expect(await Effect.runPromise(Effect.flip(f.apply()))).toBe(missing);
    expect(f.engine.requests.filter(({ method }) => method !== "GET")).toEqual([]);
    expect(f.engine.containers.get("earlier-name")?.status).toBe("running");
  });

  test("a container under an earlier name goes before its service gets a new one", async () => {
    const f = fixture();
    f.seedAs("earlier-name");

    await Effect.runPromise(f.apply());

    expect(f.engine.containers.get("earlier-name")).toBeUndefined();
    expect(f.starts.map((start) => deliveredAt(start, TOKEN.target)?.text)).toEqual([canary]);
  });

  test("a running container is left alone and no source is read", async () => {
    const f = fixture({ seeded: "running", held: "an earlier value" });

    await Effect.runPromise(f.apply());

    expect(f.resolved).toEqual([]);
    expect(f.secretUploads()).toEqual([]);
    expect(f.starts).toEqual([]);
  });

  test("both containers of a failed host-port bind get the files", async () => {
    const f = fixture({
      service: {
        endpoints: [
          { kind: "published", protocol: "tcp", port: 80, publication: { bindAddress: "127.0.0.1" } },
        ],
      },
    });
    f.engine.fail("container.start", json(500, { message: "bind: address already in use" }));

    await Effect.runPromise(f.apply());

    expect(f.starts.map((start) => deliveredAt(start, TOKEN.target)?.text)).toEqual([canary, canary]);
    expect(f.resolved).toEqual(["web"]);
  });

  test.each([
    ["a new", {}],
    ["a stopped", { seeded: "exited" }],
    ["a running, replaced", { seeded: "running", reconcile: true }],
  ] satisfies ReadonlyArray<readonly [string, FixtureOptions]>)(
    "a missing source stops %s container's start before anything changes",
    async (_label, options) => {
      const missing = new SecretNotFoundError({
        secret: "token",
        message: "TOKEN is not set.",
        remediation: "Set TOKEN.",
      });
      const f = fixture({ ...options, resolve: () => Effect.fail(missing) });

      const error = await Effect.runPromise(Effect.flip(f.apply()));

      expect(error).toBe(missing);
      expect(f.engine.requests.filter(({ method }) => method !== "GET")).toEqual([]);
    },
  );

  test("an apply without a resolver refuses to start the service", async () => {
    const f = fixture();

    const error = await Effect.runPromise(Effect.flip(f.apply({})));

    expect(error._tag).toBe("EnvironmentValueResolutionError");
    expect(f.engine.requests.filter(({ method }) => method !== "GET")).toEqual([]);
  });

  test("a container the engine did not identify never starts", async () => {
    const f = fixture({ createResponse: { status: 201, body: "{}" } });

    const error = await Effect.runPromise(Effect.flip(f.apply()));

    expect(error).toMatchObject({ _tag: "ServiceStartError", operation: "bringUp.secretFiles" });
    expect(f.starts).toEqual([]);
  });

  test.each([
    ["/run", "above"],
    ["/run/secrets/token/data", "beneath"],
    ["/var/run/secrets", "above by its other name"],
    ["/var/run/secrets/token", "at by its other name"],
  ])("an image volume at %s, %s the file, is refused by name", async (imageVolume) => {
    const f = fixture({ imageVolume });

    const error = await Effect.runPromise(Effect.flip(f.apply()));

    expect(error.message).toContain(imageVolume);
    expect(error.message).toContain(TOKEN.target);
    expect(f.secretUploads()).toEqual([]);
    expect(f.starts).toEqual([]);
  });

  test("an image volume covers a file whose target is spelled beneath /var/run", async () => {
    const f = fixture({
      imageVolume: "/run/secrets",
      secretFiles: [secretFile("/var/run/secrets/token")],
    });

    const error = await Effect.runPromise(Effect.flip(f.apply()));

    expect(error.message).toContain("/var/run/secrets/token");
    expect(f.starts).toEqual([]);
  });

  test("the tmpfs an engine puts at /run/secrets keeps no secret and is accepted", async () => {
    const f = fixture({ imageVolume: "/run/secrets", imageVolumeType: "tmpfs" });

    await Effect.runPromise(f.apply());

    expect(f.starts).toHaveLength(1);
  });

  test("an owner the engine does not map is named with a fix", async () => {
    const f = fixture({
      seeded: "created",
      secretFiles: [secretFile(TOKEN.target, { uid: 1_126_400_123 })],
    });
    // The answer of Podman 6.0.1; Docker 29 says "lchownat run/secrets/token: invalid argument".
    const answer = `copier: put: error setting ownership of "${TOKEN.target}": lchown ${TOKEN.target}: invalid argument ${canary}`;
    f.engine.fail("archive.put", json(500, { message: answer }));

    const error = await Effect.runPromise(Effect.flip(f.apply()));

    expect(error.message).toContain("1126400123");
    expect(error).toMatchObject({ remediation: expect.stringContaining("65535") });
    expect(JSON.stringify(error)).not.toContain(canary);
  });

  test.each([400, 403, 500])(
    "an upload answered with HTTP %d fails the start and keeps the answer out of the error",
    async (status) => {
      const f = fixture({ seeded: "created" });
      f.engine.fail("archive.put", json(status, { message: canary }));

      const cause = await Effect.runPromise(f.apply().pipe(Effect.sandbox, Effect.flip));

      expect(Cause.pretty(cause)).toContain(String(status));
      expect(`${Cause.pretty(cause)}${JSON.stringify(cause)}`).not.toContain(canary);
      expect(f.starts).toEqual([]);
    },
  );

  test("a transport failure keeps its cause out of the error", async () => {
    const f = fixture({ seeded: "created" });
    f.engine.fail(
      "archive.put",
      new ProviderUnavailableError({
        providerId: "podman",
        operation: "request",
        message: canary,
        remediation: "Retry.",
      }),
    );
    const request: NonNullable<EngineHttpApi["request"]> = (input) =>
      input.method === "PUT" ? (f.engine.request(input) as ReturnType<typeof f.request>) : f.request(input);

    const error = await Effect.runPromise(
      Effect.flip(
        bringUp(f.plan, {
          api: { request },
          ctx,
          resolveSecretFiles: f.resolveSecretFiles,
          platform: "linux",
        }),
      ),
    );

    expect(error).toMatchObject({ operation: "bringUp.secretFiles" });
    expect(JSON.stringify(error)).not.toContain(canary);
    expect(f.starts).toEqual([]);
  });
});

describe("the create request", () => {
  test.each([
    ["libpod", libpodLifecycleDialect, "/run/secrets/token", { "/run/secrets": "mode=755" }],
    [
      "libpod through /var/run",
      libpodLifecycleDialect,
      "/var/run/secrets/token",
      { "/run/secrets": "mode=755" },
    ],
    ["libpod with a file elsewhere", libpodLifecycleDialect, "/etc/app/token", undefined],
    ["docker, which would hide the file", dockerLifecycleDialect, "/run/secrets/token", undefined],
  ] as const)("covers /run/secrets for %s only when needed", async (_label, dialect, target, tmpfs) => {
    const f = fixture({ dialect, secretFiles: [secretFile(target)] });

    await Effect.runPromise(f.apply());

    expect(f.createBody()?.HostConfig.Tmpfs).toEqual(tmpfs);
  });

  test("keeps a planned tmpfs at /run/secrets as authored", async () => {
    const f = fixture({
      service: {
        mounts: [
          { type: "tmpfs", target: decodeTarget("/run/secrets"), readOnly: false, options: "size=1m" },
        ],
      },
    });

    await Effect.runPromise(f.apply());

    expect(f.createBody()?.HostConfig.Tmpfs).toEqual({ "/run/secrets": "size=1m" });
  });

  test("labels the written paths, and an author cannot", async () => {
    const written = fixture({ secretFiles: [secretFile("/run/secrets/b"), secretFile("/run/secrets/a")] });
    await Effect.runPromise(written.apply());
    expect(written.createBody()?.Labels["dev.lando.secret-files"]).toBe(
      '["/run/secrets/a","/run/secrets/b"]',
    );

    const authored = fixture({
      secretFiles: [],
      service: { extensions: { compose: { labels: { "dev.lando.secret-files": '["/etc/passwd"]' } } } },
    });
    await Effect.runPromise(authored.apply());
    expect(authored.createBody()?.Labels).not.toHaveProperty("dev.lando.secret-files");
  });

  test("replaces the container when a descriptor changes", () => {
    const fingerprint = (file: SecretFilePlan) => {
      const { plan } = fixture({ secretFiles: [file] });
      const service = plan.services[name];
      if (service === undefined) throw new TypeError("Missing service");
      return commonContainerLabels(plan, service)["dev.lando.create-config"];
    };
    const original = fingerprint(TOKEN);
    expect(fingerprint({ ...TOKEN })).toBe(original);
    expect(fingerprint({ ...TOKEN, mode: 0o400 })).not.toBe(original);
    expect(fingerprint({ ...TOKEN, source: { kind: "environment", variable: "OTHER" } })).not.toBe(original);
  });

  test("an app without secret files makes the requests it always made", async () => {
    const f = fixture({ secretFiles: [] });

    await Effect.runPromise(f.apply());

    expect(f.engine.requests.map(({ method, path }) => `${method} ${path.split("?")[0]}`)).toEqual([
      "GET /containers/json",
      "GET /containers/lando-secret-files--web/json",
      "GET /containers/lando-secret-files--web/json",
      "POST /containers/create",
      "GET /containers/fake-container-1/json",
      "PUT /containers/fake-container-1/archive",
      "POST /containers/lando-secret-files--web/start",
      "GET /containers/lando-secret-files--web/json",
    ]);
    expect(f.secretUploads()).toEqual([]);
    expect(f.createBody()?.HostConfig.Tmpfs).toBeUndefined();
    expect(f.createBody()?.Labels).not.toHaveProperty("dev.lando.secret-files");
    expect(f.resolved).toEqual([]);
  });
});

describe("a one-off run of the service", () => {
  const run = (f: ReturnType<typeof fixture>) => {
    const api = { request: f.request, stream: f.engine.stream } as EngineHttpApi;
    const dataPlane = makeProviderDataPlane({
      providerId: provider,
      api,
      capabilities: { volumeSnapshot: "none", volumeArchive: false },
      redactor: redactorFor(ctx),
    });
    return Effect.gen(function* () {
      const { spec, create } = yield* prepareEphemeralServiceRun(
        f.plan,
        { service: name },
        { command: ["cat", TOKEN.target] },
        { ...fixtureHelperOptions, api, ctx, resolveSecretFiles: f.resolveSecretFiles },
      );
      yield* Stream.runDrain(dataPlane.runServiceStream(spec, create));
    }).pipe(Effect.scoped);
  };
  /** The one-off has a generated name, so read its files from the container history. */
  const watchStarts = (f: ReturnType<typeof fixture>) => {
    const held: string[] = [];
    f.engine.observers.set("container.start", () => {
      const files = [...(f.engine.containers.history.at(-1)?.archives.values() ?? [])].flatMap(tarFiles);
      held.push(deliveredAt(files, TOKEN.target)?.text ?? "nothing");
    });
    return held;
  };

  test("gets the files between create and start", async () => {
    const f = fixture();
    const held = watchStarts(f);

    await Effect.runPromise(run(f));

    expect(held).toEqual([canary]);
    // Another command's output can print them while this container exists.
    expect(f.engine.containers.history.at(-1)?.config.Labels?.["dev.lando.secret-files"]).toBe(
      JSON.stringify([TOKEN.target]),
    );
  });

  test("never starts, and is removed, when they cannot be written", async () => {
    const f = fixture();
    const held = watchStarts(f);
    f.engine.fail("archive.put", json(500, { message: canary }));

    const error = await Effect.runPromise(Effect.flip(run(f)));

    expect(JSON.stringify(error)).not.toContain(canary);
    expect(held).toEqual([]);
    expect(f.engine.containers.entries.size).toBe(0);
  });
});

describe("reading secret files back", () => {
  const labels = {
    "dev.lando.app": app,
    "dev.lando.service": name,
    "dev.lando.secret-files": JSON.stringify([TOKEN.target]),
  };
  const text = (content: Redacted.Redacted<Uint8Array>) => new TextDecoder().decode(Redacted.value(content));
  const engineHolding = (options: {
    readonly startedAt?: () => string;
    readonly file?: () => Stream.Stream<Uint8Array, ProviderError>;
    readonly written?: string;
    /** What the engine answers a request for the container's root directory. */
    readonly root?: number;
  }) => {
    const requests: string[] = [];
    const id = `held-${crypto.randomUUID()}`;
    const own = { ...labels, "dev.lando.secret-files": options.written ?? labels["dev.lando.secret-files"] };
    const api = {
      request: ({ method, path }) =>
        Effect.sync(() => {
          if (method === "HEAD") return json(options.root ?? 200, {});
          requests.push(path.split("?")[0] ?? "");
          return json(
            200,
            path.startsWith("/containers/json?")
              ? [{ Id: id, Labels: own }]
              : { Config: { Labels: own, Env: [] }, State: { StartedAt: options.startedAt?.() ?? "one" } },
          );
        }),
      stream: ({ path }) => {
        requests.push(path.replace(id, "id"));
        return (options.file?.() ?? Stream.empty) as Stream.Stream<Uint8Array, never>;
      },
    } satisfies EngineHttpApi;
    const contents = (request: ContainerSecretsRequest) =>
      readContainerSecrets({ app }, request, { api, ctx }).pipe(
        Effect.map((held) =>
          held.flatMap(({ service, files }) =>
            files.map(({ target, content }) => ({ service, target, content: text(content) })),
          ),
        ),
      );
    const read = () => contents({ services: [name] });
    const readById = () => contents({ services: [], containerIds: [id] });
    return { api, requests, read, readById };
  };
  const archived = (text: string) => {
    const f = fixture({
      resolve: () => Effect.succeed([{ ...TOKEN, content: Redacted.make(new TextEncoder().encode(text)) }]),
    });
    return Effect.runPromise(f.apply()).then(() => {
      const file = deliveredAt(f.starts[0], TOKEN.target);
      if (file === undefined) throw new TypeError("Missing file");
      return file.archive;
    });
  };

  test("returns what the container holds, once per start", async () => {
    let started = "one";
    let archive = await archived("first");
    const { requests, read } = engineHolding({
      startedAt: () => started,
      file: () => Stream.make(archive),
    });

    const first = { service: name, target: TOKEN.target, content: "first" };
    expect(await Effect.runPromise(read())).toEqual([first]);
    archive = await archived("second");
    expect(await Effect.runPromise(read())).toEqual([first]);
    expect(requests.filter((path) => path.includes("/archive"))).toHaveLength(1);

    started = "two";
    expect(await Effect.runPromise(read())).toEqual([{ ...first, content: "second" }]);
  });

  test("one container read by id gives up what its label names", async () => {
    let started = "one";
    let archive = await archived("first");
    const { requests, readById } = engineHolding({
      startedAt: () => started,
      file: () => Stream.make(archive),
    });
    const first = { service: name, target: TOKEN.target, content: "first" };

    expect(await Effect.runPromise(readById())).toEqual([first]);
    expect(await Effect.runPromise(readById())).toEqual([first]);
    expect(requests.filter((path) => path.includes("/archive"))).toHaveLength(1);

    started = "two";
    archive = await archived("second");
    expect(await Effect.runPromise(readById())).toEqual([{ ...first, content: "second" }]);
  });

  test("reads no file its label does not name", async () => {
    const { requests, read } = engineHolding({ written: "[]" });

    expect(await Effect.runPromise(read())).toEqual([]);
    expect(requests.filter((path) => path.includes("/archive"))).toEqual([]);
  });

  const unavailable = (status: number) =>
    new ProviderUnavailableError({
      providerId: "podman",
      operation: "stream",
      message: canary,
      details: { status, body: canary },
      remediation: "Retry.",
    });

  test("a file the app removed contributes nothing", async () => {
    const { read } = engineHolding({ file: () => Stream.fail(unavailable(404)) });
    expect(await Effect.runPromise(read())).toEqual([]);
  });

  /** The archive of a directory the app put at the file's path. */
  const directoryArchive = Buffer.concat([
    encodeUstarHeader({ name: "token/", typeflag: "5", size: 0, mode: 0o755 }),
    tarOf("/token/inner", "nested"),
  ]);
  const linkArchive = Buffer.concat([
    encodeUstarHeader({ name: "token", typeflag: "2", size: 0, mode: 0o777 }),
    endOfArchive(),
  ]);

  test.each([
    ["a directory", directoryArchive],
    ["a link", linkArchive],
    ["nothing", endOfArchive()],
  ])("%s at the file's path contributes nothing", async (_label, archive) => {
    const { read } = engineHolding({ file: () => Stream.make(archive) });
    expect(await Effect.runPromise(read())).toEqual([]);
  });

  const whole = tarOf(TOKEN.target, "current");
  const damaged = [
    ["cut inside the header", whole.subarray(0, 100)],
    ["cut inside the file", whole.subarray(0, 515)],
    ["cut before its end", whole.subarray(0, 1024)],
    ["that is empty", new Uint8Array()],
    ["with a bad checksum", Buffer.concat([Buffer.from("x"), whole.subarray(1)])],
    ["with data after its end", Buffer.concat([whole, Buffer.from("x")])],
  ] as const;

  test.each(damaged)("an archive %s fails the read, and the next read asks again", async (_label, bytes) => {
    let archive: Uint8Array = bytes;
    const { read } = engineHolding({ file: () => Stream.make(archive) });

    const error = await Effect.runPromise(Effect.flip(read()));
    expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "readContainerSecrets" });

    archive = whole;
    expect(await Effect.runPromise(read())).toMatchObject([{ content: "current" }]);
  });

  test.each(damaged)("an archive %s is not a changed file", async (_label, bytes) => {
    const { api } = engineHolding({ file: () => Stream.make(bytes) });
    const holder = { container: "held", service: name };
    const files = [{ ...TOKEN, content: Redacted.make(new TextEncoder().encode("current")) }];

    const error = await Effect.runPromise(Effect.flip(holdsSecretFiles(api, ctx, holder, files)));
    expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "readContainerSecrets" });
  });

  test("a directory at the file's path is a changed file", async () => {
    const { api } = engineHolding({ file: () => Stream.make(directoryArchive) });
    const holder = { container: "held", service: name };
    const files = [{ ...TOKEN, content: Redacted.make(new TextEncoder().encode("current")) }];

    expect(await Effect.runPromise(holdsSecretFiles(api, ctx, holder, files))).toBe(false);
  });

  // Docker answers 404 for every path of a stopped container whose mounted host file is gone.
  test.each([
    ["not found", 404],
    ["an error", 500],
  ])("a container the engine can't open fails the read when the engine answers %s", async (_, status) => {
    const { read, readById } = engineHolding({ root: status, file: () => Stream.fail(unavailable(status)) });

    for (const attempt of [read(), readById()]) {
      const error = await Effect.runPromise(Effect.flip(attempt));
      expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "readContainerSecrets" });
      expect(error.message).toContain(`can't open ${name}'s container`);
      expect(error.remediation).toContain("Run `lando start`.");
      expect(JSON.stringify(error)).not.toContain(canary);
    }
  });

  const inspectedOnce = (after: number) => {
    let inspected = false;
    const api: EngineHttpApi = {
      request: ({ method, path }) =>
        Effect.sync(() => {
          if (path.startsWith("/containers/json?")) return json(200, []);
          if (method === "HEAD") return json(404, {});
          if (inspected) return json(after, {});
          inspected = true;
          return json(200, { Config: { Labels: labels, Env: [] }, State: { StartedAt: "one" } });
        }),
      stream: () => Stream.fail(unavailable(404)) as Stream.Stream<never, never> as Stream.Stream<Uint8Array>,
    };
    return readContainerSecrets(
      { app },
      { services: [], containerIds: [`gone-${crypto.randomUUID()}`] },
      { api, ctx },
    );
  };

  test("a container removed during the read contributes nothing", async () => {
    expect((await Effect.runPromise(inspectedOnce(404))).flatMap(({ files }) => files)).toEqual([]);
  });

  test("an engine that fails during the read is not a container it can't open", async () => {
    const error = await Effect.runPromise(Effect.flip(inspectedOnce(500)));

    expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "readContainerSecrets" });
    expect(error.message).toContain("from the container engine");
    expect(error.remediation).toBe(ctx.remediation);
  });
});
