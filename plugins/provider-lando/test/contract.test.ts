import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
} from "@lando/container-runtime/engine-api";
import { installBuildSecretSteps } from "@lando/container-runtime/testing/build-secret-steps";
import {
  installSupervisedExecFixture,
  profileSnapshotPutResponse,
} from "@lando/container-runtime/testing/exec-supervision";
import { missingContainerStream } from "@lando/container-runtime/testing/missing-container";
import {
  createsParkHolder,
  createsUnavailableImage,
  settleContainerWait,
} from "@lando/container-runtime/testing/park-holder";
import { installSecretFileArchives } from "@lando/container-runtime/testing/secret-file-archives";
import {
  type VolumeArchiveSnapshot,
  inspectNamedVolumeBinds,
  makeVolumeArchiveFakeState,
  volumeArchiveFakeFill,
  volumeArchiveFakeReadsStdin,
  volumeArchiveFakeRefusesMount,
  volumeArchiveFakeStart,
  volumeArchiveFakeStdin,
} from "@lando/container-runtime/testing/volume-archive-fake";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { sha256Hex } from "@lando/sdk/digest";
import { ProviderUnavailableError, ServiceCopyError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, PortablePath, ServiceName, type VolumeSnapshotRef } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import {
  runProviderContract,
  runProviderContractMatrix,
  runProviderDataPlaneContract,
  runProviderStartRetentionContract,
  runProviderVolumeCreationContract,
} from "@lando/sdk/test";
import { Cause, Effect, Exit, Option, Schema, Stream } from "effect";
import { IntelMacUnsupportedError } from "../src/host-support.ts";
import { decodeNetworkCreate } from "./network-fixture.ts";
import { podmanMarkerResponse } from "./provider-fixture.ts";
import { makeProviderLayer as makeContractProviderLayer } from "./support/contract-provider-layer.ts";
import { contractTest } from "./support/contract-timeout.ts";

const makeProviderLayer = (options: Parameters<typeof makeContractProviderLayer>[0]) =>
  makeContractProviderLayer(options, { isolateRoots: true });

const textEncoder = new TextEncoder();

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

const recordNetworkCreate = (
  request: EngineHttpRequest,
  networks: Map<string, object>,
): EngineHttpResponse | undefined => {
  const body = decodeNetworkCreate(request);
  if (body === undefined) return undefined;
  networks.set(body.Name, { Id: body.Name, ...body });
  return { status: 201, body: "{}" };
};

const engineInfoResponse = (): EngineHttpResponse => ({
  status: 200,
  body: JSON.stringify({ ID: "lando-fake-engine" }),
});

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

type FakeBind = { readonly source: string; readonly target: string };

const createBodyBinds = (body: unknown): ReadonlyArray<FakeBind> => {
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
  const result: FakeBind[] = [];
  for (const bind of Array.isArray(binds) ? binds : []) {
    if (typeof bind !== "string") continue;
    const withoutOptions = bind.endsWith(":ro") || bind.endsWith(":rw") ? bind.slice(0, -3) : bind;
    const separator = withoutOptions.lastIndexOf(":");
    if (separator >= 0)
      result.push({
        source: withoutOptions.slice(0, separator),
        target: withoutOptions.slice(separator + 1),
      });
  }
  const mounts = Reflect.get(hostConfig, "Mounts");
  for (const mount of Array.isArray(mounts) ? mounts : []) {
    if (typeof mount !== "object" || mount === null || Reflect.get(mount, "Type") !== "bind") continue;
    const source = Reflect.get(mount, "Source");
    const target = Reflect.get(mount, "Target");
    if (typeof source === "string" && typeof target === "string") result.push({ source, target });
  }
  return result;
};

const archiveForBindTarget = (
  binds: ReadonlyArray<FakeBind>,
  archivePath: string,
): Uint8Array | undefined => {
  for (const { source, target } of binds) {
    if (target !== archivePath) continue;
    try {
      const payload = readFileSync(source);
      const name = target.slice(target.lastIndexOf("/") + 1) || target;
      return archiveFile(name, payload);
    } catch {
      return undefined;
    }
  }
  return undefined;
};

// A real engine can inspect an image right after pulling it; libpod pulls inspect to report its digest.
const pulledImageReference = (request: EngineHttpRequest): string | undefined =>
  request.path.startsWith("/libpod/images/pull?")
    ? (new URLSearchParams(request.path.slice(request.path.indexOf("?") + 1)).get("reference") ?? undefined)
    : undefined;

const pulledImageInspect = (
  pulled: ReadonlySet<string>,
  request: EngineHttpRequest,
): EngineHttpResponse | undefined => {
  if (
    request.method !== "GET" ||
    !request.path.startsWith("/libpod/images/") ||
    !request.path.endsWith("/json")
  )
    return undefined;
  const ref = decodeURIComponent(request.path.slice("/libpod/images/".length, -"/json".length));
  if (!pulled.has(ref)) return { status: 404, body: "" };
  return {
    status: 200,
    body: JSON.stringify({
      Os: "linux",
      Architecture: "amd64",
      RepoDigests: [`${ref.split(":")[0]}@sha256:test`],
    }),
  };
};

const makeFakeApi = (
  options: { readonly info?: unknown; readonly reclaimableVolumes?: ReadonlyArray<string> } = {},
) => {
  const networks = new Map<string, object>();
  const reclaimableVolumes = new Map(
    (options.reclaimableVolumes ?? []).map((name) => [name, { Name: name, Anonymous: true, Labels: {} }]),
  );
  const configs = new Map<string, unknown>();
  const containerIds = new Map<string, string>();
  let createGeneration = 0;
  const createdVolumes = new Map<string, unknown>();
  const running = new Set<string>();
  const existing = new Set<string>();
  const execs = new Map<string, number>();
  const containerBinds = new Map<string, ReadonlyArray<FakeBind>>();
  const calls: EngineHttpRequest[] = [];
  const pulledImages = new Set<string>();

  const api: PodmanApiClient = {
    info: Effect.succeed(options.info ?? {}),
    ping: Effect.succeed(undefined),
    request: (request) =>
      Effect.sync((): EngineHttpResponse => {
        calls.push(request);

        if (request.method === "GET" && request.path === "/volumes/lando-storage-identity-v1") {
          return podmanMarkerResponse();
        }
        if (request.method === "GET" && request.path.startsWith("/libpod/volumes/json?")) {
          return { status: 200, body: JSON.stringify([...reclaimableVolumes.values()]) };
        }
        if (
          request.method === "GET" &&
          request.path.startsWith("/libpod/volumes/") &&
          request.path.endsWith("/json")
        ) {
          const name = decodeURIComponent(request.path.slice("/libpod/volumes/".length, -"/json".length));
          const volume = reclaimableVolumes.get(name);
          return { status: volume === undefined ? 404 : 200, body: JSON.stringify(volume ?? {}) };
        }
        if (request.method === "DELETE" && request.path.startsWith("/libpod/volumes/")) {
          const name = decodeURIComponent(request.path.slice("/libpod/volumes/".length));
          return { status: reclaimableVolumes.delete(name) ? 204 : 404, body: "" };
        }
        const image = pulledImageInspect(pulledImages, request);
        if (image !== undefined) return image;
        if (request.path === "/info" && request.method === "GET") return engineInfoResponse();
        if (request.path === "/volumes")
          return { status: 200, body: JSON.stringify({ Volumes: [...createdVolumes.values()] }) };
        if (request.path === "/volumes/create") {
          const body = Schema.decodeUnknownSync(
            Schema.Struct({ Name: Schema.String, Labels: Schema.Record(Schema.String, Schema.String) }),
          )(request.body);
          if (createdVolumes.has(body.Name)) return { status: 409, body: "{}" };
          createdVolumes.set(body.Name, body);
          return { status: 201, body: JSON.stringify(body) };
        }

        if (request.path.startsWith("/volumes/")) {
          const name = decodeURIComponent(request.path.slice("/volumes/".length).split("?")[0] ?? "");
          if (request.method === "DELETE")
            return { status: createdVolumes.delete(name) ? 204 : 404, body: "" };
          const volume = createdVolumes.get(name);
          return { status: volume === undefined ? 404 : 200, body: JSON.stringify(volume ?? {}) };
        }

        const createdNetwork = recordNetworkCreate(request, networks);
        if (createdNetwork !== undefined) return createdNetwork;
        if (request.method === "GET" && request.path.startsWith("/networks?"))
          return { status: 200, body: JSON.stringify([...networks.values()]) };
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const observed = networks.get(decodeURIComponent(request.path.slice("/networks/".length)));
          return { status: observed === undefined ? 404 : 200, body: JSON.stringify(observed ?? {}) };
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
        if (request.path.startsWith("/libpod/containers/") && request.path.endsWith("/wait")) {
          return { status: 200, body: "0" };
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
        if (request.path.endsWith("/json")) {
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
            }),
          };
        }

        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return {
            status: 200,
            body: JSON.stringify(
              Array.from(existing).map((name) => ({
                Id: containerIds.get(name) ?? `${name}-id`,
                Names: [`/${name}`],
                Mounts: inspectNamedVolumeBinds(configs.get(name), createdVolumes),
                State: running.has(name) ? "running" : "exited",
                Labels: Schema.decodeUnknownSync(
                  Schema.Struct({ Labels: Schema.Record(Schema.String, Schema.String) }),
                )(configs.get(name)).Labels,
              })),
            ),
          };
        }
        if (request.method === "DELETE" && request.path.startsWith("/images/")) {
          return { status: 404, body: JSON.stringify({ message: "No such image" }) };
        }
        if (request.method === "GET" && request.path.startsWith("/images/json?"))
          return { status: 200, body: "[]" };
        return {
          status: 500,
          body: JSON.stringify({ error: `unhandled ${request.method} ${request.path}` }),
        };
      }).pipe(Effect.tap(() => settleContainerWait(request.path, { configs, running }))),
    stream: (request) => {
      calls.push(request);
      const pulled = pulledImageReference(request);
      if (pulled !== undefined) pulledImages.add(pulled);
      if (request.path.startsWith("/exec/") && request.path.endsWith("/start")) {
        return Stream.fromIterable([attachFrame(1, "exec-ok\n")]);
      }
      if (request.path.includes("/logs?")) {
        const name = decodeURIComponent(
          request.path.slice("/containers/".length, request.path.indexOf("/logs?")),
        ).replace(/-id$/u, "");
        if (!existing.has(name)) return missingContainerStream("lando", request, name);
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
  installBuildSecretSteps(api);
  return { api, calls, reclaimableVolumes };
};

const makeFakeApiWithHooks = () => {
  const networks = new Map<string, object>();
  const configs = new Map<string, unknown>();
  const createdVolumes = new Map<string, unknown>();
  const running = new Set<string>();
  const existing = new Set<string>();
  const containerIds = new Map<string, string>();
  const idToName = new Map<string, string>();
  let createGeneration = 0;
  const calls: EngineHttpRequest[] = [];
  const failStartFor = new Set<string>();
  const refusedStarts = new Set<string>();
  let abortAfterStarts = 0;
  let abortController: AbortController | undefined;
  let successfulStarts = 0;

  const resolveContainerName = (key: string): string => {
    if (existing.has(key)) return key;
    return idToName.get(key) ?? key.replace(/-id$/u, "");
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
    hasVolume: (volumeName: string) => createdVolumes.has(volumeName),
  };

  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.succeed(undefined),
    request: (request) =>
      Effect.sync((): EngineHttpResponse => {
        calls.push(request);
        if (request.method === "GET" && request.path === "/volumes/lando-storage-identity-v1") {
          return podmanMarkerResponse();
        }
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        if (request.path === "/info" && request.method === "GET") return engineInfoResponse();
        if (request.path === "/volumes")
          return { status: 200, body: JSON.stringify({ Volumes: [...createdVolumes.values()] }) };
        if (request.path === "/volumes/create") {
          const body = Schema.decodeUnknownSync(
            Schema.Struct({ Name: Schema.String, Labels: Schema.Record(Schema.String, Schema.String) }),
          )(request.body);
          if (createdVolumes.has(body.Name)) return { status: 409, body: "{}" };
          createdVolumes.set(body.Name, body);
          return { status: 201, body: JSON.stringify(body) };
        }
        if (request.path.startsWith("/volumes/")) {
          const name = decodeURIComponent(request.path.slice("/volumes/".length).split("?")[0] ?? "");
          if (request.method === "DELETE")
            return { status: createdVolumes.delete(name) ? 204 : 404, body: "" };
          const volume = createdVolumes.get(name);
          return { status: volume === undefined ? 404 : 200, body: JSON.stringify(volume ?? {}) };
        }
        const createdNetwork = recordNetworkCreate(request, networks);
        if (createdNetwork !== undefined) return createdNetwork;
        if (request.method === "GET" && request.path.startsWith("/networks?"))
          return { status: 200, body: JSON.stringify([...networks.values()]) };
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const observed = networks.get(decodeURIComponent(request.path.slice("/networks/".length)));
          return { status: observed === undefined ? 404 : 200, body: JSON.stringify(observed ?? {}) };
        }
        if (request.path.startsWith("/networks/") && request.method === "DELETE") {
          networks.delete(decodeURIComponent(request.path.slice("/networks/".length)));
          return { status: 204, body: "" };
        }
        if (request.path.startsWith("/containers/create")) {
          const name = new URLSearchParams(request.path.slice(request.path.indexOf("?") + 1)).get("name");
          if (name !== null && name.length > 0) {
            if (existing.has(name)) return { status: 409, body: "already exists" };
            createGeneration += 1;
            const id = `${name}-g${createGeneration}`;
            existing.add(name);
            configs.set(name, request.body);
            containerIds.set(name, id);
            idToName.set(id, name);
            return { status: 201, body: JSON.stringify({ Id: id }) };
          }
        }
        const archive = profileSnapshotPutResponse(request, containerIds);
        if (archive !== undefined) return archive;
        if (request.path.endsWith("/start")) {
          const name = resolveContainerName(
            decodeURIComponent(request.path.slice("/containers/".length, -"/start".length)),
          );
          if (failStartFor.has(name)) {
            refusedStarts.add(name);
            return { status: 500, body: `forced start failure for ${name}` };
          }
          if (running.has(name)) return { status: 304, body: "" };
          existing.add(name);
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
        if (request.path.endsWith("/json") && request.path.startsWith("/containers/")) {
          const name = resolveContainerName(
            decodeURIComponent(request.path.slice("/containers/".length, -"/json".length)),
          );
          if (!existing.has(name)) return { status: 404, body: "" };
          return {
            status: 200,
            body: JSON.stringify({
              Id: containerIds.get(name) ?? `${name}-id`,
              Config: configs.get(name),
              State: { Running: running.has(name), Status: running.has(name) ? "running" : "stopped" },
            }),
          };
        }
        if (request.method === "GET" && request.path.includes("/images/") && request.path.endsWith("/json")) {
          return {
            status: 200,
            body: JSON.stringify({
              Os: "linux",
              Architecture: "amd64",
              RepoDigests: ["img@sha256:test"],
            }),
          };
        }
        if (request.method === "DELETE" && request.path.startsWith("/images/")) {
          return { status: 404, body: JSON.stringify({ message: "No such image" }) };
        }
        if (request.method === "GET" && request.path.startsWith("/images/json?"))
          return { status: 200, body: "[]" };
        return {
          status: 500,
          body: JSON.stringify({ error: `unhandled ${request.method} ${request.path}` }),
        };
      }),
    stream: (request) => {
      calls.push(request);
      return Stream.empty;
    },
  };

  installSupervisedExecFixture(api);
  return { api, calls, existing, running, createdVolumes, retentionHooks };
};

const appId = AppId.make("myapp");
const serviceName = ServiceName.make("web");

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
  const calls: EngineHttpRequest[] = [];
  const containers = new Map<
    string,
    {
      readonly body: unknown;
      stdout: Uint8Array;
      exitCode: number;
      readonly started: Pick<PromiseWithResolvers<void>, "promise" | "resolve">;
      readonly stdinDone?: { readonly promise: Promise<void>; readonly resolve: () => void };
    }
  >();
  const volumes = new Map<string, Uint8Array>();
  const volumeLabels = new Map<string, Readonly<Record<string, string>>>();
  const snapshots = new Map<
    string,
    VolumeArchiveSnapshot & { readonly tag: string; readonly labels: Readonly<Record<string, string>> }
  >();
  const volumeArchive = makeVolumeArchiveFakeState(volumes, snapshots);
  const serviceFiles = new Map<string, Uint8Array>();
  const artifacts = new Map<string, Uint8Array>();
  let artifactCount = 0;
  let snapshotCount = 0;

  const api: PodmanApiClient = {
    info: Effect.succeed({ host: { hostname: "snapshot-engine" }, store: { graphRoot: "/storage" } }),
    ping: Effect.succeed(undefined),
    request: (request) =>
      Effect.promise(async (): Promise<EngineHttpResponse> => {
        calls.push(request);
        if (request.method === "GET" && request.path === "/volumes/lando-storage-identity-v1") {
          return podmanMarkerResponse();
        }
        if (request.path === "/info" && request.method === "GET") return engineInfoResponse();
        if (request.path === "/libpod/images/json?all=true" && request.method === "GET")
          return {
            status: 200,
            body: JSON.stringify([...snapshots].map(([Id, image]) => ({ Id, RepoTags: [image.tag] }))),
          };
        // Pinned data-plane helpers are already cached locally; inspect reports the digest they name.
        if (
          request.method === "GET" &&
          request.path.startsWith("/libpod/images/") &&
          request.path.endsWith("/json")
        ) {
          const ref = decodeURIComponent(request.path.slice("/libpod/images/".length, -"/json".length));
          if (snapshots.has(ref)) return { status: 200, body: JSON.stringify({ Id: ref }) };
          const at = ref.lastIndexOf("@");
          if (at === -1) return { status: 404, body: "" };
          const name = ref.slice(0, at).replace(/:[^/:]+$/, "");
          return { status: 200, body: JSON.stringify({ RepoDigests: [`${name}${ref.slice(at)}`] }) };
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
            started: Promise.withResolvers<void>(),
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
          const volume = body?.HostConfig?.Binds?.[0]?.split(":")[0];
          const command = body?.Cmd?.join(" ");
          if (container !== undefined && volume !== undefined && command === "sh -c cat /data/payload")
            container.stdout = volumes.get(volume) ?? new Uint8Array();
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
          container?.started.resolve();
          return { status: 204, body: "" };
        }
        if (request.path.startsWith("/containers/") && request.path.endsWith("/wait")) {
          const name = decodeURIComponent(request.path.slice("/containers/".length, -"/wait".length));
          await containers.get(name)?.stdinDone?.promise;
          return { status: 200, body: JSON.stringify({ StatusCode: 0 }) };
        }
        if (request.path.startsWith("/containers/") && request.path.endsWith("/json"))
          return { status: 200, body: JSON.stringify({ State: { ExitCode: 0 } }) };
        if (
          request.path.startsWith("/containers/") &&
          request.path.endsWith("?force=true&v=true") &&
          request.method === "DELETE"
        )
          return { status: 204, body: "" };
        if (request.path.startsWith("/commit?") && request.method === "POST") {
          snapshotCount += 1;
          const params = new URLSearchParams(request.path.slice(request.path.indexOf("?") + 1));
          const container = containers.get(params.get("container") ?? "");
          const body = container?.body as { HostConfig?: { Binds?: ReadonlyArray<string> } } | undefined;
          const volume = body?.HostConfig?.Binds?.[0]?.split(":")[0];
          const repo = params.get("repo") ?? "localhost/lando-volume-snapshot";
          const tag = params.get("tag") ?? `native-${snapshotCount}`;
          const { Labels: labels } = Schema.decodeUnknownSync(
            Schema.Struct({ Labels: Schema.Record(Schema.String, Schema.String) }),
          )(request.body);
          const id = sha256Hex(JSON.stringify({ labels, snapshotCount }));
          snapshots.set(id, {
            tag: `${repo}:${tag}`,
            labels,
            files: new Uint8Array(volumes.get(volume ?? "") ?? new Uint8Array()),
            archives: new Uint8Array(volumeArchive.archives.get(volume ?? "") ?? new Uint8Array()),
          });
          return { status: 201, body: JSON.stringify({ Id: id }) };
        }
        if (
          request.path.startsWith("/images/") &&
          request.path.endsWith("/json") &&
          request.method === "GET"
        ) {
          const ref = decodeURIComponent(request.path.slice("/images/".length, -"/json".length));
          const match = [...snapshots].find(
            ([id, image]) => id === ref || `sha256:${id}` === ref || image.tag === ref,
          );
          if (!match) return { status: 404, body: "{}" };
          const [id, payload] = match;
          return {
            status: 200,
            body: JSON.stringify({
              Id: `sha256:${id}`,
              RepoTags: [payload.tag],
              Config: { Labels: payload.labels },
              Size: payload.files.byteLength + payload.archives.byteLength,
            }),
          };
        }
        if (request.path.startsWith("/images/") && request.method === "DELETE") {
          const ref = decodeURIComponent(request.path.slice("/images/".length).split("?")[0] ?? "");
          return { status: snapshots.delete(ref) ? 204 : 404, body: "" };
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
        if (request.path === "/volumes" && request.method === "GET")
          return {
            status: 200,
            body: JSON.stringify({
              Volumes: Array.from(volumes.keys()).map((Name) => ({
                Name,
                Labels: volumeLabels.get(Name) ?? {},
              })),
            }),
          };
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
        if (request.method === "GET" && request.path.startsWith("/images/json?"))
          return { status: 200, body: "[]" };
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
            await container?.started.promise;
            return Stream.make(attachBytesFrame(1, container?.stdout ?? new Uint8Array()));
          }),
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

// The whole suite takes up to 4 seconds on Intel Mac runners, too close to the default 5.
const slowHostTimeoutMs = 20_000;

describe("provider-lando RuntimeProvider contract", () => {
  test("fake archives resolve both bind forms and exclude volumes and unrelated targets", () => {
    const source = import.meta.filename;
    const binds = createBodyBinds(
      JSON.stringify({
        HostConfig: {
          Binds: [`${source}:/etc/short.ini:ro`, "C:\\config\\php.ini:/etc/windows.ini:ro"],
          Mounts: [
            {
              Type: "bind",
              Source: source,
              Target: "/etc/strict.ini",
              ReadOnly: true,
              BindOptions: { CreateMountpoint: false },
            },
            { Type: "volume", Source: source, Target: "/etc/volume.ini" },
          ],
        },
      }),
    );
    expect(binds).toEqual([
      { source, target: "/etc/short.ini" },
      { source: "C:\\config\\php.ini", target: "/etc/windows.ini" },
      { source, target: "/etc/strict.ini" },
    ]);
    for (const filename of ["short.ini", "strict.ini"])
      expect(archiveForBindTarget(binds, `/etc/${filename}`)).toEqual(
        archiveFile(filename, readFileSync(source)),
      );
    expect(archiveForBindTarget(binds, "/etc/volume.ini")).toBeUndefined();
    expect(archiveForBindTarget(binds, "/elsewhere/strict.ini")).toBeUndefined();
  });

  contractTest(
    "passes the SDK provider contract suite",
    async ({ runContract }) => {
      const fake = makeFakeApi();
      const provider = await runContract(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              platform: "linux",
              podmanApi: fake.api,
              socketPath: "/tmp/lando-contract-podman.sock",
            }),
          ),
          Effect.withSpan("construct fake Lando provider"),
        ),
      );

      await runContract(runProviderContract(provider).pipe(Effect.withSpan("SDK provider contract")));
      await runContract(
        runProviderVolumeCreationContract(
          provider,
          () =>
            fake.calls.filter(
              (call) => call.method === "POST" && /\/containers\/[^/]+\/start$/u.test(call.path),
            ).length,
        ).pipe(Effect.withSpan("volume creation contract")),
      );
      expect(fake.calls.some((call) => call.path === "/networks/create")).toBe(true);
      expect(fake.calls.some((call) => /^\/networks\/lando-contract-[0-9a-f]{8}$/u.test(call.path))).toBe(
        true,
      );
    },
    slowHostTimeoutMs,
  );

  contractTest(
    "passes the SDK provider contract on a verified managed Linux socket",
    async ({ runContract }) => {
      const base = await mkdtemp(join(tmpdir(), "lando-contract-managed-"));
      try {
        const storageDir = join(base, "runtime", "storage");
        await mkdir(storageDir, { recursive: true });
        const graphRoot = await realpath(storageDir);
        const fake = makeFakeApi({
          info: { host: { hostname: "linux-host" }, store: { graphRoot } },
          reclaimableVolumes: ["contract-reclaim-approved", "contract-reclaim-retained"],
        });
        const provider = await runContract(
          RuntimeProvider.pipe(
            Effect.provide(
              makeProviderLayer({
                sanitizeAppliedPlan: stripHostProxyRunLando,
                platform: "linux",
                // The contract models a set-up Linux host whatever OS runs the test.
                providerSocketPath: "/unused/podman.sock",
                rootlessProbes: {
                  probe: () => ({
                    subidConfigured: true,
                    subidRangeSufficient: true,
                    subidRangesDisjoint: true,
                    hasUidmapTools: true,
                    cgroupsV2Delegated: true,
                    xdgRuntimeDir: { base: "/unused", privateRuntimeDir: "/unused/lando", rejected: [] },
                  }),
                },
                runtimeStorageDir: storageDir,
                podmanApi: fake.api,
              }),
            ),
            Effect.withSpan("construct fake Lando provider"),
          ),
        );
        expect(provider.capabilities.privateStorageReclaim).toBe(true);
        expect(provider.inspectReclaimableStorage).toBeDefined();
        expect(provider.removeReclaimableStorage).toBeDefined();
        await runContract(
          runProviderContract(provider, undefined, { privateStorageReclaim: "verified" }).pipe(
            Effect.withSpan("verified managed socket contract"),
          ),
        );
        expect([...fake.reclaimableVolumes.keys()]).toEqual(["contract-reclaim-retained"]);
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    },
  );

  contractTest(
    "runs the provider start-retention contract through the managed Podman API",
    async ({ runContract }) => {
      const fake = makeFakeApiWithHooks();
      const provider = await runContract(
        RuntimeProvider.pipe(
          Effect.provide(
            makeProviderLayer({
              sanitizeAppliedPlan: stripHostProxyRunLando,
              platform: "linux",
              podmanApi: fake.api,
            }),
          ),
          Effect.withSpan("construct fake Lando provider"),
        ),
      );
      await runContract(
        runProviderStartRetentionContract(provider, fake.retentionHooks).pipe(
          Effect.withSpan("start-retention contract"),
        ),
      );
    },
  );

  test("lists volumes through the Podman API", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            sanitizeAppliedPlan: stripHostProxyRunLando,
            platform: "linux",
            podmanApi: makeDataPlaneFakeApi().api,
          }),
        ),
      ),
    );

    const volumes = await Effect.runPromise(provider.listVolumes({ app: appId }));

    expect(volumes).toEqual([]);
  });

  test("runs the provider data-plane contract through the managed Podman API", async () => {
    const fake = makeDataPlaneFakeApi();
    const probes: { ref: VolumeSnapshotRef; outcome: string }[] = [];
    await Effect.runPromise(
      runProviderDataPlaneContract({
        providerName: "lando",
        factory: () =>
          RuntimeProvider.pipe(
            Effect.provide(
              makeProviderLayer({
                sanitizeAppliedPlan: stripHostProxyRunLando,
                platform: "linux",
                podmanApi: fake.api,
                providerSocketPath: "/test/managed.sock",
              }),
            ),
            Effect.map((provider) => {
              const inspect = provider.inspectVolumeSnapshot;
              if (!inspect) throw new Error("Missing managed snapshot inspector");
              return RuntimeProvider.of({
                ...provider,
                inspectVolumeSnapshot: (ref) =>
                  inspect.call(provider, ref).pipe(
                    Effect.onExit((exit) =>
                      Effect.sync(() => {
                        probes.push({ ref, outcome: Exit.isSuccess(exit) ? exit.value.status : "refused" });
                      }),
                    ),
                  ),
              });
            }),
          ),
        observations: {
          usedNativeVolumeSnapshot: () =>
            fake.calls.some((call) => call.method === "POST" && call.path.startsWith("/commit?")),
          usedNativeServiceFileCopy: () =>
            fake.calls.some(
              (call) => call.path.startsWith("/containers/") && call.path.includes("/archive?"),
            ),
        },
      }),
    );
    const original = probes[0]?.ref;
    if (!original?.engine) throw new Error("Missing bound snapshot inspection");
    const results = probes.map(({ ref, outcome }) => {
      if (outcome !== "refused") return outcome;
      if (ref.engine?.fingerprint !== original.engine?.fingerprint) return "foreign engine";
      if (ref.digest !== original.digest) return "stale digest";
      if (ref.sizeBytes !== original.sizeBytes) return "stale size";
      return "unexpected refusal";
    });
    expect(results).toEqual([
      "present",
      "foreign engine",
      "stale digest",
      "stale size",
      "absent",
      "foreign engine",
    ]);
  });

  test("emits ServiceCopyError for copyToService failures", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            sanitizeAppliedPlan: stripHostProxyRunLando,
            platform: "linux",
            podmanApi: makeDataPlaneFakeApi({ failCopyTo: true }).api,
          }),
        ),
      ),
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
        expect(error.providerId).toBe("lando");
      }
    }
  });

  test("matrix: covers every host identity via fake Podman API", async () => {
    const buildProvider = (platform: "linux" | "darwin" | "win32" | "wsl", arch?: string) =>
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            sanitizeAppliedPlan: stripHostProxyRunLando,
            podmanApi: makeFakeApi().api,
            platform,
            ...(arch === undefined ? {} : { arch }),
          }),
        ),
      );

    const report = await Effect.runPromise(
      runProviderContractMatrix({
        providerName: "@lando/provider-lando",
        cells: [
          { platform: "linux", supported: true, factory: () => buildProvider("linux") },
          { platform: "darwin", supported: true, factory: () => buildProvider("darwin", "arm64") },
          { platform: "win32", supported: true, factory: () => buildProvider("win32") },
          { platform: "wsl", supported: true, factory: () => buildProvider("wsl") },
        ],
      }),
    );

    expect(report.providerName).toBe("@lando/provider-lando");
    expect(report.results.map((r) => `${r.platform}:${r.outcome}`)).toEqual([
      "linux:passed",
      "darwin:passed",
      "win32:passed",
      "wsl:passed",
    ]);
  }, 15_000);

  test("matrix: darwin/x64 fail-closes getStatus and setup while remaining available", async () => {
    const provider = await Effect.runPromise(
      RuntimeProvider.pipe(
        Effect.provide(
          makeProviderLayer({
            sanitizeAppliedPlan: stripHostProxyRunLando,
            podmanApi: makeFakeApi().api,
            platform: "darwin",
            arch: "x64",
          }),
        ),
      ),
    );

    expect(await Effect.runPromise(provider.isAvailable)).toBe(true);

    const statusExit = await Effect.runPromiseExit(provider.getStatus);
    expect(Exit.isFailure(statusExit)).toBe(true);
    if (Exit.isFailure(statusExit)) {
      const failure = Cause.findErrorOption(statusExit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(IntelMacUnsupportedError);
        expect(failure.value).toBeInstanceOf(ProviderUnavailableError);
        if (failure.value instanceof ProviderUnavailableError) {
          expect(failure.value.remediation).toContain("lando setup --provider=docker");
        }
      }
    }
    const setupExit = await Effect.runPromiseExit(provider.setup({ force: false }).pipe(Effect.scoped));
    expect(Exit.isFailure(setupExit)).toBe(true);
    if (Exit.isFailure(setupExit)) {
      const failure = Cause.findErrorOption(setupExit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(IntelMacUnsupportedError);
      }
    }
  });
});
