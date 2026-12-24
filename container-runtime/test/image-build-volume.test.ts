import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContainerBuildHttpRequest, buildContainerArtifact } from "@lando/container-runtime/image-build";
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
import { Effect } from "effect";

const providerId = ProviderId.make("docker");
const appId = AppId.make("volume-build-app");
const serviceName = ServiceName.make("minio");
const artifactName = "lando-build-docker-minio-volume";
const baseName = "minio/minio:latest";
const baseId = "sha256:base-image";

const service = (overrides: Partial<ServicePlan> = {}, command = "mkdir -p /data/sub"): ServicePlan =>
  makeServicePlanFixture({
    name: serviceName,
    type: "minio",
    provider: providerId,
    artifact: { kind: "ref", ref: baseName },
    extensions: {
      "@lando/core/service-features": { buildSteps: [{ id: "prepare", phase: "build", command }] },
    },
    ...overrides,
  });

const plan = (servicePlan: ServicePlan): AppPlan =>
  makeAppPlanFixture({
    id: appId,
    name: "Volume Build App",
    slug: "volume-build-app",
    root: AbsolutePath.make("/tmp/volume-build-app"),
    provider: providerId,
    services: { [serviceName]: servicePlan },
  });

const collect = async (input: AsyncIterable<Uint8Array> | undefined): Promise<string> => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of input ?? []) chunks.push(chunk);
  return new TextDecoder().decode(Buffer.concat(chunks));
};

// BuildKit `StatusResponse` protobuf: vertexes = 1 (digest 1, name 3, started 5), logs = 3 (vertex 1,
// stream 3, msg 4).
const field = (number: number, value: string | Uint8Array): Uint8Array => {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const length = bytes.length < 128 ? [bytes.length] : [(bytes.length & 0x7f) | 0x80, bytes.length >> 7];
  return Uint8Array.from([(number << 3) | 2, ...length, ...bytes]);
};
const trace = (...messages: ReadonlyArray<Uint8Array>): string =>
  JSON.stringify({ id: "moby.buildkit.trace", aux: Buffer.concat(messages).toString("base64") });
const vertex = (digest: string, name: string, started = true): Uint8Array =>
  field(1, Buffer.concat([field(1, digest), field(3, name), ...(started ? [field(5, "\u0008\u0001")] : [])]));
const log = (digest: string, stream: number, message: string | Uint8Array): Uint8Array =>
  field(3, Buffer.concat([field(1, digest), Uint8Array.of(3 << 3, stream), field(4, message)]));

type FakeOptions = {
  readonly volumes?: Readonly<Record<string, unknown>> | null;
  readonly architecture?: string;
  readonly variant?: string;
  /** The referenced base is not on the engine until a classic build pulls it. */
  readonly pulled?: boolean;
  /** NDJSON lines a BuildKit build answers with before its image ID. */
  readonly progress?: ReadonlyArray<string>;
  readonly buildKitError?: string;
};

/**
 * An amd64 Docker engine as far as this code can tell: names point at images, an image dies with its
 * last name, and BuildKit resolves a base only by a local name of the requested platform.
 */
const fakeEngine = (fake: FakeOptions = {}) => {
  const architecture = fake.architecture ?? "amd64";
  const imagePlatform = ["linux", architecture, ...(fake.variant === undefined ? [] : [fake.variant])].join(
    "/",
  );
  const names = new Map<string, string>(fake.pulled === false ? [] : [[baseName, baseId]]);
  const images = new Set<string>(names.values());
  const builds: Array<{ readonly path: string; readonly query: URLSearchParams; readonly body: string }> = [];
  const resolve = (reference: string) => {
    const id = names.get(reference) ?? `sha256:${reference.replace(/^sha256:/u, "")}`;
    return images.has(id) ? id : undefined;
  };
  const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
  const answer = (request: ContainerBuildHttpRequest, body: string) => {
    const url = new URL(request.path, "http://engine");
    const image = /^\/images\/([^/]+)(\/json|\/tag)?$/u.exec(url.pathname);
    const reference = decodeURIComponent(image?.[1] ?? "");
    const target = `${url.searchParams.get("repo")}:${url.searchParams.get("tag")}`;
    if (url.pathname === "/build") {
      const from = /FROM (\S+)/u.exec(body)?.[1] ?? "";
      const tag = url.searchParams.get("t");
      builds.push({ path: request.path, query: url.searchParams, body });
      if (url.searchParams.get("version") !== "2") {
        // The classic builder pulls a missing base; a build without steps is the base itself.
        images.add(baseId);
        if (from === baseName) names.set(baseName, baseId);
        const id = body.includes("RUN ") ? "sha256:derived-image" : baseId;
        images.add(id);
        if (tag !== null) names.set(tag, id);
        return { status: 200, body: `${JSON.stringify({ aux: { ID: id } })}\n` };
      }
      const platform = url.searchParams.get("platform") ?? "linux/amd64";
      const error =
        names.has(from) && platform === imagePlatform
          ? fake.buildKitError
          : `${from}: pull access denied, repository does not exist`;
      const progress = (fake.progress ?? []).map((line) => `${line}\n`).join("");
      if (error !== undefined) return { status: 200, body: `${progress}${JSON.stringify({ error })}\n` };
      images.add("sha256:derived-image");
      if (tag !== null) names.set(tag, "sha256:derived-image");
      const done = JSON.stringify({ id: "moby.image.id", aux: { ID: "sha256:derived-image" } });
      return { status: 200, body: `${progress}${done}\n` };
    }
    if (url.pathname === "/images/create") {
      images.add("sha256:empty-image");
      names.set(target, "sha256:empty-image");
      return json(200, { status: "sha256:empty-image" });
    }
    const id = resolve(reference);
    if (id === undefined) return json(404, { message: `No such image: ${reference}` });
    if (image?.[2] === "/tag") {
      names.set(target, id);
      return { status: 201, body: "" };
    }
    if (request.method === "DELETE") {
      names.delete(reference);
      if (![...names.values()].includes(id)) images.delete(id);
      return json(200, []);
    }
    return json(200, {
      Id: id,
      Os: "linux",
      Architecture: architecture,
      ...(fake.variant === undefined ? {} : { Variant: fake.variant }),
      Config: { User: "minio", Volumes: fake.volumes === undefined ? { "/data": {} } : fake.volumes },
    });
  };
  return {
    api: {
      request: (request: ContainerBuildHttpRequest) =>
        Effect.promise(async () => answer(request, await collect(request.stdin))),
    },
    names,
    images,
    builds,
  };
};

const run = (engine: "docker" | "libpod", servicePlan: ServicePlan, fake: FakeOptions = {}) => {
  const { api, ...state } = fakeEngine(fake);
  const outputs: string[] = [];
  const build = buildContainerArtifact(
    {
      labels: { "dev.lando.test": "build" },
      app: appId,
      service: serviceName,
      plan: plan(servicePlan),
      buildKey: "volume",
      ref: artifactName,
      onOutput: (text) => Effect.sync(() => void outputs.push(text)),
    },
    { providerId, engine, api, sourceEnv: {} },
  );
  return { build, outputs, ...state };
};

test.each([
  ["an absolute path", "mkdir -p /data/sub"],
  ["a path only the shell can resolve", 'cd "$MINIO_HOME" && mkdir -p sub'],
])("a Docker derived build over a VOLUME base uses BuildKit when a step writes %s", async (_, command) => {
  const { build, builds, names, images } = run("docker", service({}, command));

  expect(await Effect.runPromise(build)).toEqual({ providerId, ref: artifactName });

  expect(builds.map(({ query }) => query.get("version"))).toEqual(["2"]);
  // BuildKit has no directory for a VOLUME path the image lacks, so the build creates it first.
  expect(builds[0]?.body).toContain(`COPY [".lando-volume/","/data/"]\nRUN ${command}\n`);
  // The base keeps its own name and nothing else is left behind.
  expect([...names]).toEqual([
    [baseName, baseId],
    [artifactName, "sha256:derived-image"],
  ]);
  expect(images).toEqual(new Set([baseId, "sha256:derived-image"]));
});

test.each([null, {}])(
  "a Docker derived build over a base with Volumes=%p matches libpod's",
  async (volumes) => {
    const docker = run("docker", service(), { volumes });
    const libpod = run("libpod", service());

    await Effect.runPromise(docker.build);
    await Effect.runPromise(libpod.build);

    expect(docker.builds.map(({ path }) => path)).toEqual(libpod.builds.map(({ path }) => path));
    expect(docker.builds.map(({ body }) => body)).toEqual(libpod.builds.map(({ body }) => body));
    expect(docker.builds[0]?.query.has("version")).toBe(false);
  },
);

test("a base that is not pulled yet is acquired before its VOLUME is read", async () => {
  const { build, builds } = run("docker", service(), { pulled: false });

  await Effect.runPromise(build);

  expect(builds.map(({ query }) => query.get("version"))).toEqual([null, "2"]);
});

test("a planned user keeps its USER instructions under BuildKit", async () => {
  const { build, builds } = run("docker", service({ user: "1000:1000" }));

  await Effect.runPromise(build);

  expect(builds.map(({ query }) => query.get("version"))).toEqual([null, "2"]);
  expect(builds[1]?.body).toContain("USER 1000:1000\nRUN mkdir -p /data/sub\n");
});

test("an authored Dockerfile build stays classic and its unnamed image survives the derived build", async () => {
  const context = await mkdtemp(join(tmpdir(), "lando-volume-context-"));
  try {
    await writeFile(join(context, "Dockerfile"), "FROM scratch\nVOLUME /data\n");
    const { build, builds, names, images } = run(
      "docker",
      service({
        artifact: {
          kind: "build",
          context: AbsolutePath.make(context),
          spec: PortablePath.make("Dockerfile"),
        },
      }),
      { pulled: false },
    );

    await Effect.runPromise(build);

    expect(builds.map(({ query }) => query.get("version"))).toEqual([null, "2"]);
    expect([...names.keys()]).toEqual([artifactName]);
    expect(images.has(baseId)).toBe(true);
  } finally {
    await rm(context, { recursive: true, force: true });
  }
});

test.each([{ architecture: "arm64" }, { architecture: "arm", variant: "v6" }])(
  "a base of another platform builds from the local image: %o",
  async (platform) => {
    const { build } = run("docker", service(), platform);

    expect(await Effect.runPromise(build)).toEqual({ providerId, ref: artifactName });
  },
);

test("a failing BuildKit step delivers its output, fails the build, and leaves only the base", async () => {
  const { build, names, images, outputs } = run("docker", service(), {
    progress: [trace(log("sha256:step", 2, "chown: unknown user\n"))],
    buildKitError: 'process "/bin/sh -c false" did not complete successfully: exit code: 7',
  });

  const failure = await Effect.runPromise(Effect.flip(build));

  expect(failure._tag).toBe("ArtifactBuildError");
  expect(failure.message).toContain("exit code: 7");
  expect(outputs).toEqual(["chown: unknown user\n"]);
  expect([...names]).toEqual([[baseName, baseId]]);
  expect(images).toEqual(new Set([baseId]));
});

test("BuildKit progress reports each instruction once, unexpanded, and passes its log through", async () => {
  const [head, tail] = [Uint8Array.of(0x68, 0xc3), Uint8Array.of(0xa9, 0x0a)];
  const { build, outputs } = run("docker", service({}, 'mkdir "$SECRET_DIR"'), {
    progress: [
      trace(vertex("sha256:context", "[internal] load remote build context")),
      trace(vertex("sha256:base", "[1/3] FROM docker.io/library/temporary:base-1")),
      trace(vertex("sha256:volume", "[2/3] COPY [.lando-volume/, /data/]")),
      trace(vertex("sha256:step", '[3/3] RUN mkdir "/from-env"', false)),
      trace(vertex("sha256:step", '[3/3] RUN mkdir "/from-env"')),
      // "é" is cut in half, with the other stream's text in between.
      trace(log("sha256:step", 1, head)),
      trace(log("sha256:step", 2, "warn\n")),
      trace(vertex("sha256:step", '[3/3] RUN mkdir "/from-env"'), log("sha256:step", 1, tail)),
    ],
  });

  await Effect.runPromise(build);

  expect(outputs).toEqual(['Step 3/3 : RUN mkdir "$SECRET_DIR"\n', "h", "warn\n", "é\n"]);
});

test("a trace frame that does not decode is dropped without failing the build", async () => {
  const valid = Buffer.from(JSON.parse(trace(log("sha256:step", 1, "lost\n"))).aux, "base64");
  const frame = (bytes: Uint8Array) =>
    JSON.stringify({ id: "moby.buildkit.trace", aux: Buffer.from(bytes).toString("base64") });
  const { build, outputs } = run("docker", service(), {
    progress: [
      frame(valid.subarray(0, valid.length - 2)),
      frame(new Uint8Array(12).fill(0xff)),
      JSON.stringify({ id: "moby.buildkit.trace", aux: "not base64 !!" }),
      trace(log("sha256:step", 1, "kept\n")),
    ],
  });

  expect(await Effect.runPromise(build)).toEqual({ providerId, ref: artifactName });
  expect(outputs).toEqual(["kept\n"]);
});
