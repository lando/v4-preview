import { describe, expect, test } from "bun:test";
import type { DockerApiClient, DockerHttpRequest } from "@lando/provider-docker";

import * as DockerProvider from "@lando/provider-docker";
import { makeMemoryLogFileAccess } from "@lando/sdk/log-follow";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LogSource,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { type LogChunk, RuntimeProvider } from "@lando/sdk/services";
import { DateTime, Effect, Schema, Stream } from "effect";

const providerId = ProviderId.make("docker");
const appId = AppId.make("dockerlogfollowapp");
const appRoot = AbsolutePath.make("/tmp/lando-docker-log-follow-app");
const textEncoder = new TextEncoder();
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-14T00:00:00Z"),
  source: "logs-follow.test",
  runtime: 4 as const,
};

const node: ServicePlan = {
  name: ServiceName.make("node"),
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "-e", "console.log('ready')"],
  environment: {},

  mounts: [
    {
      type: "bind",
      role: "app",
      source: appRoot,
      target: PortablePath.make("/app"),
      readOnly: false,
      excludes: [],
      includes: [],
      realization: "passthrough",
    },
  ],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
};

const FileLogSource = LogSource.members[0];
type FileLogSource = typeof FileLogSource.Type;

const source = (
  overrides: Partial<{
    readonly id: string;
    readonly path: string;
    readonly strategy: "follow" | "redirect";
    readonly stream: "stdout" | "stderr";
  }> = {},
): FileLogSource =>
  Schema.decodeUnknownSync(FileLogSource)({
    id: overrides.id ?? "app-log",
    path: overrides.path ?? "/var/log/app.log",
    stream: overrides.stream ?? "stderr",
    strategy: overrides.strategy ?? "follow",
  });

const makePlan = (logSources?: ReadonlyArray<FileLogSource>): AppPlan => {
  const service: ServicePlan = {
    ...node,
    ...(logSources === undefined ? {} : { logSources }),
  };
  return {
    id: appId,
    name: "Docker Log Follow App",
    slug: "dockerlogfollowapp",
    root: appRoot,
    provider: providerId,
    services: { [service.name]: service },
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
    extensions: {},
  };
};

const makeFakeApi = (...chunks: ReadonlyArray<Uint8Array>) => {
  const calls: DockerHttpRequest[] = [];
  const api: DockerApiClient = {
    info: Effect.succeed({}),
    stream: (request) => {
      calls.push(request);
      return Stream.fromIterable(chunks);
    },
  };

  return { api, calls };
};

const rawConsole = (line: string): Uint8Array => textEncoder.encode(`2026-05-14T00:00:00Z ${line}\n`);

const collect = (stream: Stream.Stream<LogChunk, unknown>): Promise<ReadonlyArray<LogChunk>> =>
  Effect.runPromise(Stream.runCollect(stream).pipe(Effect.map((chunks) => [...chunks])));

describe("provider-docker log followers", () => {
  test("merges finite console and file-follow logs when follow is false", async () => {
    const fileSource = source();
    const plan = makePlan([fileSource]);
    const fs = makeMemoryLogFileAccess();
    fs.writeFile(fileSource.path, "file ready\n");
    const fake = makeFakeApi(rawConsole("console ready"));
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          DockerProvider.layer({
            platform: "linux",
            env: {},
            dockerApi: { ...fake.api, info: Effect.succeed({ Architecture: "amd64", OSType: "linux" }) },
            logFileAccess: fs.access,
            resolveContainerHelper: () => Effect.die("injected access must bypass helper resolution"),
          }),
        ),
      ),
    );

    const chunks = await collect(
      provider.logs({ app: appId, service: node.name, plan }, { follow: false, sources: [fileSource] }),
    );

    const consoleChunk = chunks.find((chunk) => chunk.line === "console ready");
    const fileChunk = chunks.find((chunk) => chunk.line === "file ready");
    expect(consoleChunk?.source).toBeUndefined();
    expect(fileChunk?.source).toBe(fileSource.id);
    expect(fileChunk?.stream).toBe("stderr");
  });

  test("returns a service error when the target is absent and helper access is available", async () => {
    // Given: a plan that does not contain the requested service.
    const plan = makePlan();
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          DockerProvider.layer({
            platform: "linux",
            env: {},
            dockerApi: { info: Effect.succeed({ Architecture: "amd64", OSType: "linux" }) },
            resolveContainerHelper: () => Effect.die("missing services must not resolve helpers"),
          }),
        ),
      ),
    );
    // When: logs are requested for the missing service.
    const result = await Effect.runPromise(
      Effect.result(
        Stream.runCollect(
          provider.logs({ app: appId, service: ServiceName.make("missing"), plan }, { follow: false }),
        ),
      ),
    );
    // Then: missing service is a typed failure rather than a container binding defect.
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ServiceNotFoundError" } });
  });

  test("uses caller-provided log sources before plan-cached service sources", async () => {
    const staleSource = source({ id: "stale", path: "/var/log/stale.log" });
    const freshSource = source({ id: "fresh", path: "/var/log/fresh.log" });
    const plan = makePlan([staleSource]);
    const fs = makeMemoryLogFileAccess();
    fs.writeFile(staleSource.path, "stale line\n");
    fs.writeFile(freshSource.path, "fresh line\n");
    const fake = makeFakeApi(rawConsole("console ready"));
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          DockerProvider.layer({ platform: "linux", env: {}, dockerApi: fake.api, logFileAccess: fs.access }),
        ),
      ),
    );

    const chunks = await collect(
      provider.logs({ app: appId, service: node.name, plan }, { follow: false, sources: [freshSource] }),
    );

    expect(chunks.some((chunk) => chunk.line === "fresh line" && chunk.source === freshSource.id)).toBe(true);
    expect(chunks.some((chunk) => chunk.line === "stale line")).toBe(false);
  });

  test("streams only console logs when a service has no follow sources", async () => {
    const redirectSource = source({
      id: "redirected",
      path: "/var/log/redirected.log",
      strategy: "redirect",
    });
    const plan = makePlan([redirectSource]);
    const fs = makeMemoryLogFileAccess();
    fs.writeFile(redirectSource.path, "redirected file\n");
    const fake = makeFakeApi(rawConsole("console only"));
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          DockerProvider.layer({ platform: "linux", env: {}, dockerApi: fake.api, logFileAccess: fs.access }),
        ),
      ),
    );

    const chunks = await collect(
      provider.logs({ app: appId, service: node.name, plan }, { follow: false, sources: [redirectSource] }),
    );

    expect(chunks.map((chunk) => chunk.line)).toEqual(["console only"]);
    expect(chunks[0]?.source).toBeUndefined();
  });

  test("restricts to a single declared source and suppresses console when options.source is set", async () => {
    const fileSource = source();
    const plan = makePlan([fileSource]);
    const fs = makeMemoryLogFileAccess();
    fs.writeFile(fileSource.path, "file ready\n");
    const fake = makeFakeApi(rawConsole("console noise"));
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          DockerProvider.layer({ platform: "linux", env: {}, dockerApi: fake.api, logFileAccess: fs.access }),
        ),
      ),
    );

    const chunks = await collect(
      provider.logs(
        { app: appId, service: node.name, plan },
        { follow: false, sources: [fileSource], source: fileSource.id },
      ),
    );

    expect(chunks.map((chunk) => chunk.line)).toEqual(["file ready"]);
    expect(chunks.every((chunk) => chunk.source === fileSource.id)).toBe(true);
    expect(chunks.some((chunk) => chunk.line === "console noise")).toBe(false);
    expect(fake.calls).toEqual([]);
  });
});
