import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  fixtureHelperCommandMounts,
  fixtureHelperMount,
  fixtureHelperOptionsFor,
  fixtureHelperProfileStubBind,
  installSupervisedExecFixture,
  profileSnapshotPutResponse,
  resolveBuiltContainerHelperForTest,
  supervisedExecFixtureOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import { missingContainerStream } from "@lando/container-runtime/testing/missing-container";
import {
  createsParkHolder,
  createsUnavailableImage,
  settleContainerWait,
} from "@lando/container-runtime/testing/park-holder";
import { installSecretFileArchives } from "@lando/container-runtime/testing/secret-file-archives";
import {
  inspectNamedVolumeBinds,
  makeVolumeArchiveFakeState,
  volumeArchiveFakeFill,
  volumeArchiveFakeReadsStdin,
  volumeArchiveFakeRefusesMount,
  volumeArchiveFakeStart,
  volumeArchiveFakeStdin,
} from "@lando/container-runtime/testing/volume-archive-fake";
import { logsAppForTarget } from "@lando/engine/operations/logs";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { outputRegisteredTestProvider } from "@lando/engine/testing/output-provider";
import { makeTestStateStore, withTestVolumeLocks } from "@lando/engine/testing/state-store";
import {
  type DockerApiClient,
  type DockerHttpRequest,
  type DockerHttpResponse,
  linuxDockerCapabilities,
  persistAppliedPlan,
  layer as providerLayer,
  makeRuntimeProvider as runtimeProviderFactory,
} from "@lando/provider-docker";
import { ServiceCopyError, type ServiceStartError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
} from "@lando/sdk/schema";
import { RuntimeProvider, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
  runProviderContract,
  runProviderContractMatrix,
  runProviderDataPlaneContract,
  runProviderStartRetentionContract,
  runProviderVolumeCreationContract,
} from "@lando/sdk/test";
import { Cause, DateTime, Duration, Effect, Exit, Fiber, Option, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { metadata, providerId, serviceName } from "./support/contract-plan.ts";
import { makeProviderLayer, testPluginState } from "./support/contract-provider-layer.ts";

const makeRuntimeProvider = (options: Parameters<typeof runtimeProviderFactory>[0]) =>
  runtimeProviderFactory({
    ...fixtureHelperOptionsFor(options?.dockerApi),
    resolveContainerHelper: resolveBuiltContainerHelperForTest,
    ...options,
    ...supervisedExecFixtureOptions(options?.dockerApi),
    // Isolate from the host Docker CLI context unless a test supplies env.
    env: options?.env ?? {},
    appliedPlanState: options?.appliedPlanState ?? testPluginState(),
  }).pipe(Effect.map(withTestVolumeLocks));

const appId = AppId.make("myapp");
const CreateLabels = Schema.Struct({
  Labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
// A listed container reports the labels it was created with, as the Docker list endpoint does.
const createdLabels = (config: unknown): Readonly<Record<string, string>> =>
  Option.match(Schema.decodeUnknownOption(CreateLabels)(config), {
    onNone: () => ({}),
    onSome: (created) => created.Labels ?? {},
  });
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const attachBytesFrame = (stream: 1 | 2, payload: Uint8Array) => {
  const frame = new Uint8Array(8 + payload.length);
  frame[0] = stream;
  frame[4] = (payload.length >>> 24) & 0xff;
  frame[5] = (payload.length >>> 16) & 0xff;
  frame[6] = (payload.length >>> 8) & 0xff;
  frame[7] = payload.length & 0xff;
  frame.set(payload, 8);
  return frame;
};
const attachFrame = (stream: 1 | 2, text: string) => attachBytesFrame(stream, textEncoder.encode(text));

const makeService = (overrides: Partial<Pick<ServicePlan, "command" | "entrypoint">> = {}): ServicePlan =>
  makeServicePlanFixture({
    name: serviceName,
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "node:22-alpine" },
    command: [
      "node",
      "-e",
      "console.log('lando-contract-ready'); setInterval(() => console.log('lando-contract-tick'), 250)",
    ],
    environment: {},
    mounts: [
      {
        type: "bind",
        role: "app",
        source: AbsolutePath.make("/tmp/lando-sdk-contract-myapp"),
        target: PortablePath.make("/app"),
        readOnly: false,
        excludes: [],
        includes: [],
        realization: "accelerated",
        mountKey: "app-mount",
      },
      {
        type: "bind",
        source: "/tmp/lando-sdk-cache",
        target: PortablePath.make("/cache"),
        readOnly: true,
        realization: "accelerated",
        mountKey: "mount-cace0001",
      },
    ],
    endpoints: [
      {
        kind: "published",
        port: 31080,
        protocol: "http",
        name: "http",
        publication: { bindAddress: "127.0.0.1", hostPort: 31080 },
      },
    ],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata,
    extensions: {},
    ...overrides,
  });

const makePlan = (service = makeService()): AppPlan =>
  makeExecutableAppPlanFixture({
    id: appId,
    root: AbsolutePath.make("/tmp/lando-sdk-contract-myapp"),
    provider: providerId,
    services: { [serviceName]: service },
    primaryService: undefined,
  });

const imageInspectAndPullResponse = (
  images: Set<string>,
  request: DockerHttpRequest,
): DockerHttpResponse | undefined => {
  if (request.method === "GET" && request.path.startsWith("/images/json?"))
    return { status: 200, body: "[]" };
  if (request.method === "GET" && request.path.startsWith("/images/") && request.path.endsWith("/json")) {
    const ref = decodeURIComponent(request.path.slice("/images/".length, -"/json".length));
    if (!images.has(ref)) {
      return { status: 404, body: JSON.stringify({ message: `No such image: ${ref}` }) };
    }
    return {
      status: 200,
      body: JSON.stringify({ Id: "sha256:test", RepoDigests: [`${ref}@sha256:test`] }),
    };
  }
  if (request.method === "POST" && request.path.startsWith("/images/create?")) {
    const params = new URLSearchParams(request.path.slice(request.path.indexOf("?") + 1));
    const fromImage = params.get("fromImage") ?? "";
    const tag = params.get("tag") ?? "";
    if (fromImage.length > 0) {
      images.add(fromImage);
      if (tag.length > 0) {
        images.add(`${fromImage}:${tag}`);
        images.add(`${fromImage}@${tag}`);
      }
    }
    return { status: 200, body: '{"status":"Pull complete"}\n' };
  }
  return undefined;
};

const tarBlockSize = 512;

const padToBlock = (size: number): number => Math.ceil(size / tarBlockSize) * tarBlockSize;

const writeAscii = (target: Uint8Array, offset: number, value: string, length: number) => {
  target.set(new TextEncoder().encode(value).slice(0, length), offset);
};

const octal = (value: number, width: number): string | undefined => {
  const text = value.toString(8);
  if (text.length > width - 1) return undefined;
  return text.padStart(width - 1, "0");
};

const archiveFile = (name: string, payload: Uint8Array): Uint8Array | undefined => {
  if (name.length === 0 || new TextEncoder().encode(name).byteLength > 100) return undefined;
  const mode = octal(0o644, 8);
  const uid = octal(0, 8);
  const gid = octal(0, 8);
  const size = octal(payload.byteLength, 12);
  const mtime = octal(0, 12);
  if (
    mode === undefined ||
    uid === undefined ||
    gid === undefined ||
    size === undefined ||
    mtime === undefined
  ) {
    return undefined;
  }
  const header = new Uint8Array(tarBlockSize);
  writeAscii(header, 0, name, 100);
  writeAscii(header, 100, `${mode}\0`, 8);
  writeAscii(header, 108, `${uid}\0`, 8);
  writeAscii(header, 116, `${gid}\0`, 8);
  writeAscii(header, 124, `${size}\0`, 12);
  writeAscii(header, 136, `${mtime}\0`, 12);
  header.fill(32, 148, 156);
  header[156] = 48;
  writeAscii(header, 257, "ustar", 6);
  writeAscii(header, 263, "00", 2);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  const checksumOctal = octal(checksum, 7);
  if (checksumOctal === undefined) return undefined;
  writeAscii(header, 148, `${checksumOctal}\0 `, 8);
  const output = new Uint8Array(tarBlockSize + padToBlock(payload.byteLength) + tarBlockSize * 2);
  output.set(header, 0);
  output.set(payload, tarBlockSize);
  return output;
};

const createBodyBinds = (body: unknown): ReadonlyArray<string> => {
  const parsed =
    typeof body === "string"
      ? (() => {
          try {
            return JSON.parse(body) as unknown;
          } catch {
            return undefined;
          }
        })()
      : body;
  if (typeof parsed !== "object" || parsed === null) return [];
  const hostConfig = Reflect.get(parsed, "HostConfig");
  if (typeof hostConfig !== "object" || hostConfig === null) return [];
  const binds = Reflect.get(hostConfig, "Binds");
  const mounts = Reflect.get(hostConfig, "Mounts");
  const strictBinds = Array.isArray(mounts)
    ? mounts.flatMap((mount: unknown) => {
        if (typeof mount !== "object" || mount === null || Reflect.get(mount, "Type") !== "bind") return [];
        const source = Reflect.get(mount, "Source");
        const target = Reflect.get(mount, "Target");
        return typeof source === "string" && typeof target === "string" ? [`${source}:${target}`] : [];
      })
    : [];
  return [
    ...(Array.isArray(binds) ? binds.filter((bind): bind is string => typeof bind === "string") : []),
    ...strictBinds,
  ];
};

const archiveForBindTarget = (binds: ReadonlyArray<string>, archivePath: string): Uint8Array | undefined => {
  for (const bind of binds) {
    const withoutOptions = bind.endsWith(":ro") || bind.endsWith(":rw") ? bind.slice(0, -3) : bind;
    const separator = withoutOptions.lastIndexOf(":");
    if (separator < 0) continue;
    const host = withoutOptions.slice(0, separator);
    const target = withoutOptions.slice(separator + 1);
    if (target !== archivePath) continue;
    try {
      const payload = readFileSync(host);
      const name = target.slice(target.lastIndexOf("/") + 1) || target;
      return archiveFile(name, payload);
    } catch {
      return undefined;
    }
  }
  return undefined;
};

const makeFakeApi = () => {
  const networks = new Map<string, object>();
  const configs = new Map<string, unknown>();
  const containerIds = new Map<string, string>();
  let createGeneration = 0;
  const running = new Set<string>();
  const existing = new Set<string>();
  const execs = new Map<string, number>();
  const containerBinds = new Map<string, ReadonlyArray<string>>();
  const volumes = new Set<string>();
  const createdVolumes = new Map<string, unknown>();
  const images = new Set<string>();
  const calls: DockerHttpRequest[] = [];

  const api: DockerApiClient = {
    info: Effect.succeed({ ID: "fixture-docker" }),
    request: (request) =>
      Effect.sync((): DockerHttpResponse => {
        calls.push(request);

        const imageResponse = imageInspectAndPullResponse(images, request);
        if (imageResponse !== undefined) return imageResponse;

        if (request.method === "GET" && request.path.startsWith("/networks?"))
          return { status: 200, body: JSON.stringify([...networks.values()]) };
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const observed = networks.get(decodeURIComponent(request.path.slice("/networks/".length)));
          return { status: observed === undefined ? 404 : 200, body: JSON.stringify(observed ?? {}) };
        }
        if (request.path === "/networks/create") {
          const body = Schema.decodeUnknownSync(
            Schema.Struct({
              Name: Schema.String,
              Driver: Schema.String,
              Labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
            }),
          )(request.body);
          networks.set(body.Name, { Id: body.Name, ...body });
          return { status: 201, body: "{}" };
        }
        if (request.path === "/volumes")
          return { status: 200, body: JSON.stringify({ Volumes: [...createdVolumes.values()] }) };
        if (request.path === "/volumes/create") {
          const name = (request.body as { Name?: string }).Name ?? "";
          const existed = volumes.has(name);
          volumes.add(name);
          if (!existed) createdVolumes.set(name, request.body);
          return { status: existed ? 409 : 201, body: JSON.stringify(request.body) };
        }
        if (request.path.startsWith("/volumes/") && request.method === "GET") {
          const volume = createdVolumes.get(decodeURIComponent(request.path.slice("/volumes/".length)));
          return { status: volume === undefined ? 404 : 200, body: JSON.stringify(volume ?? {}) };
        }
        if (request.path.startsWith("/volumes/") && request.method === "DELETE") {
          const name = decodeURIComponent(request.path.slice("/volumes/".length));
          createdVolumes.delete(name);
          return { status: volumes.delete(name) ? 204 : 404, body: "" };
        }
        if (request.path === "/networks/lando_bridge_network/connect") {
          return { status: 200, body: "{}" };
        }
        if (request.path.startsWith("/networks/") && request.method === "DELETE") {
          networks.delete(decodeURIComponent(request.path.slice("/networks/".length)));
          return { status: 204, body: "" };
        }
        if (request.path.startsWith("/exec/") && request.path.endsWith("/json") && request.method === "GET") {
          const execId = decodeURIComponent(request.path.slice("/exec/".length, -"/json".length));
          if (!execs.has(execId)) {
            return { status: 404, body: "" };
          }
          return { status: 200, body: JSON.stringify({ ExitCode: execs.get(execId) }) };
        }
        if (request.path.startsWith("/containers/create")) {
          const name = new URLSearchParams(request.path.slice(request.path.indexOf("?") + 1)).get("name");
          if (createsUnavailableImage(request.body))
            return { status: 500, body: JSON.stringify({ message: "image is unavailable" }) };
          if (name !== null && name.length > 0) {
            existing.add(name);
            configs.set(name, request.body);
            containerBinds.set(name, createBodyBinds(request.body));
            // A recreated container gets a new id, as a real engine assigns one per container.
            const previous = containerIds.get(name);
            createGeneration += 1;
            containerIds.set(name, previous === undefined ? `${name}-id` : `${name}-g${createGeneration}-id`);
            return { status: 201, body: JSON.stringify({ Id: containerIds.get(name) }) };
          }
        }
        if (request.path.endsWith("/exec") && request.method === "POST") {
          const name = decodeURIComponent(request.path.slice("/containers/".length, -"/exec".length));
          if (!existing.has(name)) {
            return { status: 404, body: "" };
          }
          const execId = `${name}-exec`;
          execs.set(execId, 0);
          return { status: 201, body: JSON.stringify({ Id: execId }) };
        }
        const archive = profileSnapshotPutResponse(request, containerIds);
        if (archive !== undefined) return archive;
        if (request.path.endsWith("/start")) {
          const key = decodeURIComponent(request.path.slice("/containers/".length, -"/start".length));
          const name = existing.has(key) ? key : key.replace(/(?:-g\d+)?-id$/u, "");
          existing.add(name);
          running.add(name);
          return { status: 204, body: "" };
        }
        if (request.path.startsWith("/containers/") && request.path.endsWith("/wait")) {
          return { status: 200, body: JSON.stringify({ StatusCode: 0 }) };
        }
        if (request.path.endsWith("/stop")) {
          const name = decodeURIComponent(request.path.slice("/containers/".length, -"/stop".length)).replace(
            /(?:-g\d+)?-id$/u,
            "",
          );
          const wasRunning = running.delete(name);
          return { status: wasRunning ? 204 : 304, body: "" };
        }
        if (request.path.endsWith("?force=true&v=true") && request.method === "DELETE") {
          const name = decodeURIComponent(
            request.path.slice("/containers/".length, -"?force=true&v=true".length),
          ).replace(/(?:-g\d+)?-id$/u, "");
          const existed = existing.delete(name);
          running.delete(name);
          return { status: existed ? 204 : 404, body: "" };
        }
        if (request.path.startsWith("/containers/") && request.path.endsWith("/json")) {
          const key = decodeURIComponent(request.path.slice("/containers/".length, -"/json".length));
          const name = existing.has(key) ? key : key.replace(/(?:-g\d+)?-id$/u, "");
          if (!existing.has(name)) {
            return { status: 404, body: "" };
          }
          return {
            status: 200,
            body: JSON.stringify({
              Id: containerIds.get(name) ?? `${name}-id`,
              HostConfig: { RestartPolicy: { Name: "no" } },
              Config: configs.get(name),
              Mounts: inspectNamedVolumeBinds(configs.get(name), createdVolumes),
              State: {
                Running: running.has(name),
                Status: running.has(name) ? "running" : "stopped",
                ExitCode: 0,
              },
              NetworkSettings: {
                Ports: { "31080/tcp": [{ HostIp: "0.0.0.0", HostPort: "32768" }] },
              },
            }),
          };
        }
        if (request.path.startsWith("/containers/json?")) {
          // Handle container list for discovery
          const containers = Array.from(existing).map((name) => ({
            Id: containerIds.get(name) ?? `${name}-id`,
            Names: [`/${name}`],
            Mounts: inspectNamedVolumeBinds(configs.get(name), createdVolumes),
            State: running.has(name) ? "running" : "exited",
            Status: running.has(name) ? "Up 5 minutes" : "Exited (0) 2 minutes ago",
            Labels: {
              "dev.lando.app": appId,
              "dev.lando.service": serviceName,
              ...createdLabels(configs.get(name)),
            },
          }));
          return { status: 200, body: JSON.stringify(containers) };
        }

        if (request.method === "DELETE" && request.path.startsWith("/images/")) {
          return { status: 404, body: JSON.stringify({ message: "No such image" }) };
        }
        return {
          status: 500,
          body: JSON.stringify({ error: `unhandled ${request.method} ${request.path}` }),
        };
      }).pipe(Effect.tap(() => settleContainerWait(request.path, { configs, running }))),
    stream: (request) => {
      calls.push(request);
      if (request.path.startsWith("/images/create?")) {
        imageInspectAndPullResponse(images, request);
        return Stream.empty;
      }
      if (request.path.startsWith("/exec/") && request.path.endsWith("/start")) {
        return Stream.fromIterable([attachFrame(1, "exec-ok\n")]);
      }
      if (request.path.includes("/logs?")) {
        const name = decodeURIComponent(
          request.path.slice("/containers/".length, request.path.indexOf("/logs?")),
        ).replace(/-id$/u, "");
        if (!existing.has(name)) return missingContainerStream("docker", request, name);
        if (createsParkHolder(configs.get(name))) return Stream.empty;
        return Stream.fromIterable([
          attachFrame(1, "2026-05-17T12:00:00.000Z ready\n"),
          attachFrame(1, "2026-05-17T12:00:00.000Z lando-contract-split-"),
          attachFrame(1, "2026-05-17T12:00:00.000Z line\n"),
          attachFrame(1, `2026-05-17T12:00:00.000Z ${"L".repeat(16_384)}`),
          attachFrame(1, `2026-05-17T12:00:00.000Z ${"L".repeat(3_616)}\n`),
        ]);
      }
      if (request.path.startsWith("/containers/") && request.path.includes("/archive?")) {
        const name = decodeURIComponent(
          request.path.slice("/containers/".length, request.path.indexOf("/archive?")),
        );
        const params = new URLSearchParams(request.path.slice(request.path.indexOf("?") + 1));
        const archive = archiveForBindTarget(containerBinds.get(name) ?? [], params.get("path") ?? "");
        if (archive !== undefined) return Stream.make(archive);
      }
      return Stream.empty;
    },
  };

  installSupervisedExecFixture(api);
  installSecretFileArchives(api);
  return { api, calls };
};

const requestCostMs = 10;
// The provider captures the info effect at construction. Start counting only after apply.
const installRequestTrace = (api: DockerApiClient) => {
  const { request, stream, info } = api;
  if (!request || !stream) throw new Error("Missing Docker transport");
  let requests: string[] | undefined;
  const roundTrip = ({ method, path }: DockerHttpRequest) =>
    Effect.suspend(() => {
      if (!requests) return Effect.void;
      requests.push(`${method} ${path.split("?")[0]}`);
      return TestClock.adjust(requestCostMs);
    });
  Object.assign(api, {
    info: Effect.andThen(roundTrip({ method: "GET", path: "/info" }), info),
    request: (input) => Effect.andThen(roundTrip(input), () => request(input)),
    stream: (input) => Stream.unwrap(Effect.map(roundTrip(input), () => stream(input))),
  } satisfies DockerApiClient);
  return () => {
    requests = [];
    return requests;
  };
};

const concatBytes = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
};

const collectAsyncBytes = async (input: AsyncIterable<Uint8Array> | undefined): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  if (input !== undefined) for await (const chunk of input) chunks.push(chunk);
  return concatBytes(chunks);
};

const makeDataPlaneFakeApi = (options: { readonly failCopyTo?: boolean } = {}) => {
  const calls: DockerHttpRequest[] = [];
  const containers = new Map<
    string,
    {
      readonly body: unknown;
      stdout: Uint8Array;
      exitCode: number;
      readonly stdinDone?: { readonly promise: Promise<void>; readonly resolve: () => void };
    }
  >();
  const volumes = new Map<string, Uint8Array>();
  const volumeLabels = new Map<string, Readonly<Record<string, string>>>();
  const snapshots = new Map<string, Uint8Array>();
  const volumeArchive = makeVolumeArchiveFakeState(volumes);
  const serviceFiles = new Map<string, Uint8Array>();
  const artifacts = new Map<string, Uint8Array>();
  let artifactCount = 0;

  const api: DockerApiClient = {
    info: Effect.succeed({ ID: "fixture-docker" }),
    request: (request) =>
      Effect.promise(async (): Promise<DockerHttpResponse> => {
        calls.push(request);
        if (
          request.method === "GET" &&
          request.path.startsWith("/images/") &&
          request.path.endsWith("/json")
        ) {
          const ref = decodeURIComponent(request.path.slice("/images/".length, -"/json".length));
          const at = ref.lastIndexOf("@");
          if (at !== -1) {
            const name = ref.slice(0, at).replace(/:[^/:]+$/u, "");
            return {
              status: 200,
              body: JSON.stringify({ Id: "sha256:pinned", RepoDigests: [`${name}${ref.slice(at)}`] }),
            };
          }
        }
        if (request.path.startsWith("/containers/create?name=")) {
          const name = decodeURIComponent(request.path.slice("/containers/create?name=".length));
          if (volumeArchiveFakeRefusesMount(volumeArchive, request.body))
            return { status: 500, body: JSON.stringify({ message: "no such file or directory" }) };
          const createBody = request.body as { Cmd?: ReadonlyArray<string> } | undefined;
          let resolveStdin: (() => void) | undefined;
          const stdinDone = volumeArchiveFakeReadsStdin(createBody?.Cmd ?? [])
            ? {
                promise: new Promise<void>((resolve) => {
                  resolveStdin = resolve;
                }),
                resolve: () => resolveStdin?.(),
              }
            : undefined;
          containers.set(name, {
            body: request.body,
            stdout: new Uint8Array(),
            exitCode: 0,
            ...(stdinDone === undefined ? {} : { stdinDone }),
          });
          return { status: 201, body: JSON.stringify({ Id: `${name}-id` }) };
        }
        if (request.path.startsWith("/containers/") && request.path.endsWith("/start")) {
          const name = decodeURIComponent(request.path.slice("/containers/".length, -"/start".length));
          const container = containers.get(name);
          const body = container?.body as
            | { Cmd?: ReadonlyArray<string>; Image?: string; HostConfig?: { Binds?: ReadonlyArray<string> } }
            | undefined;
          const binds = body?.HostConfig?.Binds ?? [];
          const volume = binds[0]?.split(":")[0];
          const snapshotVolume = binds[1]?.split(":")[0];
          const command = body?.Cmd?.join(" ");
          const helperStdout =
            container === undefined
              ? undefined
              : volumeArchiveFakeStart({
                  state: volumeArchive,
                  command: body?.Cmd ?? [],
                  volume,
                  image: body?.Image,
                });
          if (container !== undefined && helperStdout !== undefined) container.stdout = helperStdout;
          if (container !== undefined && volume !== undefined && command === "sh -c cat /data/payload") {
            container.stdout = volumes.get(volume) ?? new Uint8Array();
          }
          if (container !== undefined && volume !== undefined && command === "tar -C /lando-data -cf - .") {
            container.stdout = volumes.get(volume) ?? new Uint8Array();
          }
          const snapshotFile = body?.Cmd?.[2]?.match(/file=\/lando-snapshots\/([^;]+)/u)?.[1];
          if (
            container !== undefined &&
            volume !== undefined &&
            snapshotVolume !== undefined &&
            snapshotFile
          ) {
            const payload = volumes.get(volume) ?? new Uint8Array();
            snapshots.set(`${snapshotVolume}/${snapshotFile}`, payload);
            container.stdout = textEncoder.encode(`fake-digest ${payload.byteLength}\n`);
          }
          const restoreFile = body?.Cmd?.[3] === "lando-restore" ? body.Cmd[4]?.split("/").at(-1) : undefined;
          if (volume !== undefined && snapshotVolume !== undefined && restoreFile !== undefined) {
            const snapshot = snapshots.get(`${snapshotVolume}/${restoreFile}`);
            if (snapshot === undefined && container !== undefined) container.exitCode = 1;
            else if (snapshot !== undefined) volumes.set(volume, snapshot);
          }
          const snapshotWrite = command?.match(/tar -C \/lando-data -cf \/lando-snapshots\/([^ ]+) \./u)?.[1];
          if (
            container !== undefined &&
            volume !== undefined &&
            snapshotVolume !== undefined &&
            snapshotWrite !== undefined
          ) {
            snapshots.set(`${snapshotVolume}/${snapshotWrite}`, volumes.get(volume) ?? new Uint8Array());
          }
          const snapshotRead = command?.match(/tar -C \/lando-data -xf \/lando-snapshots\/([^ ]+)/u)?.[1];
          if (
            container !== undefined &&
            volume !== undefined &&
            snapshotVolume !== undefined &&
            snapshotRead !== undefined
          ) {
            const snapshot = snapshots.get(`${snapshotVolume}/${snapshotRead}`);
            if (snapshot === undefined) container.exitCode = 1;
            else volumes.set(volume, snapshot);
          }
          return { status: 204, body: "" };
        }
        if (request.path.startsWith("/containers/") && request.path.endsWith("/wait")) {
          return { status: 200, body: JSON.stringify({ StatusCode: 0 }) };
        }
        if (request.path.startsWith("/containers/") && request.path.endsWith("/json")) {
          const name = decodeURIComponent(request.path.slice("/containers/".length, -"/json".length));
          return {
            status: containers.has(name) ? 200 : 404,
            body: JSON.stringify({ State: { ExitCode: containers.get(name)?.exitCode ?? 0 } }),
          };
        }
        if (
          request.path.startsWith("/containers/") &&
          request.path.endsWith("?force=true&v=true") &&
          request.method === "DELETE"
        ) {
          const name = decodeURIComponent(
            request.path.slice("/containers/".length, -"?force=true&v=true".length),
          );
          containers.delete(name);
          return { status: 204, body: "" };
        }
        if (request.path.startsWith("/volumes/snapshots/") && request.method === "POST") {
          const id = decodeURIComponent(request.path.slice("/volumes/snapshots/".length));
          snapshots.set(id, await collectAsyncBytes(request.stdin));
          return { status: 201, body: "{}" };
        }
        if (request.path === "/volumes/create" && request.method === "POST") {
          const body = request.body as {
            readonly Name?: string;
            readonly Labels?: Readonly<Record<string, string>>;
          };
          const name = body.Name ?? "";
          if (volumes.has(name)) return { status: 409, body: "{}" };
          const labels = body.Labels ?? {};
          volumes.set(name, new Uint8Array());
          volumeLabels.set(name, labels);
          return { status: 201, body: JSON.stringify({ Name: name, Labels: labels }) };
        }
        if (
          request.path.startsWith("/volumes/") &&
          request.path.includes("/archive?") &&
          request.method === "POST"
        ) {
          const name = decodeURIComponent(
            request.path.slice("/volumes/".length, request.path.indexOf("/archive?")),
          );
          volumes.set(name, await collectAsyncBytes(request.stdin));
          return { status: 200, body: "{}" };
        }
        if (request.path === "/volumes" && request.method === "GET") {
          return {
            status: 200,
            body: JSON.stringify({
              Volumes: Array.from(volumes.keys()).map((Name) => ({
                Name,
                Labels: volumeLabels.get(Name) ?? {},
              })),
            }),
          };
        }
        if (request.path.startsWith("/volumes/") && request.method === "GET") {
          const name = decodeURIComponent(request.path.slice("/volumes/".length));
          return volumes.has(name)
            ? {
                status: 200,
                body: JSON.stringify({
                  Name: name,
                  Driver: "local",
                  Options: {},
                  Labels: volumeLabels.get(name) ?? {},
                }),
              }
            : { status: 404, body: "{}" };
        }
        if (request.path.startsWith("/volumes/") && request.method === "DELETE") {
          const name = decodeURIComponent(request.path.slice("/volumes/".length));
          volumes.delete(name);
          volumeLabels.delete(name);
          return { status: 204, body: "" };
        }
        if (
          request.path.startsWith("/containers/") &&
          request.path.includes("/archive?") &&
          request.method === "PUT"
        ) {
          if (options.failCopyTo === true)
            return { status: 500, body: JSON.stringify({ message: "forced copy failure" }) };
          const container = decodeURIComponent(
            request.path.slice("/containers/".length, request.path.indexOf("/archive?")),
          );
          const params = new URLSearchParams(request.path.slice(request.path.indexOf("?") + 1));
          serviceFiles.set(
            `${container}:${params.get("path") ?? ""}`,
            await collectAsyncBytes(request.stdin),
          );
          return { status: 200, body: "{}" };
        }
        if (request.path === "/images/load" && request.method === "POST") {
          artifactCount += 1;
          const ref = `imported:${artifactCount}`;
          artifacts.set(ref, await collectAsyncBytes(request.stdin));
          return { status: 200, body: JSON.stringify({ ref }) };
        }
        if (request.method === "DELETE" && request.path.startsWith("/images/")) {
          return { status: 404, body: JSON.stringify({ message: "No such image" }) };
        }
        return {
          status: 500,
          body: JSON.stringify({ message: `unhandled ${request.method} ${request.path}` }),
        };
      }),
    stream: (request) => {
      calls.push(request);
      if (request.path.startsWith("/containers/") && request.path.includes("/logs?")) {
        const name = decodeURIComponent(
          request.path.slice("/containers/".length, request.path.indexOf("/logs?")),
        );
        return Stream.make(attachBytesFrame(1, containers.get(name)?.stdout ?? new Uint8Array()));
      }
      if (request.path.startsWith("/containers/") && request.path.includes("/attach?")) {
        request.onResponseHead?.();
        const name = decodeURIComponent(
          request.path.slice("/containers/".length, request.path.indexOf("/attach?")),
        );
        return Stream.unwrap(
          Effect.promise(async () => {
            const container = containers.get(name);
            const body = container?.body as
              | { Cmd?: ReadonlyArray<string>; HostConfig?: { Binds?: ReadonlyArray<string> } }
              | undefined;
            const volume = body?.HostConfig?.Binds?.[0]?.split(":")[0];
            const stdinBytes =
              request.stdin === undefined ? undefined : await collectAsyncBytes(request.stdin);
            if (stdinBytes !== undefined)
              volumeArchiveFakeFill({ state: volumeArchive, create: container?.body, bytes: stdinBytes });
            if (volume !== undefined && stdinBytes !== undefined) {
              if (body?.Cmd?.join(" ") === "sh -c cat > /data/payload") {
                volumes.set(volume, stdinBytes);
              }
              volumeArchiveFakeStdin({
                state: volumeArchive,
                command: body?.Cmd ?? [],
                volume,
                bytes: stdinBytes,
              });
            }
            container?.stdinDone?.resolve();
            return Stream.make(attachBytesFrame(1, container?.stdout ?? new Uint8Array()));
          }),
        );
      }
      if (request.path.startsWith("/volumes/") && request.path.endsWith("/archive")) {
        const name = decodeURIComponent(request.path.slice("/volumes/".length, -"/archive".length));
        return Stream.make(volumes.get(name) ?? new Uint8Array());
      }
      if (request.path.startsWith("/volumes/snapshots/")) {
        return Stream.make(
          snapshots.get(decodeURIComponent(request.path.slice("/volumes/snapshots/".length))) ??
            new Uint8Array(),
        );
      }
      if (request.path.startsWith("/containers/") && request.path.includes("/archive?")) {
        const container = decodeURIComponent(
          request.path.slice("/containers/".length, request.path.indexOf("/archive?")),
        );
        const params = new URLSearchParams(request.path.slice(request.path.indexOf("?") + 1));
        const path = params.get("path") ?? "";
        const directory = path.slice(0, path.lastIndexOf("/")) || "/";
        return Stream.make(
          serviceFiles.get(`${container}:${path}`) ??
            serviceFiles.get(`${container}:${directory}`) ??
            new Uint8Array(),
        );
      }
      if (request.path.startsWith("/images/") && request.path.endsWith("/get")) {
        const ref = decodeURIComponent(request.path.slice("/images/".length, -"/get".length));
        return Stream.make(artifacts.get(ref) ?? new Uint8Array());
      }
      return Stream.empty;
    },
  };

  installSupervisedExecFixture(api);
  installSecretFileArchives(api);
  return { api, calls };
};

interface FakeDockerApiHooks {
  readonly failStartFor?: ReadonlySet<string>;
  readonly failCreateFor?: ReadonlySet<string>;
  readonly createFailureResponse?: DockerHttpResponse;
  readonly sharedNetworkConnectResponse?: DockerHttpResponse;
  readonly startFailureBody?: string;
  readonly volumes?: Set<string>;
}

const makeFakeApiWithHooks = (hooks: FakeDockerApiHooks = {}) => {
  const networks = new Map<string, object>();
  const configs = new Map<string, unknown>();
  const running = new Set<string>();
  const existing = new Set<string>();
  const containerIds = new Map<string, string>();
  const idToName = new Map<string, string>();
  let createGeneration = 0;
  const volumes = hooks.volumes ?? new Set<string>();
  const volumeLabels = new Map<string, Readonly<Record<string, string>>>(
    [...volumes].map((name) => [name, { "dev.lando.volume-owner": "/tmp/lando-sdk-contract-myapp" }]),
  );
  const images = new Set<string>();
  const calls: DockerHttpRequest[] = [];
  const failStartFor = new Set<string>(hooks.failStartFor ?? []);
  const refusedStarts = new Set<string>();
  let abortAfterStarts = 0;
  let abortController: AbortController | undefined;
  let successfulStarts = 0;

  const resolveContainerName = (key: string): string => {
    const stripped = key.replace(/-id$/u, "");
    if (existing.has(key)) return key;
    if (existing.has(stripped)) return stripped;
    return idToName.get(key) ?? key;
  };

  const retentionHooks = {
    setFailStartFor: (containerNames: ReadonlyArray<string>) => {
      failStartFor.clear();
      refusedStarts.clear();
      for (const name of containerNames) failStartFor.add(name);
    },
    didRefuseStartFor: (name: string) => refusedStarts.has(name),
    setAbortAfterStarts: (count: number, controller?: AbortController) => {
      abortAfterStarts = count;
      abortController = controller;
      successfulStarts = 0;
    },
    hasNetwork: (networkName: string) => networks.has(networkName),
    hasVolume: (volumeName: string) => volumes.has(volumeName),
  };

  const api: DockerApiClient = {
    info: Effect.succeed({ ID: "fixture-docker" }),
    request: (request) =>
      Effect.sync((): DockerHttpResponse => {
        calls.push(request);
        const imageResponse = imageInspectAndPullResponse(images, request);
        if (imageResponse !== undefined) return imageResponse;
        if (request.method === "GET" && request.path.startsWith("/networks?"))
          return { status: 200, body: JSON.stringify([...networks.values()]) };
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const observed = networks.get(decodeURIComponent(request.path.slice("/networks/".length)));
          return { status: observed === undefined ? 404 : 200, body: JSON.stringify(observed ?? {}) };
        }
        if (request.path === "/networks/create") {
          const body = Schema.decodeUnknownSync(
            Schema.Struct({
              Name: Schema.String,
              Driver: Schema.String,
              Labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
            }),
          )(request.body);
          networks.set(body.Name, { Id: body.Name, ...body });
          return { status: 201, body: "{}" };
        }
        if (request.path === "/networks/lando_bridge_network/connect") {
          return hooks.sharedNetworkConnectResponse ?? { status: 200, body: "{}" };
        }
        if (request.method === "DELETE" && request.path.startsWith("/networks/")) {
          networks.delete(decodeURIComponent(request.path.slice("/networks/".length)));
          return { status: 204, body: "" };
        }
        if (request.path === "/volumes")
          return {
            status: 200,
            body: JSON.stringify({
              Volumes: [...volumes].map((Name) => ({ Name, Labels: volumeLabels.get(Name) })),
            }),
          };
        if (request.path === "/volumes/create") {
          const requested = request.body as { Name?: string; Labels?: Readonly<Record<string, string>> };
          const requestedName = requested.Name ?? "";
          const existed = volumes.has(requestedName);
          volumes.add(requestedName);
          volumeLabels.set(requestedName, requested.Labels ?? {});
          return { status: existed ? 409 : 201, body: "{}" };
        }
        if (request.method === "GET" && request.path.startsWith("/volumes/")) {
          const volName = decodeURIComponent(request.path.slice("/volumes/".length));
          return volumes.has(volName)
            ? {
                status: 200,
                body: JSON.stringify({ Name: volName, Labels: volumeLabels.get(volName) ?? {} }),
              }
            : { status: 404, body: "" };
        }
        if (request.method === "DELETE" && request.path.startsWith("/volumes/")) {
          const volName = decodeURIComponent(request.path.slice("/volumes/".length));
          const deleted = volumes.delete(volName);
          volumeLabels.delete(volName);
          return { status: deleted ? 204 : 404, body: "" };
        }
        if (request.path.startsWith("/containers/create?name=")) {
          const createdName = decodeURIComponent(request.path.slice("/containers/create?name=".length));
          if (hooks.failCreateFor?.has(createdName) === true) {
            return (
              hooks.createFailureResponse ?? {
                status: 500,
                body: `forced create failure for ${createdName}: env DB_PASSWORD=hunter2 rejected`,
              }
            );
          }
          if (existing.has(createdName)) {
            return { status: 409, body: "already exists" };
          }
          createGeneration += 1;
          const id = `${createdName}-g${createGeneration}`;
          existing.add(createdName);
          configs.set(createdName, request.body);
          containerIds.set(createdName, id);
          idToName.set(id, createdName);
          return { status: 201, body: JSON.stringify({ Id: id }) };
        }
        const archive = profileSnapshotPutResponse(request, containerIds);
        if (archive !== undefined) return archive;
        if (request.path.endsWith("/start")) {
          const name = resolveContainerName(
            decodeURIComponent(request.path.slice("/containers/".length, -"/start".length)),
          );
          if (failStartFor.has(name)) {
            refusedStarts.add(name);
            return {
              status: 500,
              body: hooks.startFailureBody ?? `forced start failure for ${name}`,
            };
          }
          if (running.has(name)) {
            return { status: 304, body: "" };
          }
          running.add(name);
          successfulStarts += 1;
          if (abortAfterStarts > 0 && successfulStarts >= abortAfterStarts && abortController !== undefined) {
            abortController.abort();
          }
          return { status: 204, body: "" };
        }
        if (request.path.endsWith("/stop")) {
          const name = resolveContainerName(
            decodeURIComponent(request.path.slice("/containers/".length, -"/stop".length)),
          );
          running.delete(name);
          return { status: 204, body: "" };
        }
        if (request.path.endsWith("?force=true&v=true") && request.method === "DELETE") {
          const name = resolveContainerName(
            decodeURIComponent(request.path.slice("/containers/".length, -"?force=true&v=true".length)),
          );
          const id = containerIds.get(name);
          const existed = existing.delete(name);
          running.delete(name);
          containerIds.delete(name);
          if (id !== undefined) idToName.delete(id);
          return { status: existed ? 204 : 404, body: "" };
        }
        if (request.path.startsWith("/containers/") && request.path.endsWith("/json")) {
          const name = resolveContainerName(
            decodeURIComponent(request.path.slice("/containers/".length, -"/json".length)),
          );
          if (!existing.has(name)) {
            return { status: 404, body: "" };
          }
          return {
            status: 200,
            body: JSON.stringify({
              Id: containerIds.get(name) ?? `${name}-id`,
              Config: configs.get(name),
              State: { Running: running.has(name), Status: running.has(name) ? "running" : "stopped" },
              NetworkSettings: {
                Ports: { "31080/tcp": [{ HostIp: "0.0.0.0", HostPort: "32768" }] },
              },
            }),
          };
        }
        if (request.path.startsWith("/containers/json?")) {
          // Handle container list for discovery
          const containers = Array.from(existing).map((name) => ({
            Id: containerIds.get(name) ?? `${name}-id`,
            Names: [`/${name}`],
            State: running.has(name) ? "running" : "exited",
            Status: running.has(name) ? "Up 5 minutes" : "Exited (0) 2 minutes ago",
            Labels: {
              "dev.lando.app": appId,
              "dev.lando.service": name.includes("-db") ? dbServiceName : serviceName,
              ...createdLabels(configs.get(name)),
            },
          }));
          return { status: 200, body: JSON.stringify(containers) };
        }
        return { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
    stream: (request) => {
      calls.push(request);
      if (request.path.startsWith("/images/create?")) {
        imageInspectAndPullResponse(images, request);
      }
      return Stream.empty;
    },
  };

  installSupervisedExecFixture(api);
  installSecretFileArchives(api);
  return {
    api,
    calls,
    running,
    existing,
    volumes,
    volumeLabels,
    containerIds,
    retentionHooks,
  };
};

const dbServiceName = ServiceName.make("db");

const makeDbService = (): ServicePlan =>
  makeServicePlanFixture({
    name: dbServiceName,
    type: "postgres",
    provider: providerId,
    artifact: { kind: "ref", ref: "postgres:16-alpine" },
    command: ["postgres"],
    environment: { DB_PASSWORD: "hunter2" },
    mounts: [
      {
        type: "volume",
        store: "myapp_db_data",
        target: PortablePath.make("/var/lib/postgresql/data"),
        readOnly: false,
      },
    ],
  });

const makeMultiServicePlan = (opts: { includeStores?: boolean } = {}): AppPlan =>
  makeExecutableAppPlanFixture({
    id: appId,
    root: AbsolutePath.make("/tmp/lando-sdk-contract-myapp"),
    provider: providerId,
    services: { [dbServiceName]: makeDbService(), [serviceName]: makeService() },
    stores: opts.includeStores
      ? [
          { name: "myapp_db_data", scope: "app" as const, kind: "data" as const },
          { name: "lando-cache-npm", scope: "global" as const, kind: "cache" as const, key: "npm" },
        ]
      : [],
    primaryService: undefined,
  });

describe("provider-docker RuntimeProvider contract", () => {
  test("runs the provider contract suite through the Docker Engine API", async () => {
    const fake = makeFakeApi();
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );

    await Effect.runPromise(runProviderContract(provider));
    await Effect.runPromise(
      runProviderVolumeCreationContract(
        provider,
        () =>
          fake.calls.filter(
            (call) => call.method === "POST" && /\/containers\/[^/]+\/start$/u.test(call.path),
          ).length,
      ),
    );

    expect(provider.capabilities.bindMountPerformance).toBe("native");
    expect(provider.capabilities.sharedCrossAppNetwork).toBe(true);
    expect(fake.calls.some((call) => call.path === "/networks/create")).toBe(true);
    expect(fake.calls.some((call) => /^\/networks\/lando-contract-[0-9a-f]{8}$/u.test(call.path))).toBe(true);
    expect(fake.calls.every((call) => call.path.startsWith("/"))).toBe(true);
  });

  test("lists volumes through the Docker Engine API", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: makeDataPlaneFakeApi().api })),
      ),
    );

    const volumes = await Effect.runPromise(provider.listVolumes({ app: appId }));

    expect(volumes).toEqual([]);
  });

  test("data-plane copies use the applied plan slug for service container names", async () => {
    const fake = makeDataPlaneFakeApi();
    const plan = { ...makePlan(), slug: "custom-slug" };
    const appliedPlanState = makePluginStateStore(
      makeTestStateStore().service,
      AbsolutePath.make("/tmp/provider-docker-copy-state"),
      ownerOnlyFileAccess,
    );
    await Effect.runPromise(persistAppliedPlan(appliedPlanState, plan));
    const provider = await Effect.runPromise(
      makeRuntimeProvider({ platform: "linux", dockerApi: fake.api, appliedPlanState }),
    );

    await Effect.runPromise(
      Effect.scoped(
        provider.copyToService(
          { app: appId, service: serviceName },
          {
            sourcePath: AbsolutePath.make(import.meta.path),
            targetPath: PortablePath.make("/tmp/payload"),
            overwrite: true,
          },
        ),
      ),
    );

    expect(
      fake.calls.some((call) => call.path.startsWith("/containers/lando-custom-slug--web/archive?")),
    ).toBe(true);
  });

  test("ephemeral data-store mounts use the canonical store name", async () => {
    const fake = makeDataPlaneFakeApi();
    const provider = await Effect.runPromise(makeRuntimeProvider({ platform: "linux", dockerApi: fake.api }));
    const plan = {
      ...makePlan(),
      identity: { appRoot: AbsolutePath.make("/canonical/creation-root"), ownerKey: "creation-owner" },
      stores: [{ name: "cache-data", scope: "app" as const, kind: "data" as const }],
    };

    await Effect.runPromise(
      Effect.scoped(
        provider.run({
          owner: { app: appId, plan },
          image: "alpine:3.20",
          command: ["sh", "-c", "true"],
          mounts: [
            {
              type: "volume",
              store: "cache-data",
              target: PortablePath.make("/data"),
              readOnly: false,
            },
          ],
        }),
      ),
    );

    const createCall = fake.calls.find((call) => call.path.startsWith("/containers/create?name="));
    expect(
      (createCall?.body as { HostConfig?: { Binds?: ReadonlyArray<string> } } | undefined)?.HostConfig?.Binds,
    ).toEqual(["cache-data:/data"]);
  });

  test.each(["1.43", "1.45"])("runs the provider data-plane contract at Docker API %s", async (version) => {
    const fake = makeDataPlaneFakeApi();
    const appliedPlanState = makePluginStateStore(
      makeTestStateStore().service,
      AbsolutePath.make("/tmp/provider-docker-data-plane-contract-state"),
      ownerOnlyFileAccess,
    );
    await Effect.runPromise(persistAppliedPlan(appliedPlanState, makePlan()));
    await Effect.runPromise(
      runProviderDataPlaneContract({
        providerName: "docker",
        factory: () =>
          makeRuntimeProvider({
            platform: "linux",
            dockerApi: { ...fake.api, requestApiVersion: () => version },
            appliedPlanState,
          }),
        observations: {
          usedNativeServiceFileCopy: () =>
            fake.calls.some(
              (call) => call.path.startsWith("/containers/") && call.path.includes("/archive?"),
            ),
        },
      }),
    );
  });

  test("emits ServiceCopyError for copyToService failures", async () => {
    const appliedPlanState = makePluginStateStore(
      makeTestStateStore().service,
      AbsolutePath.make("/tmp/provider-docker-copy-failure-state"),
      ownerOnlyFileAccess,
    );
    await Effect.runPromise(persistAppliedPlan(appliedPlanState, makePlan()));
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        dockerApi: makeDataPlaneFakeApi({ failCopyTo: true }).api,
        appliedPlanState,
      }),
    );
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        provider.copyToService(
          { app: appId, service: serviceName },
          {
            sourcePath: AbsolutePath.make(import.meta.path),
            targetPath: PortablePath.make("/tmp/payload"),
            overwrite: true,
          },
        ),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(ServiceCopyError);
      if (error instanceof ServiceCopyError) {
        expect(error._tag).toBe("ServiceCopyError");
        expect(error.providerId).toBe("docker");
      }
    }
  });

  test.each(["exec", "logs"] as const)(
    "%s Docker request budget with output registration",
    async (command) => {
      const { api } = makeFakeApi();
      const startTrace = installRequestTrace(api);
      const provider = await Effect.runPromise(makeRuntimeProvider({ platform: "linux", dockerApi: api }));
      const plan = makePlan();
      await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
      const registered = outputRegisteredTestProvider(provider, plan);

      const expected = [
        "GET /containers/json",
        "GET /containers/lando-myapp--web-id/json",
        ...(command === "exec"
          ? [
              "GET /containers/lando-myapp--web/json",
              "POST /containers/lando-myapp--web-id/exec",
              "POST /exec/lando-myapp--web-exec/start",
              "GET /exec/lando-myapp--web-exec/json",
            ]
          : ["GET /containers/lando-myapp--web/logs"]),
      ];
      const requests = startTrace();
      const result = await Effect.runPromiseExit(
        Effect.gen(function* () {
          if (command === "exec") {
            const target = { app: appId, service: serviceName, plan };
            return yield* registered
              .execStream(target, { command: ["echo", "ok"] })
              .pipe(Stream.runCollect, Effect.scoped);
          }
          return yield* logsAppForTarget(
            { services: [serviceName] },
            { plan, root: plan.root, app: { kind: "user", id: appId, root: plan.root } },
          ).pipe(
            Stream.runCollect,
            Effect.provideService(
              RuntimeProviderRegistry,
              makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(registered) }),
            ),
          );
        }).pipe(Effect.timed, Effect.provide(TestClock.layer())),
      );
      expect(requests).toEqual(expected);
      if (Exit.isFailure(result)) throw Cause.squash(result.cause);
      const [duration, output] = result.value;
      if (command === "exec") {
        expect(output).toEqual([
          { kind: "stdout", chunk: new TextEncoder().encode("exec-ok\n") },
          { exitCode: 0 },
        ]);
      } else {
        expect(output[0]).toMatchObject({ line: "ready" });
      }
      // Cumulative simulated transport cost, independent of host scheduling.
      expect(Duration.toMillis(duration)).toBe(command === "exec" ? 60 : 30);
    },
  );

  test("covers apply, inspect, exec, logs, and destroy with a fake client", async () => {
    const fake = makeFakeApi();
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const plan = makePlan(makeService({ command: "npm start", entrypoint: "docker-entrypoint.sh" }));

    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    const inspected = await Effect.runPromise(provider.inspect({ app: appId, service: serviceName }));
    const exec = await Effect.runPromise(
      provider.exec({ app: appId, service: serviceName }, { command: ["echo", "ok"] }),
    );
    const logs = await Effect.runPromise(
      provider.logs({ app: appId, service: serviceName }, { follow: false }).pipe(
        Stream.runCollect,
        Effect.map((chunks) => Array.from(chunks)),
      ),
    );
    await Effect.runPromise(provider.bringDown({ app: appId }, { containers: "remove", volumes: true }));

    expect(inspected.status).toBe("running");
    // Actual daemon bindings are reported as observed, never decorated with the planned HTTP endpoint.
    expect(inspected.publications).toEqual({
      status: "present",
      bindings: [{ port: 31080, transport: "tcp", bindAddress: "0.0.0.0", hostPort: 32768 }],
    });
    expect(exec).toEqual({ exitCode: 0, stdout: "exec-ok\n", stderr: "" });
    expect(logs).toEqual(
      ["ready", "lando-contract-split-line", "L".repeat(20_000)].map((line) => ({
        service: serviceName,
        stream: "stdout",
        line,
        timestamp: DateTime.toDate(DateTime.makeUnsafe("2026-05-17T12:00:00.000Z")),
      })),
    );
    expect(
      fake.calls.find((call) => call.path === "/containers/create?name=lando-myapp--web")?.body,
    ).toMatchObject({
      Cmd: ["sh", "-c", "npm start"],
      Entrypoint: ["docker-entrypoint.sh"],
      HostConfig: {
        Binds: [
          "My-App-web-app-mount:/app",
          "My-App-web-mount-cace0001:/cache:ro",
          `${fixtureHelperMount.source}:/run/lando/helper:ro`,
          ...fixtureHelperCommandMounts.map((mount) => `${mount.source}:${mount.target}:ro`),
          fixtureHelperProfileStubBind,
        ],
        PortBindings: { "31080/tcp": [{ HostIp: "127.0.0.1", HostPort: "31080" }] },
      },
      NetworkingConfig: {
        EndpointsConfig: {
          "lando-myapp": {},
        },
      },
    });
    expect(fake.calls.find((call) => call.path === "/networks/lando_bridge_network/connect")?.body).toEqual({
      Container: "lando-myapp--web",
      EndpointConfig: { Aliases: ["web.myapp.internal"] },
    });
    expect(fake.calls.filter((call) => call.path === "/networks/create").map((call) => call.body)).toEqual([
      {
        Name: "lando-myapp",
        Driver: "bridge",
        Labels: {
          "dev.lando.app": appId,
          "dev.lando.app-root": "/tmp/lando-sdk-contract-myapp",
          "dev.lando.owner": appIdentityKey("owner", "/tmp/lando-sdk-contract-myapp"),
          "dev.lando.provider": providerId,
        },
      },
      { Name: "lando_bridge_network", Driver: "bridge" },
    ]);
    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Dmyapp%22%5D%7D",
      "GET /containers/lando-myapp--web/json",
      "GET /networks/lando-myapp",
      "POST /networks/create",
      "GET /networks/lando_bridge_network",
      "POST /networks/create",
      "GET /containers/lando-myapp--web/json",
      "GET /images/node%3A22-alpine/json",
      "POST /images/create?fromImage=node&tag=22-alpine",
      "GET /images/node%3A22-alpine/json",
      "POST /containers/create?name=lando-myapp--web",
      "GET /containers/lando-myapp--web-id/json",
      "PUT /containers/lando-myapp--web-id/archive?path=%2Fetc",
      "POST /networks/lando_bridge_network/connect",
      "POST /containers/lando-myapp--web/start",
      "GET /containers/lando-myapp--web/json",
      "GET /containers/lando-myapp--web/json",
      "GET /containers/lando-myapp--web/json",
      "POST /containers/lando-myapp--web/exec",
      "POST /exec/lando-myapp--web-exec/start",
      "GET /exec/lando-myapp--web-exec/json",
      "GET /containers/lando-myapp--web/logs?stdout=true&stderr=true&follow=false&timestamps=true",
      "GET /volumes",
      "GET /containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Dmyapp%22%5D%7D",
      "GET /containers/lando-myapp--web/json",
      "POST /containers/lando-myapp--web-id/stop",
      "GET /containers/lando-myapp--web-id/json",
      "DELETE /containers/lando-myapp--web-id?force=true&v=true",
      "GET /networks/lando-myapp",
      "GET /containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Dglobal%22%5D%2C%22network%22%3A%5B%22lando-myapp%22%5D%7D",
      "DELETE /networks/lando-myapp",
    ]);
  });

  test("sends a terminal command as one piped exec with its initial size in the supervisor argv", async () => {
    const fake = makeFakeApi();
    const creates: DockerHttpRequest[] = [];
    const baseRequest = fake.api.request;
    if (baseRequest === undefined) throw new TypeError("fixture requires a request transport");
    (fake.api as { request: NonNullable<DockerApiClient["request"]> }).request = (request) => {
      if (request.method === "POST" && request.path.endsWith("/exec")) creates.push(request);
      return baseRequest(request);
    };
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const plan = makePlan(makeService());

    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    await Effect.runPromise(
      provider
        .execStream(
          { app: appId, service: serviceName },
          {
            command: ["sh", "-l"],
            stdin: "inherit",
            tty: true,
            terminalSize: { columns: 132, rows: 43 },
          },
        )
        .pipe(Stream.runCollect, Effect.scoped),
    );

    const body = creates[0]?.body as { Cmd: ReadonlyArray<string>; Tty: boolean; AttachStdin: boolean };
    expect(body.Tty).toBe(false);
    expect(body.AttachStdin).toBe(true);
    expect(body.Cmd.slice(0, 2)).toEqual(["/run/lando/helper/lando-container-helper", "exec-run"]);
    expect(body.Cmd.slice(4, 6)).toEqual(["--tty", "132x43"]);
    const start = fake.calls.find((call) => call.path === "/exec/lando-myapp--web-exec/start");
    expect(start?.body).toEqual({ Detach: false, Tty: false });
  });

  test("streams a terminal payload's output and carries resizes as frames, never as engine requests", async () => {
    const fake = makeFakeApi();
    const frames: Uint8Array[] = [];
    const baseStream = fake.api.stream;
    (fake.api as { stream: NonNullable<DockerApiClient["stream"]> }).stream = (
      request: DockerHttpRequest,
    ) => {
      if (request.path.endsWith("/start") && request.stdin !== undefined) {
        const stdin = request.stdin;
        return Stream.unwrap(
          Effect.gen(function* () {
            // The helper owns the framed channel; this test's drainer is the only reader.
            yield* Effect.promise(async () => {
              for await (const chunk of stdin) frames.push(chunk);
            }).pipe(Effect.forkScoped);
            return Stream.fromIterable([attachFrame(1, "raw-tty\n")]);
          }),
        );
      }
      return baseStream?.(request) ?? Stream.empty;
    };
    const stdinStream = (async function* () {
      yield textEncoder.encode("typed\n");
    })();
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const plan = makePlan(makeService());

    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    const chunks = await Effect.runPromise(
      provider
        .execStream(
          { app: appId, service: serviceName },
          {
            command: ["sh", "-l"],
            stdin: "inherit",
            stdinStream,
            tty: true,
            terminalSize: { columns: 132, rows: 43 },
            terminalResize: Stream.fromIterable([{ columns: 100, rows: 20 }]),
          },
        )
        .pipe(Stream.runCollect, Effect.scoped),
    );

    const stdout = Array.from(chunks)
      .filter((chunk) => "kind" in chunk && chunk.kind === "stdout")
      .map((chunk) => ("chunk" in chunk ? textDecoder.decode(chunk.chunk) : ""))
      .join("");
    expect(stdout).toBe("raw-tty\n");
    expect(fake.calls.some((call) => call.path.includes("/resize?"))).toBe(false);
    const resizes = frames
      .filter((frame) => frame[0] === 3)
      .map((frame) => {
        const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
        return [view.getUint16(5), view.getUint16(7)];
      });
    expect(resizes).toEqual([[100, 20]]);
    expect(frames.map((frame) => frame[0])).toContain(0);
    expect(frames.map((frame) => frame[0])).toContain(1);
  });

  test("interrupts provider exec streams when the abort signal fires", async () => {
    const fake = makeFakeApi();
    const controller = new AbortController();
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const baseStream = fake.api.stream;
    (fake.api as { stream: NonNullable<DockerApiClient["stream"]> }).stream = (
      request: DockerHttpRequest,
    ) => {
      if (request.path === "/exec/lando-myapp--web-exec/start") {
        fake.calls.push(request);
        markStarted();
        return Stream.never;
      }
      return baseStream?.(request) ?? Stream.empty;
    };
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const plan = makePlan(makeService());

    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* provider
            .execStream(
              { app: appId, service: serviceName },
              { command: ["sh", "-l"], stdin: "inherit", tty: true, signal: controller.signal },
            )
            .pipe(Stream.runCollect, Effect.forkChild);
          yield* Effect.promise(() => started).pipe(Effect.timeout("2 seconds"));
          controller.abort();
          return yield* Fiber.await(fiber);
        }),
      ),
    );

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(
      fake.calls.find((call) => call.path === "/exec/lando-myapp--web-exec/start")?.signal?.aborted,
    ).toBe(true);
  });

  test("forwards the since cursor to the Docker logs query", async () => {
    const fake = makeFakeApi();
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const plan = makePlan();

    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    await Effect.runPromise(
      provider
        .logs({ app: appId, service: serviceName }, { follow: false, since: "1778371200" })
        .pipe(Stream.runCollect),
    );

    expect(fake.calls.find((call) => call.path.includes("/logs?"))?.path).toContain("since=1778371200");
  });

  test("decodes raw Docker log bytes", async () => {
    const fake = makeFakeApi();
    const baseStream = fake.api.stream;
    (fake.api as { stream: NonNullable<DockerApiClient["stream"]> }).stream = (
      request: DockerHttpRequest,
    ) => {
      if (request.path.includes("/logs?")) {
        fake.calls.push(request);
        return Stream.fromIterable([textEncoder.encode("2026-05-17T12:00:00.000Z raw ready\n")]);
      }
      return baseStream?.(request) ?? Stream.empty;
    };

    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const plan = makePlan();

    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    const logs = await Effect.runPromise(
      provider.logs({ app: appId, service: serviceName }, { follow: false }).pipe(
        Stream.runCollect,
        Effect.map((chunks) => Array.from(chunks)),
      ),
    );

    expect(logs).toEqual([
      {
        service: serviceName,
        stream: "stdout",
        line: "raw ready",
        timestamp: DateTime.toDate(DateTime.makeUnsafe("2026-05-17T12:00:00.000Z")),
      },
    ]);
  });

  test("decodes split framed Docker log bytes", async () => {
    const fake = makeFakeApi();
    const baseStream = fake.api.stream;
    (fake.api as { stream: NonNullable<DockerApiClient["stream"]> }).stream = (
      request: DockerHttpRequest,
    ) => {
      if (request.path.includes("/logs?")) {
        fake.calls.push(request);
        const frame = attachFrame(1, "2026-05-17T12:00:00.000Z split ready\n");
        return Stream.fromIterable([frame.slice(0, 5), frame.slice(5)]);
      }
      return baseStream?.(request) ?? Stream.empty;
    };

    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const plan = makePlan();

    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    const logs = await Effect.runPromise(
      provider.logs({ app: appId, service: serviceName }, { follow: false }).pipe(
        Stream.runCollect,
        Effect.map((chunks) => Array.from(chunks)),
      ),
    );

    expect(logs).toEqual([
      {
        service: serviceName,
        stream: "stdout",
        line: "split ready",
        timestamp: DateTime.toDate(DateTime.makeUnsafe("2026-05-17T12:00:00.000Z")),
      },
    ]);
  });

  test("declares the Linux Docker Engine capability matrix", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          providerLayer({
            platform: "linux",
            env: {},
            dockerApi: { info: Effect.succeed({ ID: "fixture-docker" }) },
          }),
        ),
      ),
    );

    // Live introspection without API 1.44 evidence withholds start_interval with the upgrade step.
    const { composePreservedPaths: _offlineOnly, ...liveMatrix } = linuxDockerCapabilities;
    const { composePreservedPaths, ...liveCapabilities } = provider.capabilities;
    expect(liveCapabilities).toEqual({ ...liveMatrix, serviceLogSources: false });
    expect(composePreservedPaths?.withheld?.map((entry) => entry.key)).toEqual([
      "healthcheck.start_interval",
    ]);
    expect(provider.capabilities.bindMountPerformance).not.toBe("slow");
    expect(provider.capabilities.sharedCrossAppNetwork).toBe(true);
  });

  test("runtime YAML-bypass canary: apply sends raw environment and secret labels through the HTTP API", async () => {
    // Given
    const fake = makeFakeApi();
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const plan = makePlan({
      ...makeService(),
      environment: { "com.example:role": "x", true: "yes", DB_PASSWORD: "s3cret" },
      extensions: { compose: { labels: { "dev.example.db-password": "s3cret" } } },
    });
    const parse = spyOn(Bun.YAML, "parse");
    try {
      // When
      await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
      // Then
      const create = fake.calls.find(
        (call) => call.method === "POST" && call.path.startsWith("/containers/create"),
      );
      expect(create?.body).toMatchObject({
        Env: expect.arrayContaining(["com.example:role=x", "true=yes", "DB_PASSWORD=s3cret"]),
        Labels: { "dev.example.db-password": "s3cret" },
      });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  test("creates and mounts cache volumes with storage-kind labels", async () => {
    const fake = makeFakeApi();
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const base = makeService();
    const service: ServicePlan = makeServicePlanFixture({
      ...base,
      mounts: [
        ...base.mounts,
        {
          type: "volume",
          store: "lando-cache-npm",
          target: PortablePath.make("/home/node/.npm"),
          readOnly: false,
        },
      ],
    });
    const plan = {
      ...makePlan(service),
      root: AbsolutePath.make("/canonical/creation-root"),
      identity: {
        appRoot: AbsolutePath.make("/canonical/creation-root"),
        ownerKey: appIdentityKey("owner", "/canonical/creation-root"),
      },
      stores: [{ name: "lando-cache-npm", scope: "global" as const, kind: "cache" as const, key: "npm" }],
    };

    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));

    const volumeCreate = fake.calls.find((call) => call.method === "POST" && call.path === "/volumes/create");
    expect(volumeCreate?.body).toMatchObject({
      Name: "lando-cache-npm",
      Labels: {
        "dev.lando.app": appId,
        "dev.lando.scope": "global",
        "dev.lando.storage-kind": "cache",
        "dev.lando.store": "lando-cache-npm",
        "dev.lando.volume-owner": "/.lando/global-cache",
        "dev.lando.volume-selector": `docker:@global-cache:${appIdentityKey("owner", "/.lando/global-cache")}:cache:global`,
      },
    });
    expect(
      (volumeCreate?.body as { Labels?: Readonly<Record<string, string>> } | undefined)?.Labels?.[
        "dev.lando.volume-instance"
      ],
    ).toMatch(/^[0-9a-f-]{36}$/u);
    const containerCreate = fake.calls.find(
      (call) => call.method === "POST" && call.path.startsWith("/containers/create"),
    );
    expect(
      (containerCreate?.body as { HostConfig?: { Binds?: ReadonlyArray<string> } } | undefined)?.HostConfig
        ?.Binds,
    ).toContain("lando-cache-npm:/home/node/.npm");
  });

  test("covers Windows Docker Desktop apply, inspect, exec, logs, and destroy with a fake client", async () => {
    const fake = makeFakeApi();
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            platform: "win32",
            env: {},
            dockerApi: fake.api,
          }),
        ),
      ),
    );
    const plan = makePlan(makeService({ command: "npm start", entrypoint: "docker-entrypoint.sh" }));

    expect(provider.capabilities.bindMountPerformance).toBe("slow");
    expect(provider.capabilities.sharedCrossAppNetwork).toBe(true);

    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    const inspected = await Effect.runPromise(provider.inspect({ app: appId, service: serviceName }));
    const exec = await Effect.runPromise(
      provider.exec({ app: appId, service: serviceName }, { command: ["echo", "ok"] }),
    );
    const logs = await Effect.runPromise(
      provider.logs({ app: appId, service: serviceName }, { follow: false }).pipe(
        Stream.runCollect,
        Effect.map((chunks) => Array.from(chunks)),
      ),
    );
    await Effect.runPromise(provider.bringDown({ app: appId }, { containers: "remove", volumes: true }));

    expect(inspected.status).toBe("running");
    expect(inspected.publications).toEqual({
      status: "present",
      bindings: [{ port: 31080, transport: "tcp", bindAddress: "0.0.0.0", hostPort: 32768 }],
    });
    expect(exec).toEqual({ exitCode: 0, stdout: "exec-ok\n", stderr: "" });
    expect(logs).toEqual(
      ["ready", "lando-contract-split-line", "L".repeat(20_000)].map((line) => ({
        service: serviceName,
        stream: "stdout",
        line,
        timestamp: DateTime.toDate(DateTime.makeUnsafe("2026-05-17T12:00:00.000Z")),
      })),
    );
    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Dmyapp%22%5D%7D",
      "GET /containers/lando-myapp--web/json",
      "GET /networks/lando-myapp",
      "POST /networks/create",
      "GET /networks/lando_bridge_network",
      "POST /networks/create",
      "GET /containers/lando-myapp--web/json",
      "GET /images/node%3A22-alpine/json",
      "POST /images/create?fromImage=node&tag=22-alpine",
      "GET /images/node%3A22-alpine/json",
      "POST /containers/create?name=lando-myapp--web",
      "GET /containers/lando-myapp--web-id/json",
      "PUT /containers/lando-myapp--web-id/archive?path=%2Fetc",
      "POST /networks/lando_bridge_network/connect",
      "POST /containers/lando-myapp--web/start",
      "GET /containers/lando-myapp--web/json",
      "GET /containers/lando-myapp--web/json",
      "GET /containers/lando-myapp--web/json",
      "POST /containers/lando-myapp--web/exec",
      "POST /exec/lando-myapp--web-exec/start",
      "GET /exec/lando-myapp--web-exec/json",
      "GET /containers/lando-myapp--web/logs?stdout=true&stderr=true&follow=false&timestamps=true",
      "GET /volumes",
      "GET /containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Dmyapp%22%5D%7D",
      "GET /containers/lando-myapp--web/json",
      "POST /containers/lando-myapp--web-id/stop",
      "GET /containers/lando-myapp--web-id/json",
      "DELETE /containers/lando-myapp--web-id?force=true&v=true",
      "GET /networks/lando-myapp",
      "GET /containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Dglobal%22%5D%2C%22network%22%3A%5B%22lando-myapp%22%5D%7D",
      "DELETE /networks/lando-myapp",
    ]);
  });

  test("matrix: covers every host identity via fake Docker API", async () => {
    const buildProvider = (platform: "linux" | "darwin" | "win32" | "wsl") =>
      RuntimeProvider.pipe(
        Effect.provide(makeProviderLayer({ platform, env: {}, dockerApi: makeFakeApi().api })),
      );

    const report = await Effect.runPromise(
      runProviderContractMatrix({
        providerName: "@lando/provider-docker",
        cells: [
          { platform: "linux", supported: true, factory: () => buildProvider("linux") },
          { platform: "darwin", supported: true, factory: () => buildProvider("darwin") },
          { platform: "win32", supported: true, factory: () => buildProvider("win32") },
          { platform: "wsl", supported: true, factory: () => buildProvider("wsl") },
        ],
      }),
    );

    expect(report.providerName).toBe("@lando/provider-docker");
    expect(report.results.map((r) => `${r.platform}:${r.outcome}`)).toEqual([
      "linux:passed",
      "darwin:passed",
      "win32:passed",
      "wsl:passed",
    ]);
  }, 15_000);

  test.each(["db", "web"])("retains containers and networks when %s start fails", async (failedService) => {
    const fake = makeFakeApiWithHooks({ failStartFor: new Set([`lando-myapp--${failedService}`]) });
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const plan = makeMultiServicePlan();

    const exit = await Effect.runPromiseExit(Effect.scoped(provider.apply(plan, { reconcile: false })));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(fake.existing.has("lando-myapp--db")).toBe(true);
    expect(fake.existing.has("lando-myapp--web")).toBe(failedService === "web");
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/networks/"))).toBe(
      false,
    );
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/volumes/"))).toBe(
      false,
    );
  });

  test("retains already-started services when abort signal is observed", async () => {
    const fake = makeFakeApiWithHooks({});
    const controller = new AbortController();
    fake.retentionHooks.setAbortAfterStarts(1, controller);
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const plan = makeMultiServicePlan();

    const exit = await Effect.runPromiseExit(
      Effect.scoped(provider.apply(plan, { reconcile: false, signal: controller.signal })),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(fake.existing.size).toBeGreaterThan(0);
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.includes("lando-myapp-"))).toBe(
      false,
    );
  });

  test("runs the provider start-retention contract through the Docker Engine API", async () => {
    const fake = makeFakeApiWithHooks({});
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    await Effect.runPromise(runProviderStartRetentionContract(provider, fake.retentionHooks));
  });

  test("failure errors include providerId, operation, remediation, and redacted details", async () => {
    const fake = makeFakeApiWithHooks({ failCreateFor: new Set(["lando-myapp--db"]) });
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    const plan = makeMultiServicePlan();

    const exit = await Effect.runPromiseExit(Effect.scoped(provider.apply(plan, { reconcile: true })));

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const failures = Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error));
    const startError = failures.find(
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        (error as { _tag: string })._tag === "ServiceStartError",
    ) as ServiceStartError | undefined;
    expect(startError).toBeDefined();
    if (startError === undefined) return;
    expect(startError.providerId).toBe("docker");
    expect(startError.operation).toBe("bringUp.create");
    expect(startError.service).toBe("db");
    expect(typeof startError.remediation).toBe("string");
    expect(startError.remediation).toMatch(/lando start/u);
    const details = startError.details as { status: number; body: string } | undefined;
    expect(details?.status).toBe(500);
    expect(details?.body).toContain("[redacted]");
    expect(details?.body).not.toContain("hunter2");
  });

  test("a shared-network 404 keeps generic apply remediation", async () => {
    const fake = makeFakeApiWithHooks({
      sharedNetworkConnectResponse: { status: 404, body: '{"message":"network not found"}' },
    });
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );

    const exit = await Effect.runPromiseExit(
      Effect.scoped(provider.apply(makeMultiServicePlan(), { reconcile: true })),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const startError = Array.from(
      exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error),
    ).find(
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        (error as { _tag: string })._tag === "ServiceStartError",
    ) as ServiceStartError | undefined;
    expect(startError?.operation).toBe("bringUp.network.connect");
    expect(startError?.remediation).toMatch(/lando start/u);
    expect(startError?.remediation).not.toContain("The image is not present");
  });

  test("a non-404 missing-image create failure keeps image remediation after its retry", async () => {
    const fake = makeFakeApiWithHooks({
      failCreateFor: new Set(["lando-myapp--web"]),
      createFailureResponse: { status: 500, body: '{"message":"No such image: node:22-alpine"}' },
    });
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );

    const exit = await Effect.runPromiseExit(
      Effect.scoped(provider.apply(makeMultiServicePlan(), { reconcile: true })),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const startError = Array.from(
      exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error),
    ).find(
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        (error as { _tag: string })._tag === "ServiceStartError",
    ) as ServiceStartError | undefined;
    expect(startError?.operation).toBe("bringUp.create");
    expect(startError?.remediation).toContain("The image is not present");
    expect(
      fake.calls.filter((call) => call.path === "/containers/create?name=lando-myapp--web"),
    ).toHaveLength(2);
  });

  test("surfaces the Docker API failure reason in the error message", async () => {
    const fake = makeFakeApiWithHooks({
      failStartFor: new Set(["lando-myapp--db"]),
      startFailureBody: JSON.stringify({
        message:
          "driver failed programming external connectivity: bind 0.0.0.0:80: address already in use; APP_TOKEN=hunter2",
      }),
    });
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );

    const exit = await Effect.runPromiseExit(
      Effect.scoped(provider.apply(makeMultiServicePlan(), { reconcile: true })),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    const startError = Array.from(
      exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error),
    ).find(
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        (error as { _tag: string })._tag === "ServiceStartError",
    ) as ServiceStartError | undefined;
    expect(startError).toBeDefined();
    if (startError === undefined) return;
    expect(startError.message).toContain("provider-docker container start failed with HTTP 500.");
    expect(startError.message).toContain("bind 0.0.0.0:80: address already in use");
    expect(startError.message).not.toContain("hunter2");
    expect(startError.message).toContain("APP_TOKEN=[redacted]");
  });

  test("destroy removes cache volumes only when purgeCaches is requested", async () => {
    const plan = makeMultiServicePlan({ includeStores: true });

    const fake1 = makeFakeApiWithHooks({ volumes: new Set(["myapp_db_data", "lando-cache-npm"]) });
    const provider1 = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake1.api }))),
    );
    await Effect.runPromise(Effect.scoped(provider1.apply(plan, { reconcile: true })));
    await Effect.runPromise(provider1.bringDown({ app: appId }, { containers: "remove", volumes: false }));

    expect(fake1.volumes.has("myapp_db_data")).toBe(true);
    expect(fake1.volumes.has("lando-cache-npm")).toBe(true);
    expect(fake1.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/volumes/"))).toBe(
      false,
    );

    const fake2 = makeFakeApiWithHooks({ volumes: new Set(["myapp_db_data", "lando-cache-npm"]) });
    const provider2 = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake2.api }))),
    );
    await Effect.runPromise(Effect.scoped(provider2.apply(plan, { reconcile: true })));
    await Effect.runPromise(provider2.bringDown({ app: appId }, { containers: "remove", volumes: true }));

    expect(fake2.volumes.has("myapp_db_data")).toBe(false);
    expect(fake2.volumes.has("lando-cache-npm")).toBe(true);
    expect(fake2.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/volumes/"))).toBe(
      true,
    );

    const fake3 = makeFakeApiWithHooks({ volumes: new Set(["myapp_db_data", "lando-cache-npm"]) });
    const provider3 = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake3.api }))),
    );
    await Effect.runPromise(Effect.scoped(provider3.apply(plan, { reconcile: true })));
    await Effect.runPromise(
      provider3.bringDown({ app: appId }, { containers: "remove", volumes: false, purgeCaches: true }),
    );

    expect(fake3.volumes.has("myapp_db_data")).toBe(true);
    expect(fake3.volumes.has("lando-cache-npm")).toBe(false);
  });

  test("destroy preserves a named volume owned by another app root", async () => {
    const plan = makeMultiServicePlan({ includeStores: true });
    const fake = makeFakeApiWithHooks({ volumes: new Set(["myapp_db_data"]) });
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(Effect.provide(makeProviderLayer({ platform: "linux", dockerApi: fake.api }))),
    );
    await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    fake.volumeLabels.set("myapp_db_data", { "dev.lando.volume-owner": "/tmp/another-app" });

    await Effect.runPromise(provider.bringDown({ app: appId }, { containers: "remove", volumes: true }));

    expect(fake.volumes.has("myapp_db_data")).toBe(true);
  });
});
