import { expect, spyOn, test } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { chmod, mkdir, mkdtempDisposable, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ContainerBuildHttpRequest,
  buildContainerArtifact,
  buildContextContentDigest,
  packBuildContext,
} from "@lando/container-runtime/image-build";
import { sha256Hex } from "@lando/sdk/digest";
import { ProviderUnavailableError } from "@lando/sdk/errors";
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
import { makeProcessTestDir } from "../../scripts/test-preload-teardown.ts";

const providerId = ProviderId.make("docker");
const appId = AppId.make("build-app");
const serviceName = ServiceName.make("web");
const service = (input: Partial<Omit<ServicePlan, "nonSqlCreds" | "sqlite">> = {}): ServicePlan =>
  makeServicePlanFixture({
    name: serviceName,
    type: "node",
    provider: providerId,
    ...input,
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

type TarEntry = {
  readonly name: string;
  readonly mode: number;
  readonly type: string;
  readonly linkName: string;
  readonly content: string;
};

const collect = async (input: AsyncIterable<Uint8Array> | undefined): Promise<Uint8Array> => {
  if (input === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  for await (const chunk of input) chunks.push(chunk);
  return Buffer.concat(chunks);
};

const octal = (bytes: Uint8Array): number =>
  Number.parseInt(new TextDecoder().decode(bytes).replace(/\0.*$/u, "").trim() || "0", 8);
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes).replace(/\0.*$/u, "");

const tarEntries = (archive: Uint8Array): readonly TarEntry[] => {
  const entries: TarEntry[] = [];
  let offset = 0;
  while (offset + 512 <= archive.byteLength) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = text(header.subarray(0, 100));
    const mode = octal(header.subarray(100, 108));
    const size = octal(header.subarray(124, 136));
    const type = text(header.subarray(156, 157)) || "0";
    const linkName = text(header.subarray(157, 257));
    const contentOffset = offset + 512;
    entries.push({
      name,
      mode,
      type,
      linkName,
      content: new TextDecoder().decode(archive.subarray(contentOffset, contentOffset + size)),
    });
    offset = contentOffset + size + ((512 - (size % 512)) % 512);
  }
  return entries;
};

test("packBuildContext applies ordered dockerignore patterns and preserves tar metadata", async () => {
  const root = makeProcessTestDir("lando-context-pack-");
  await mkdir(join(root, "dist"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, ".dockerignore"), "# comment\ndist/\n!dist/keep.txt\n*.log\n");
  await writeFile(join(root, "src", "app.ts"), "console.log('ok')\n");
  await writeFile(join(root, "dist", "drop.txt"), "drop\n");
  await writeFile(join(root, "dist", "keep.txt"), "keep\n");
  await writeFile(join(root, "debug.log"), "secret\n");
  await writeFile(join(root, "run.sh"), "#!/bin/sh\n");
  await chmod(join(root, "run.sh"), 0o755);
  await symlink("src/app.ts", join(root, "app-link"));

  const packed = await packBuildContext(AbsolutePath.make(root));
  const entries = tarEntries(await collect(packed.tar));

  expect(entries.map((entry) => entry.name)).toEqual([
    ".dockerignore",
    "app-link",
    "dist/keep.txt",
    "run.sh",
    "src/app.ts",
  ]);
  expect(entries.find((entry) => entry.name === "run.sh")?.mode).toBe(0o755);
  expect(entries.find((entry) => entry.name === "app-link")).toEqual(
    expect.objectContaining({ type: "2", linkName: "src/app.ts", content: "" }),
  );
});

test("packBuildContext reads an ignored directory only for what a negation can keep in it", async () => {
  const root = makeProcessTestDir("lando-build-context-ignored-");
  const files = [
    "skipped/file",
    "cache/a/keep.txt",
    "cache/a/drop.txt",
    "cache/b/drop.txt",
    "deep/x/y/keep.md",
  ];
  for (const file of files) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), file);
  }
  await writeFile(
    join(root, ".dockerignore"),
    ["skipped", "cache", "!cache/a/keep.txt", "deep/", "!deep/**/*.md"].join("\n"),
  );
  // The walk fails on a directory it may not read, unless it never opens it.
  const unread = [join(root, "skipped"), join(root, "cache/b")];
  for (const directory of unread) await chmod(directory, 0o000);
  try {
    const { entries } = await packBuildContext(root);
    expect(entries.map(({ name }) => name).sort()).toEqual([
      ".dockerignore",
      "cache/a/keep.txt",
      "deep/x/y/keep.md",
    ]);
  } finally {
    for (const directory of unread) await chmod(directory, 0o755);
  }
});

test("packBuildContext leaves out what disappears while it reads, but needs the context itself", async () => {
  const root = makeProcessTestDir("lando-build-context-vanish-");
  await writeFile(join(root, "kept"), "kept");
  await writeFile(join(root, "gone"), "gone");
  await mkdir(join(root, "gone-directory"));
  const readdir = fsPromises.readdir;
  const listed = spyOn(fsPromises, "readdir").mockImplementation((async (
    path: string,
    options: { withFileTypes: true },
  ) => {
    const entries = await readdir(path, options);
    await rm(join(root, "gone"), { force: true });
    await rm(join(root, "gone-directory"), { recursive: true, force: true });
    return entries;
  }) as typeof fsPromises.readdir);
  try {
    const { entries } = await packBuildContext(root);
    expect(entries.map(({ name }) => name)).toEqual(["kept"]);
    await expect(packBuildContext(join(root, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    listed.mockRestore();
  }
});

test("packBuildContext retains a nested path beyond the name field", async () => {
  // Given
  const root = makeProcessTestDir("lando-context-long-name-");
  const folder = "a".repeat(70);
  const name = `${folder}/${"b".repeat(79)}`;
  await mkdir(join(root, folder));
  await writeFile(join(root, name), "content");
  // When
  const packed = await packBuildContext(AbsolutePath.make(root));
  // Then
  expect(packed.digest).toMatch(/^sha256:[a-f0-9]{64}$/u);
  const archive = await collect(packed.tar);
  expect(text(archive.subarray(0, 100))).toBe("b".repeat(79));
  expect(text(archive.subarray(345, 500))).toBe(folder);
  expect(await buildContextContentDigest(AbsolutePath.make(root))).toBe(packed.digest);
});

test("build contexts hash the tar in full path order and detect same-path edits", async () => {
  await using first = await mkdtempDisposable(join(tmpdir(), "lando-context-order-"));
  await using second = await mkdtempDisposable(join(tmpdir(), "lando-context-order-"));
  const names = ["Z", "a.txt", "a/b", "ab", "a\u200bb"];
  await mkdir(join(first.path, "a"));
  await mkdir(join(second.path, "a"));
  for (const name of names) await writeFile(join(first.path, name), name);
  for (const name of names.toReversed()) await writeFile(join(second.path, name), name);

  const left = await packBuildContext(first.path);
  const right = await packBuildContext(second.path);
  const archive = await collect(left.tar);
  expect(left.entries.map((entry) => entry.name)).toEqual(names);
  expect(tarEntries(archive).map((entry) => entry.name)).toEqual(names);
  expect(left.digest).toBe(`sha256:${sha256Hex(archive)}`);
  expect(await collect(right.tar)).toEqual(archive);
  expect(right.digest).toBe(left.digest);

  expect(await buildContextContentDigest(first.path)).toBe(left.digest);
  await writeFile(join(first.path, "a/b"), "new");
  expect(await buildContextContentDigest(first.path)).not.toBe(left.digest);
});

test("buildContainerArtifact preserves shell and exec RUN forms and rejects control injection", async () => {
  const requests: ContainerBuildHttpRequest[] = [];
  const bodies: string[] = [];
  const api = {
    request: (request: ContainerBuildHttpRequest) =>
      Effect.promise(async () => {
        requests.push(request);
        bodies.push(new TextDecoder().decode(await collect(request.stdin)));
        return { status: 200, body: "" };
      }),
  };
  const providerOptions = { providerId, api, hostEnv: {} };

  await Effect.runPromise(
    buildContainerArtifact(
      {
        labels: { "dev.lando.test": "build" },
        app: appId,
        service: serviceName,
        plan: plan(
          service({
            artifact: { kind: "ref", ref: "debian:12" },
            extensions: {
              "@lando/core/service-features": {
                buildSteps: [
                  { id: "shell", phase: "build", command: "echo $HOME && printf '%s' ok" },
                  { id: "exec", phase: "build", command: ["printf", "hello world"] },
                ],
              },
            },
          }),
        ),
        buildKey: "run-forms",
        ref: "lando-build-docker-web-run-forms",
      },
      providerOptions,
    ),
  );

  expect(requests).toHaveLength(2);
  expect(bodies[0]).toContain("FROM debian:12\n");
  expect(bodies[0]).toContain("RUN echo $HOME && printf '%s' ok\n");
  expect(bodies[0]).toContain('RUN ["printf","hello world"]\n');

  const failure = await Effect.runPromise(
    Effect.flip(
      buildContainerArtifact(
        {
          labels: { "dev.lando.test": "build" },
          app: appId,
          service: serviceName,
          plan: plan(
            service({
              artifact: { kind: "ref", ref: "debian:12\nFROM evil" },
              extensions: {
                "@lando/core/service-features": {
                  buildSteps: [{ id: "exec", phase: "build", command: ["echo", "ok"] }],
                },
              },
            }),
          ),
          buildKey: "bad-base",
          ref: "lando-build-docker-web-bad-base",
        },
        providerOptions,
      ),
    ),
  );

  expect(failure._tag).toBe("ProviderInternalError");
  expect(failure.message).toContain("control characters");
});

test("buildContainerArtifact renders an authored build step over a referenced artifact", async () => {
  // Given
  const bodies: string[] = [];
  const api = {
    request: (request: ContainerBuildHttpRequest) =>
      Effect.promise(async () => {
        if (request.method === "POST") bodies.push(new TextDecoder().decode(await collect(request.stdin)));
        return {
          status: 200,
          body:
            request.method === "POST"
              ? '{"aux":{"ID":"sha256:base-image"}}'
              : '{"Config":{"User":"app:staff"}}',
        };
      }),
  };
  const authored = service({
    artifact: { kind: "ref", ref: "debian:12" },
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [
          {
            id: "authored-artifact:1",
            phase: "build",
            command: ["sh", "-c", "install-dependencies"],
            user: "1000:1000",
          },
        ],
      },
    },
  });

  // When
  await Effect.runPromise(
    buildContainerArtifact(
      {
        app: appId,
        service: serviceName,
        plan: plan(authored),
        buildKey: "authored-build-step",
        labels: { "dev.lando.test": "build" },
        ref: "lando-build-docker-web-authored-build-step",
      },
      { providerId, api, hostEnv: {} },
    ),
  );

  // Then
  expect(bodies[1]).toContain('USER 1000:1000\nRUN ["sh","-c","install-dependencies"]\nUSER app:staff\n');
});

test("buildContainerArtifact pins a resolved base digest in derived Dockerfiles", async () => {
  // Given
  const bodies: string[] = [];
  const api = {
    request: (request: ContainerBuildHttpRequest) =>
      Effect.promise(async () => {
        if (request.method === "POST") bodies.push(new TextDecoder().decode(await collect(request.stdin)));
        return { status: 200, body: request.method === "GET" ? "{}" : "" };
      }),
  };
  const derived = service({
    artifact: { kind: "ref", ref: "php:8.4-apache-bookworm", digest: "sha256:resolved-base" },
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [{ id: "extension", phase: "build", command: ["echo", "build"] }],
      },
    },
  });

  // When
  await Effect.runPromise(
    buildContainerArtifact(
      {
        app: appId,
        service: serviceName,
        plan: plan(derived),
        buildKey: "resolved-base",
        labels: { "dev.lando.test": "build" },
        ref: "lando-build-docker-web-resolved-base",
      },
      { providerId, api, hostEnv: {} },
    ),
  );

  // Then
  expect(bodies[0]).toContain("FROM php:8.4-apache-bookworm@sha256:resolved-base");
});

test("buildContainerArtifact redacts raw and encoded build args from provider errors", async () => {
  const rawSecret = "topsecret";
  const encodedSecret = encodeURIComponent(rawSecret);
  const context = makeProcessTestDir("lando-context-error-");
  await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
  const error = new ProviderUnavailableError({
    providerId,
    operation: "buildArtifact",
    message: `/build?t=x&buildargs={"TOKEN":"${rawSecret}"}`,
    details: { path: `/build?t=x&buildargs=%7B%22TOKEN%22%3A%22${encodedSecret}%22%7D` },
    remediation: "Install or start the selected runtime provider and confirm it can perform `buildArtifact`.",
  });
  const api = { request: () => Effect.fail(error) };

  const failure = await Effect.runPromise(
    Effect.flip(
      buildContainerArtifact(
        {
          labels: { "dev.lando.test": "build" },
          app: appId,
          service: serviceName,
          plan: plan(
            service({
              artifact: {
                kind: "build",
                context: AbsolutePath.make(context),
                spec: PortablePath.make("Dockerfile"),
                args: { TOKEN: rawSecret },
              },
            }),
          ),
          buildKey: "secret-error",
          ref: "lando-build-docker-web-secret-error",
        },
        { providerId, api, hostEnv: {} },
      ),
    ),
  );

  expect(JSON.stringify(failure)).not.toContain(rawSecret);
  expect(JSON.stringify(failure)).not.toContain(encodedSecret);
  expect(failure.message).toContain("buildargs=[redacted]");
});

test("buildContainerArtifact keeps a build error readable when it contains an ordinary build arg", async () => {
  // Given
  const token = "npm-token-canary";
  const context = makeProcessTestDir("lando-context-args-");
  await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
  const api = {
    request: () =>
      Effect.succeed({
        status: 200,
        body: JSON.stringify({
          error: `building at STEP "RUN npm ci ${token}": BUILD_MODE=release; exit status 1`,
        }),
      }),
  };

  // When
  const failure = await Effect.runPromise(
    Effect.flip(
      buildContainerArtifact(
        {
          labels: { "dev.lando.test": "build" },
          app: appId,
          service: serviceName,
          plan: plan(
            service({
              artifact: {
                kind: "build",
                context: AbsolutePath.make(context),
                spec: PortablePath.make("Dockerfile"),
                args: { BUILD_MODE: "release", NPM_TOKEN: token },
              },
            }),
          ),
          buildKey: "ordinary-arg",
          ref: "lando-build-docker-web-ordinary-arg",
        },
        { providerId, api, hostEnv: {} },
      ),
    ),
  );

  // Then
  expect(failure._tag).toBe("ArtifactBuildError");
  expect(failure.message).toContain("exit status 1");
  expect(failure.message).toContain("BUILD_MODE=release");
  expect(failure.message).not.toContain(token);
});

test("injects the inline Dockerfile into the packed context and preserves real context entries", async () => {
  // Given
  const context = makeProcessTestDir("lando-context-inline-");
  await writeFile(join(context, "context-marker.txt"), "preserved\n");
  let requestBody: Uint8Array = new Uint8Array();
  const api = {
    request: (request: ContainerBuildHttpRequest) =>
      Effect.promise(async () => {
        if (request.method === "POST") requestBody = await collect(request.stdin);
        return { status: 200, body: "" };
      }),
  };

  // When
  await Effect.runPromise(
    buildContainerArtifact(
      {
        labels: { "dev.lando.test": "build" },
        app: appId,
        service: serviceName,
        plan: plan(
          service({
            artifact: {
              kind: "build",
              context: AbsolutePath.make(context),
              specInline: "FROM alpine:3.20",
            },
          }),
        ),
        buildKey: "inline-preserves-context",
        ref: "lando-build-docker-web-inline-preserves-context",
      },
      { providerId, api, hostEnv: {} },
    ),
  );

  // Then
  const entries = tarEntries(requestBody);
  const entryNames = entries.map((entry) => entry.name);
  expect(entryNames).toContain("context-marker.txt");
  expect(entryNames).toContain(".lando.Dockerfile.inline");
  expect(entries.find((entry) => entry.name === ".lando.Dockerfile.inline")?.content).toBe(
    "FROM alpine:3.20",
  );
});

test("uses a root-owned inline Dockerfile when the context contains a .lando symlink", async () => {
  // Given
  const context = makeProcessTestDir("lando-context-inline-symlink-");
  await symlink("outside", join(context, ".lando"));
  let requestBody: Uint8Array = new Uint8Array();
  let requestPath = "";
  const api = {
    request: (request: ContainerBuildHttpRequest) =>
      Effect.promise(async () => {
        if (request.method === "POST") {
          requestBody = await collect(request.stdin);
          requestPath = request.path;
        }
        return { status: 200, body: "" };
      }),
  };

  // When
  await Effect.runPromise(
    buildContainerArtifact(
      {
        labels: { "dev.lando.test": "build" },
        app: appId,
        service: serviceName,
        plan: plan(
          service({
            artifact: {
              kind: "build",
              context: AbsolutePath.make(context),
              specInline: "FROM alpine:3.20",
            },
          }),
        ),
        buildKey: "inline-symlink-parent",
        ref: "lando-build-docker-web-inline-symlink-parent",
      },
      { providerId, api, hostEnv: {} },
    ),
  );

  // Then
  const entries = tarEntries(requestBody);
  expect(entries).toContainEqual(expect.objectContaining({ name: ".lando", type: "2" }));
  expect(entries).toContainEqual(
    expect.objectContaining({ name: ".lando.Dockerfile.inline", type: "0", content: "FROM alpine:3.20" }),
  );
  expect(entries.map((entry) => entry.name)).not.toContain(".lando/Dockerfile.inline");
  expect(requestPath).toContain("dockerfile=.lando.Dockerfile.inline");
});

test("points the daemon dockerfile param at the Lando owned path", async () => {
  // Given
  const context = makeProcessTestDir("lando-context-inline-path-");
  let requestPath = "";
  const api = {
    request: (request: ContainerBuildHttpRequest) => {
      if (request.method === "POST") requestPath = request.path;
      return Effect.succeed({ status: 200, body: "" });
    },
  };

  // When
  await Effect.runPromise(
    buildContainerArtifact(
      {
        labels: { "dev.lando.test": "build" },
        app: appId,
        service: serviceName,
        plan: plan(
          service({
            artifact: {
              kind: "build",
              context: AbsolutePath.make(context),
              specInline: "FROM alpine:3.20",
            },
          }),
        ),
        buildKey: "inline-daemon-path",
        ref: "lando-build-docker-web-inline-daemon-path",
      },
      { providerId, api, hostEnv: {} },
    ),
  );

  // Then
  expect(requestPath).toContain("dockerfile=.lando.Dockerfile.inline");
});

test("drops a colliding user entry at the Lando owned path", async () => {
  // Given
  const context = makeProcessTestDir("lando-context-inline-collision-");
  await writeFile(join(context, ".lando.Dockerfile.inline"), "FROM user-content");
  let requestBody: Uint8Array = new Uint8Array();
  const api = {
    request: (request: ContainerBuildHttpRequest) =>
      Effect.promise(async () => {
        if (request.method === "POST") requestBody = await collect(request.stdin);
        return { status: 200, body: "" };
      }),
  };

  // When
  await Effect.runPromise(
    buildContainerArtifact(
      {
        labels: { "dev.lando.test": "build" },
        app: appId,
        service: serviceName,
        plan: plan(
          service({
            artifact: {
              kind: "build",
              context: AbsolutePath.make(context),
              specInline: "FROM inline-content",
            },
          }),
        ),
        buildKey: "inline-collision",
        ref: "lando-build-docker-web-inline-collision",
      },
      { providerId, api, hostEnv: {} },
    ),
  );

  // Then
  const inlineEntries = tarEntries(requestBody).filter((entry) => entry.name === ".lando.Dockerfile.inline");
  expect(inlineEntries).toHaveLength(1);
  expect(inlineEntries[0]?.content).toBe("FROM inline-content");
});

test("builds from the packed context unchanged when specInline is absent", async () => {
  // Given
  const context = makeProcessTestDir("lando-context-file-spec-");
  await writeFile(join(context, "Containerfile"), "FROM alpine:3.20");
  await writeFile(join(context, "context-marker.txt"), "preserved\n");
  let capturedRequest: ContainerBuildHttpRequest | undefined;
  const api = {
    request: (request: ContainerBuildHttpRequest) =>
      Effect.promise(async () => {
        if (request.method === "POST") capturedRequest = request;
        return { status: 200, body: "" };
      }),
  };

  // When
  await Effect.runPromise(
    buildContainerArtifact(
      {
        labels: { "dev.lando.test": "build" },
        app: appId,
        service: serviceName,
        plan: plan(
          service({
            artifact: {
              kind: "build",
              context: AbsolutePath.make(context),
              spec: PortablePath.make("Containerfile"),
            },
          }),
        ),
        buildKey: "file-spec-regression",
        ref: "lando-build-docker-web-file-spec-regression",
      },
      { providerId, api, hostEnv: {} },
    ),
  );

  // Then
  expect(capturedRequest?.path).toContain("dockerfile=Containerfile");
  const entries = tarEntries(await collect(capturedRequest?.stdin));
  expect(entries.map((entry) => entry.name)).toEqual(["Containerfile", "context-marker.txt"]);
  expect(entries.map((entry) => entry.name)).not.toContain(".lando.Dockerfile.inline");
});
