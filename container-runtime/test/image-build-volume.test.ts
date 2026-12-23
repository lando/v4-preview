import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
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
import type { PreparedBuildStep } from "../src/image-build-ca.ts";
import { derivedStepsTouchVolumes } from "../src/image-build-volume.ts";

const providerId = ProviderId.make("docker");
const appId = AppId.make("volume-build-app");
const serviceName = ServiceName.make("minio");
const tag = "lando-build-docker-minio-volume";

const service = (
  command: string | ReadonlyArray<string>,
  artifact?: ServicePlan["artifact"],
  user?: string,
): ServicePlan =>
  makeServicePlanFixture({
    name: serviceName,
    type: "minio",
    provider: providerId,
    ...(user === undefined ? {} : { user }),
    artifact: artifact ?? { kind: "ref", ref: "minio/minio:latest" },
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [{ id: "prepare", phase: "build", command }],
      },
    },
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
  if (input === undefined) return "";
  const chunks: Uint8Array[] = [];
  for await (const chunk of input) chunks.push(chunk);
  return new TextDecoder().decode(Buffer.concat(chunks));
};

// Minimal protobuf encoding for a BuildKit StatusResponse carrying one
// VertexLog (logs = field 3; VertexLog.msg = field 4), plus a vertex entry
// (field 1) that must not surface as output.
const protoBytesField = (number: number, bytes: Uint8Array): Uint8Array =>
  Uint8Array.from([(number << 3) | 2, bytes.length, ...bytes]);
const protoTextField = (number: number, text: string): Uint8Array =>
  protoBytesField(number, new TextEncoder().encode(text));
const buildKitTraceFrame = (logText: string): string => {
  const vertexLog = Uint8Array.from([
    ...protoTextField(1, "sha256:vertex"),
    ...protoBytesField(4, new TextEncoder().encode(logText)),
  ]);
  const status = Uint8Array.from([
    ...protoBytesField(1, protoTextField(3, "[1/2] RUN mkdir -p /data/sub")),
    ...protoBytesField(3, vertexLog),
  ]);
  return JSON.stringify({ id: "moby.buildkit.trace", aux: Buffer.from(status).toString("base64") });
};

type FakeOptions = {
  readonly volumes?: ReadonlyArray<string>;
  /** The referenced base is not pulled: its inspect 404s until a probe build. */
  readonly baseMissing?: boolean;
  readonly derivedError?: string;
};

const fakeApi = (fake: FakeOptions = {}) => {
  const requests: ContainerBuildHttpRequest[] = [];
  const bodies: string[] = [];
  let probed = false;
  const volumes = Object.fromEntries((fake.volumes ?? ["/data"]).map((path) => [path, {}]));
  const api = {
    request: (request: ContainerBuildHttpRequest) =>
      Effect.promise(async () => {
        requests.push(request);
        if (request.method === "POST") bodies.push(await collect(request.stdin));
        if (request.method === "GET") {
          const isBase =
            request.path.includes(encodeURIComponent("minio/minio:latest")) ||
            request.path.includes("base-image");
          if (isBase && fake.baseMissing === true && !probed) {
            return { status: 404, body: JSON.stringify({ message: "No such image" }) };
          }
          return {
            status: 200,
            body: JSON.stringify(isBase ? { Config: { User: "minio", Volumes: volumes } } : {}),
          };
        }
        if (request.path.includes("version=2")) {
          return {
            status: 200,
            body:
              fake.derivedError === undefined
                ? `${buildKitTraceFrame("prepared /data/sub\n")}\n${JSON.stringify({
                    id: "moby.image.id",
                    aux: { ID: "sha256:derived-image" },
                  })}\n`
                : `${JSON.stringify({
                    errorDetail: { message: fake.derivedError },
                    error: fake.derivedError,
                  })}\n`,
          };
        }
        probed = true;
        return { status: 200, body: '{"aux":{"ID":"sha256:base-image"}}' };
      }),
  };
  return { api, requests, bodies };
};

const run = (engine: "docker" | "libpod" | undefined, servicePlan: ServicePlan, fake: FakeOptions = {}) => {
  const { api, requests, bodies } = fakeApi(fake);
  const outputs: string[] = [];
  const result = buildContainerArtifact(
    {
      labels: { "dev.lando.test": "build" },
      app: appId,
      service: serviceName,
      plan: plan(servicePlan),
      buildKey: "volume",
      ref: tag,
      onOutput: (text) =>
        Effect.sync(() => {
          outputs.push(text);
        }),
    },
    { providerId, ...(engine === undefined ? {} : { engine }), api, sourceEnv: {} },
  );
  return { result, requests, bodies, outputs };
};

const posts = (requests: ReadonlyArray<ContainerBuildHttpRequest>) =>
  requests.filter((request) => request.method === "POST");
const derivedPost = (requests: ReadonlyArray<ContainerBuildHttpRequest>) =>
  posts(requests).find((request) => request.path.includes(`t=${tag}`));

test("Docker derived build touching an inherited VOLUME uses BuildKit and parses its framing", async () => {
  // Given
  const { result, requests, bodies, outputs } = run(
    "docker",
    service("mkdir -p /data/sub && chown -R 1000:1000 /data"),
  );

  // When
  const built = await Effect.runPromise(result);

  // Then: one derived build, switched to BuildKit, Dockerfile unchanged.
  expect(built).toEqual({ providerId, ref: tag });
  expect(posts(requests)).toHaveLength(1);
  expect(derivedPost(requests)?.path).toContain("version=2");
  expect(bodies[0]).toContain("FROM minio/minio:latest\n");
  expect(bodies[0]).toContain("RUN mkdir -p /data/sub && chown -R 1000:1000 /data\n");
  // The base config was read to learn the VOLUME paths.
  expect(
    requests.some(
      (request) =>
        request.method === "GET" && request.path.includes(encodeURIComponent("minio/minio:latest")),
    ),
  ).toBe(true);
  // Trace logs become output; the base64 framing and vertex names do not.
  expect(outputs.join("")).toBe("prepared /data/sub\n");
});

test("Podman derived build touching an inherited VOLUME keeps the classic request untouched", async () => {
  // Given
  const { result, requests } = run("libpod", service("mkdir -p /data/sub && chown -R 1000:1000 /data"));

  // When
  await Effect.runPromise(result);

  // Then: no version switch and no base inspect; only the final tag verify.
  expect(posts(requests)).toHaveLength(1);
  expect(derivedPost(requests)?.path).not.toContain("version=");
  expect(requests.filter((request) => request.method === "GET")).toHaveLength(1);
  expect(requests.find((request) => request.method === "GET")?.path).toContain(tag);
});

test("Docker derived build that does not touch the inherited VOLUME keeps classic framing", async () => {
  // Given
  const { result, requests } = run("docker", service("mkdir -p /etc/minio && echo ok > /etc/minio/x"));

  // When
  await Effect.runPromise(result);

  // Then
  expect(posts(requests)).toHaveLength(1);
  expect(derivedPost(requests)?.path).not.toContain("version=");
});

test("Docker derived build over a base without VOLUME keeps classic framing", async () => {
  // Given
  const { result, requests } = run("docker", service("mkdir -p /data/sub"), { volumes: [] });

  // When
  await Effect.runPromise(result);

  // Then
  expect(derivedPost(requests)?.path).not.toContain("version=");
});

test("Docker derived build naming no absolute path does not even inspect the base", async () => {
  // Given
  const { result, requests } = run("docker", service("echo hello"));

  // When
  await Effect.runPromise(result);

  // Then
  expect(derivedPost(requests)?.path).not.toContain("version=");
  expect(requests.filter((request) => request.method === "GET")).toHaveLength(1);
});

test("Docker derived build over a built base switches only the derived build to BuildKit", async () => {
  // Given
  const context = await mkdtemp(join(tmpdir(), "lando-volume-context-"));
  await writeFile(join(context, "Dockerfile"), "FROM minio/minio:latest\nVOLUME /data\n");
  const { result, requests } = run(
    "docker",
    service(["mkdir", "-p", "/data/sub"], {
      kind: "build",
      context: AbsolutePath.make(context),
      spec: PortablePath.make("Dockerfile"),
    }),
  );

  // When
  await Effect.runPromise(result);

  // Then: the authored base build stays classic; the derived build switches.
  expect(posts(requests)).toHaveLength(2);
  expect(posts(requests)[0]?.path).not.toContain("version=");
  expect(derivedPost(requests)?.path).toContain("version=2");
});

test("Docker derived build probes an unpulled base to learn its VOLUME paths", async () => {
  // Given
  const { result, requests, bodies } = run("docker", service("chown -R 1000:1000 /data"), {
    baseMissing: true,
  });

  // When
  await Effect.runPromise(result);

  // Then: FROM-only probe stays classic, derived build switches and builds on the probed id.
  expect(posts(requests)).toHaveLength(2);
  expect(posts(requests)[0]?.path).not.toContain("version=");
  expect(derivedPost(requests)?.path).toContain("version=2");
  expect(bodies[1]).toContain("FROM sha256:base-image\n");
});

test("Docker derived build with a planned user probes, then switches the derived build", async () => {
  // Given
  const { result, requests, bodies } = run(
    "docker",
    service("chown -R 1000:1000 /data", undefined, "1000:1000"),
  );

  // When
  await Effect.runPromise(result);

  // Then: the FROM-only probe stays classic and the derived build keeps its USER lines.
  expect(posts(requests)).toHaveLength(2);
  expect(posts(requests)[0]?.path).not.toContain("version=");
  expect(derivedPost(requests)?.path).toContain("version=2");
  expect(bodies[1]).toContain("USER 1000:1000\n");
});

test("BuildKit error frames surface as the build failure", async () => {
  // Given
  const { result } = run("docker", service("chown -R 1000:1000 /data"), {
    derivedError: "process did not complete successfully: exit code: 1",
  });

  // When
  const failure = await Effect.runPromise(Effect.flip(result));

  // Then
  expect(failure._tag).toBe("ArtifactBuildError");
  expect(failure.message).toContain("exit code: 1");
});

test("touch detection covers ancestors, descendants, and COPY destinations, not siblings", () => {
  const step = (partial: Partial<PreparedBuildStep>): PreparedBuildStep => ({
    command: "true",
    phase: "build",
    caFiles: [],
    acquisitions: [],
    ...partial,
  });
  const volumes = ["/var/lib/data"];
  expect(derivedStepsTouchVolumes([step({ command: "chown -R app /var/lib/data" })], volumes)).toBe(true);
  expect(derivedStepsTouchVolumes([step({ command: ["mkdir", "-p", "/var/lib/data/sub"] })], volumes)).toBe(
    true,
  );
  expect(derivedStepsTouchVolumes([step({ command: "chown -R app /var" })], volumes)).toBe(true);
  expect(derivedStepsTouchVolumes([step({ command: "cd /var/lib/data && mkdir sub" })], volumes)).toBe(true);
  expect(derivedStepsTouchVolumes([step({ command: "mkdir -p /var/lib/database" })], volumes)).toBe(false);
  expect(derivedStepsTouchVolumes([step({ command: "mkdir -p data/sub" })], volumes)).toBe(false);
  expect(
    derivedStepsTouchVolumes(
      [
        step({
          acquisitions: [
            {
              kind: "file",
              contextName: "seed",
              path: "/var/lib/data/seed.json",
              url: "https://example.invalid/seed.json",
              sha256: "0".repeat(64),
              executable: false,
            },
          ],
        }),
      ],
      volumes,
    ),
  ).toBe(true);
  expect(derivedStepsTouchVolumes([step({ command: "chown -R app /var/lib/data" })], [])).toBe(false);
});
