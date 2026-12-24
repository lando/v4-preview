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
import { Effect, Exit } from "effect";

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

// BuildKit `StatusResponse` protobuf: vertexes = 1 (digest 1, name 3, started 5, completed 6,
// error 7), logs = 3 (vertex 1, stream 3, msg 4).
const field = (number: number, value: string | Uint8Array): Uint8Array => {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const length = bytes.length < 128 ? [bytes.length] : [(bytes.length & 0x7f) | 0x80, bytes.length >> 7];
  return Uint8Array.from([(number << 3) | 2, ...length, ...bytes]);
};
const trace = (...messages: ReadonlyArray<Uint8Array>): string =>
  JSON.stringify({ id: "moby.buildkit.trace", aux: Buffer.concat(messages).toString("base64") });
const vertex = (
  digest: string,
  name: string,
  {
    started = true,
    completed = false,
    error,
  }: { readonly started?: boolean; readonly completed?: boolean; readonly error?: string } = {},
): Uint8Array =>
  field(
    1,
    Buffer.concat([
      field(1, digest),
      field(3, name),
      ...(started ? [field(5, "\u0008\u0001")] : []),
      ...(completed ? [field(6, "\u0008\u0001")] : []),
      ...(error === undefined ? [] : [field(7, error)]),
    ]),
  );
const log = (digest: string, stream: number, message: string | Uint8Array): Uint8Array =>
  field(3, Buffer.concat([field(1, digest), Uint8Array.of(3 << 3, stream), field(4, message)]));

const notDirectory = (path: string) => `mkdir ${path}: not a directory`;

type FakeOptions = {
  readonly volumes?: Readonly<Record<string, unknown>> | null;
  readonly architecture?: string;
  readonly variant?: string;
  /** Whether the referenced base is on the engine. */
  readonly pulled?: boolean;
  /** NDJSON lines a BuildKit build answers with before its image ID. */
  readonly progress?: ReadonlyArray<string>;
  readonly buildKitError?: string;
  /** Fails a build whose frontend is newer than the engine can hand a context to. */
  readonly singleContextRead?: boolean;
  /** Paths the base holds as files, mapped to the path BuildKit resolves and names when it refuses one. */
  readonly files?: Readonly<Record<string, string>>;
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
        // Buildah pulls a missing base; a build without steps is the base itself.
        images.add(baseId);
        if (from === baseName) names.set(baseName, baseId);
        const id = body.includes("RUN ") ? "sha256:derived-image" : baseId;
        images.add(id);
        if (tag !== null) names.set(tag, id);
        return { status: 200, body: `${JSON.stringify({ aux: { ID: id } })}\n` };
      }
      const platform = url.searchParams.get("platform") ?? "linux/amd64";
      const frontend = JSON.parse(url.searchParams.get("buildargs") ?? "{}").BUILDKIT_SYNTAX;
      const refused = Object.entries(fake.files ?? {}).find(([path]) => body.includes(`"${path}/"]`));
      const error =
        fake.singleContextRead === true && !/docker\/dockerfile:1\.10(?:-labs)?$/u.test(frontend ?? "")
          ? 'failed to load cache key: Get "http://build-context-abc123": context not found'
          : from === "scratch" || (names.has(from) && platform === imagePlatform)
            ? refused !== undefined
              ? notDirectory(refused[1])
              : body.includes("RUN ")
                ? fake.buildKitError
                : undefined
            : `${from}: pull access denied, repository does not exist`;
      const refusal =
        refused === undefined
          ? []
          : [
              trace(
                vertex("sha256:refused", `[2/4] COPY [.lando-volume/,${refused[0]}/]`, {
                  error: notDirectory(refused[1]),
                }),
              ),
            ];
      const progress = [...(fake.progress ?? []), ...refusal].map((line) => `${line}\n`).join("");
      if (error !== undefined) return { status: 200, body: `${progress}${JSON.stringify({ error })}\n` };
      const id = from === "scratch" ? "sha256:authored-image" : "sha256:derived-image";
      images.add(id);
      if (tag !== null) names.set(tag, id);
      const done = JSON.stringify({ id: "moby.image.id", aux: { ID: id } });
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
])("a Docker derived build keeps what a step writes under an inherited VOLUME: %s", async (_, command) => {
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

test.each([
  // Docker 26 and older name the path inside their own layer directory.
  ["a file", { "/run/app.sock": "/var/lib/docker/overlay2/abc/merged/run/app.sock" }, ["/data"]],
  ["two files", { "/data": "/data", "/run/app.sock": "/run/app.sock" }, []],
  ["a link to a file", { "/run/app.sock": "/srv/real.sock" }, ["/data"]],
])("a Docker derived build works when a VOLUME path is %s", async (_, files, created) => {
  const { build, builds, names } = run("docker", service(), {
    volumes: { "/data": {}, "/run/app.sock": {} },
    files,
  });

  expect(await Effect.runPromise(build)).toEqual({ providerId, ref: artifactName });

  const last = builds.at(-1)?.body ?? "";
  expect([...last.matchAll(/COPY \["\.lando-volume\/","(.+)\/"\]/gu)].map((match) => match[1])).toEqual(
    created,
  );
  expect(last).toContain("RUN mkdir -p /data/sub\n");
  expect([...names.keys()]).toEqual([baseName, artifactName]);
});

test("a step that copies onto a file fails without running the steps before it again", async () => {
  // The step's own COPY names the volume path, and its message has the same form.
  const { build, builds, outputs } = run("docker", service(), {
    progress: [
      trace(vertex("sha256:volume", "[2/4] COPY [.lando-volume/,/data/]", { completed: true })),
      trace(vertex("sha256:step", "[3/4] RUN mkdir -p /data/sub")),
      trace(vertex("sha256:tool", "[4/4] COPY [tool,/data/]", { error: notDirectory("/data") })),
    ],
    buildKitError: notDirectory("/data"),
  });

  const failure = await Effect.runPromise(Effect.flip(build));

  expect(failure.message).toContain(notDirectory("/data"));
  expect(builds).toHaveLength(1);
  expect(outputs).toHaveLength(1);
});

test("a libpod derived build over the same base sends no BuildKit fields", async () => {
  const { build, builds } = run("libpod", service());

  await Effect.runPromise(build);

  expect(builds.map(({ query }) => [...query.keys()])).toEqual([["t", "labels", "dockerfile", "forcerm"]]);
  expect(builds[0]?.body).toContain(`FROM ${baseName}\nRUN mkdir -p /data/sub\n`);
});

test("a Docker build whose base image is missing fails before it builds", async () => {
  const { build, builds } = run("docker", service(), { pulled: false });

  const failure = await Effect.runPromise(Effect.flip(build));

  expect(failure.remediation).toContain(baseName);
  expect(builds).toEqual([]);
});

test("a planned user keeps its USER instructions", async () => {
  const { build, builds } = run("docker", service({ user: "1000:1000" }));

  await Effect.runPromise(build);

  expect(builds).toHaveLength(1);
  expect(builds[0]?.body).toContain("USER 1000:1000\nRUN mkdir -p /data/sub\n");
});

const authoredBuild = async (
  dockerfile: string,
  fake: FakeOptions = {},
  overrides: Partial<ServicePlan> = {},
  args?: Readonly<Record<string, string>>,
) => {
  const context = await mkdtemp(join(tmpdir(), "lando-buildkit-context-"));
  await writeFile(join(context, "Dockerfile"), dockerfile);
  const artifact = {
    kind: "build" as const,
    context: AbsolutePath.make(context),
    spec: PortablePath.make("Dockerfile"),
    ...(args === undefined ? {} : { args }),
  };
  const result = run("docker", service({ artifact, ...overrides }), { pulled: false, ...fake });
  const exit = await Effect.runPromiseExit(result.build);
  await rm(context, { recursive: true, force: true });
  return { ...result, exit };
};

test("steps on an authored Dockerfile leave only the finished image", async () => {
  const { exit, builds, names, images } = await authoredBuild("FROM scratch\nVOLUME /data\n");

  expect(Exit.isSuccess(exit)).toBe(true);
  expect(builds.map(({ query }) => query.get("version"))).toEqual(["2", "2"]);
  expect([...names]).toEqual([[artifactName, "sha256:derived-image"]]);
  expect(images).toEqual(new Set(["sha256:derived-image"]));
});

test("a failed step on an authored Dockerfile leaves nothing", async () => {
  const { exit, builds, names, images } = await authoredBuild("FROM scratch\n", {
    buildKitError: "exit code: 7",
  });

  expect(Exit.isFailure(exit)).toBe(true);
  expect(builds).toHaveLength(2);
  expect([...names]).toEqual([]);
  expect(images).toEqual(new Set());
});

const plain = { extensions: {} };

test.each([
  ["# syntax=docker/dockerfile:1\nFROM scratch\n", "docker/dockerfile:1.10"],
  ["# syntax = docker.io/docker/dockerfile:1-labs\nFROM scratch\n", "docker.io/docker/dockerfile:1.10-labs"],
  [`# syntax=docker/dockerfile:labs@sha256:${"a".repeat(64)}\nFROM scratch\n`, "docker/dockerfile:1.10-labs"],
  [`# syntax=docker/dockerfile@sha256:${"a".repeat(64)}\nFROM scratch\n`, "docker/dockerfile:1.10"],
  [
    "# syntax=mirror.example:5000/hub/docker/dockerfile\nFROM scratch\n",
    "mirror.example:5000/hub/docker/dockerfile:1.10",
  ],
  ["#!/usr/bin/env lando\n// syntax=docker/dockerfile:1\nFROM scratch\n", "docker/dockerfile:1.10"],
])(
  "an engine that cannot serve the newest Docker frontend builds with an older one: %j",
  async (text, older) => {
    const { exit, builds } = await authoredBuild(text, { singleContextRead: true }, plain);

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(builds.map(({ query }) => query.get("buildargs"))).toEqual([
      null,
      JSON.stringify({ BUILDKIT_SYNTAX: older }),
    ]);
  },
);

test.each([
  "# syntax=example/frontend:1\nFROM scratch\n# docker/dockerfile\n",
  "FROM scratch\n# syntax=docker/dockerfile:1\n",
])("a Dockerfile that does not run Docker's frontend release is not tried again: %j", async (text) => {
  const { exit, builds } = await authoredBuild(text, { singleContextRead: true }, plain);

  expect(Exit.isFailure(exit)).toBe(true);
  expect(builds).toHaveLength(1);
});

test.each([
  ["FROM scratch\n", "docker/dockerfile:1", "docker/dockerfile:1.10"],
  [
    "# syntax=example/frontend:1\nFROM scratch\n",
    " docker/dockerfile:1-labs x=y ",
    "docker/dockerfile:1.10-labs",
  ],
  ["# syntax=docker/dockerfile:1\nFROM scratch\n", "example/frontend:1", undefined],
])(
  "the BUILDKIT_SYNTAX argument decides the frontend over the Dockerfile: %j with %j",
  async (text, chosen, older) => {
    const { exit, builds } = await authoredBuild(text, { singleContextRead: true }, plain, {
      BUILDKIT_SYNTAX: chosen,
      VERSION: "1",
    });

    expect(Exit.isSuccess(exit)).toBe(older !== undefined);
    expect(builds.map(({ query }) => JSON.parse(query.get("buildargs") ?? "{}"))).toEqual(
      [chosen, ...(older === undefined ? [] : [older])].map((frontend) => ({
        BUILDKIT_SYNTAX: frontend,
        VERSION: "1",
      })),
    );
  },
);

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

test("a step's instruction is reported once, unexpanded, and its lines arrive whole", async () => {
  const [head, tail] = [Uint8Array.of(0x68, 0xc3), Uint8Array.of(0xa9, 0x0a, 0x2e)];
  const { build, outputs } = run("docker", service({}, 'mkdir "$SECRET_DIR"'), {
    progress: [
      trace(vertex("sha256:context", "[internal] load remote build context")),
      trace(vertex("sha256:base", "[1/3] FROM docker.io/library/temporary:base-1")),
      trace(vertex("sha256:volume", "[2/3] COPY [.lando-volume/, /data/]")),
      trace(vertex("sha256:step", '[3/3] RUN mkdir "/from-env"', { started: false })),
      trace(vertex("sha256:step", '[3/3] RUN mkdir "/from-env"')),
      // "é" is cut in half, with the other stream's text in between.
      trace(log("sha256:step", 1, head)),
      trace(log("sha256:step", 2, "warn\n")),
      trace(log("sha256:step", 1, tail)),
      trace(vertex("sha256:step", '[3/3] RUN mkdir "/from-env"', { completed: true })),
    ],
  });

  await Effect.runPromise(build);

  expect(outputs).toEqual(['Step 3/3 : RUN mkdir "$SECRET_DIR"\n', "warn\n", "hé\n", ".\n"]);
});

test("an authored Dockerfile reports every stage's instructions without mixing their lines", async () => {
  const { outputs } = await authoredBuild(
    "FROM scratch\n",
    {
      progress: [
        trace(vertex("sha256:meta", "[internal] load metadata for docker.io/library/alpine:3.20")),
        trace(vertex("sha256:a", "[deps  1/12] RUN npm ci")),
        trace(vertex("sha256:b", "[stage-1 2/3] RUN make")),
        trace(log("sha256:a", 1, "token=hun")),
        trace(log("sha256:b", 1, "compiling\n")),
        trace(log("sha256:a", 1, "ter2")),
      ],
    },
    plain,
  );

  expect(outputs).toEqual([
    "Step deps 1/12 : RUN npm ci\n",
    "Step stage-1 2/3 : RUN make\n",
    "compiling\n",
    "token=hunter2\n",
  ]);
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
