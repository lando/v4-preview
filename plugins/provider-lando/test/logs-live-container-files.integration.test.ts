import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { resolveContainerHelper } from "@lando/container-runtime/container-helper/assets";
import type { EngineHttpResponse } from "@lando/container-runtime/engine-api";
import { type LiveDataRoot, withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makePodmanApiClient } from "@lando/provider-lando";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LogSource,
  type LogSource as LogSourceType,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import type { LogChunk, RuntimeProviderShape } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Schema, Stream } from "effect";
import { makeRuntimeProvider } from "./provider-fixture.ts";

const liveSocket = resolveLiveProviderSocket();
const helperPath = (arch: "x64" | "arm64") =>
  resolve(
    process.env.LANDO_CONTAINER_HELPER_DIR ?? resolve(import.meta.dir, "../../../core/container-helper/dist"),
    `linux-${arch}`,
    "lando-container-helper",
  );
const helperArch = process.arch === "arm64" ? "arm64" : "x64";
const helperAvailable = await Bun.file(helperPath(helperArch)).exists();
const skipReason =
  liveSocket === undefined
    ? "no live provider socket"
    : !helperAvailable
      ? `helper absent at ${helperPath(helperArch)}; build it or set LANDO_CONTAINER_HELPER_DIR`
      : undefined;
const providerId = ProviderId.make("lando");
const serviceName = ServiceName.make("node");

const source = (input: {
  readonly id: string;
  readonly path: string;
  readonly stream: "stdout" | "stderr";
  readonly timestamps?: boolean;
}): LogSourceType =>
  Schema.decodeUnknownSync(LogSource)({
    id: input.id,
    path: input.path,
    stream: input.stream,
    strategy: "follow",
    required: false,
    ...(input.timestamps === undefined ? {} : { timestamps: input.timestamps }),
  });

const sources = {
  main: source({ id: "main", path: "/tmp/lando-live/main.log", stream: "stderr" }),
  missing: source({ id: "missing", path: "/tmp/lando-live/missing.log", stream: "stdout" }),
  tail: source({ id: "tail", path: "/tmp/lando-live/tail.log", stream: "stdout" }),
  since: source({ id: "since", path: "/tmp/lando-live/since.log", stream: "stdout", timestamps: true }),
  copytruncate: source({ id: "copytruncate", path: "/tmp/lando-live/copytruncate.log", stream: "stderr" }),
  rotate: source({ id: "rotate", path: "/tmp/lando-live/rotate.log", stream: "stdout" }),
  utf8: source({ id: "utf8", path: "/tmp/lando-live/utf8.log", stream: "stdout" }),
  partial: source({ id: "partial", path: "/tmp/lando-live/partial.log", stream: "stderr" }),
  binary: source({ id: "binary", path: "/tmp/lando-live/binary.log", stream: "stderr" }),
} as const;

const service = (appRoot: string): ServicePlan =>
  makeServicePlanFixture({
    name: serviceName,
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "node:22" },
    command: [
      "node",
      "-e",
      "require('node:fs').mkdirSync('/tmp/lando-live', { recursive: true }); console.log('live-console-ready'); setInterval(() => {}, 1000)",
    ],
    mounts: [
      {
        type: "bind",
        role: "app",
        source: AbsolutePath.make(appRoot),
        target: PortablePath.make("/app"),
        readOnly: false,
        excludes: [],
        includes: [],
        realization: "passthrough",
      },
    ],
    logSources: Object.values(sources),
  });

const makePlan = (root: LiveDataRoot): AppPlan => {
  const slug = root.uniqueName("livefilelogsapp");
  const node = service(root.appRoot);
  return makeExecutableAppPlanFixture({
    id: AppId.make(slug),
    name: "File Logs App",
    slug,
    root: root.appRoot,
    identity: root.identityFor(),
    networking: root.networkingFor(slug, [node.name]),
    provider: providerId,
    services: { [node.name]: node },
    primaryService: undefined,
  });
};

const collect = (stream: Stream.Stream<LogChunk, unknown>): Promise<ReadonlyArray<LogChunk>> =>
  Effect.runPromise(Stream.runCollect(stream).pipe(Effect.map((chunks) => [...chunks])));

const collectStage = (
  label: string,
  stream: Stream.Stream<LogChunk, unknown>,
): Promise<ReadonlyArray<LogChunk>> => withTimeout(label, collect(stream));

const withTimeout = async <T>(label: string, promise: Promise<T>, millis = 15_000): Promise<T> => {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`${label} timed out after ${millis}ms`)), millis);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
};

const execOk = async (provider: RuntimeProviderShape, plan: AppPlan, script: string): Promise<string> => {
  const result = await Effect.runPromise(
    provider.exec(
      { app: plan.id, service: serviceName, plan },
      { command: ["node", "-e", script], stdin: "ignore" },
    ),
  );
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout;
};

const execShellOk = async (
  provider: RuntimeProviderShape,
  plan: AppPlan,
  command: string,
): Promise<string> => {
  const result = await Effect.runPromise(
    provider.exec(
      { app: plan.id, service: serviceName, plan },
      { command: ["sh", "-c", command], stdin: "ignore" },
    ),
  );
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout;
};

const fileLogs = (
  provider: RuntimeProviderShape,
  plan: AppPlan,
  selected: LogSourceType,
  options: { readonly follow?: boolean; readonly tail?: number; readonly since?: string } = {},
): Stream.Stream<LogChunk, unknown> =>
  provider.logs(
    { app: plan.id, service: serviceName, plan },
    { follow: options.follow ?? false, sources: [selected], source: selected.id, ...options },
  );

const realContainerHelper = (target: { readonly os: "linux"; readonly arch: "x64" | "arm64" }) =>
  resolveContainerHelper(target, { standalone: false });

const alpineServiceName = ServiceName.make("alpine");
const alpineSource = source({ id: "applog", path: "/tmp/lando-live/app.log", stream: "stdout" });

/** Alpine ships musl and no C++ runtime, so only a static helper can read its files. */
const makeAlpinePlan = (root: LiveDataRoot): AppPlan => {
  const slug = root.uniqueName("livealpinelogsapp");
  const base = service(root.appRoot);
  const alpine: ServicePlan = makeServicePlanFixture({
    ...base,
    name: alpineServiceName,
    type: "compose",
    artifact: { kind: "ref", ref: "alpine:3.20" },
    command: ["sh", "-c", "mkdir -p /tmp/lando-live && echo alpine-ready && exec sleep infinity"],
    logSources: [alpineSource],
  });
  return makeExecutableAppPlanFixture({
    id: AppId.make(slug),
    name: "Alpine File Logs App",
    slug,
    root: root.appRoot,
    identity: root.identityFor(),
    networking: root.networkingFor(slug, [alpine.name]),
    provider: providerId,
    services: { [alpine.name]: alpine },
    primaryService: undefined,
  });
};

const alpineShell = async (
  provider: RuntimeProviderShape,
  plan: AppPlan,
  command: string,
): Promise<string> => {
  const result = await Effect.runPromise(
    provider.exec(
      { app: plan.id, service: alpineServiceName, plan },
      { command: ["sh", "-c", command], stdin: "ignore" },
    ),
  );
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout;
};

describe("provider-lando live container-file logs", () => {
  test("resolves the real helper executable path without depending on core", () => {
    const directory =
      process.env.LANDO_CONTAINER_HELPER_DIR ?? join(import.meta.dir, "../../../core/container-helper/dist");
    expect(helperPath(helperArch)).toBe(resolve(directory, `linux-${helperArch}/lando-container-helper`));
  });
  test.skipIf(skipReason !== undefined)(
    `uses a real static helper against container files${skipReason === undefined ? "" : ` (skipped: ${skipReason})`}`,
    async () => {
      const socketPath = liveSocket?.socketPath;
      expect(socketPath).toBeTruthy();
      const api = makePodmanApiClient(socketPath ?? "");
      let containerName = "";
      await withLiveDataRoot({ api, prefix: "lando-live-file-logs-app-" }, async (root) => {
        const plan = makePlan(root);
        containerName = landoServiceContainerName(plan.slug, serviceName);
        const provider = await Effect.runPromise(
          makeRuntimeProvider({
            sanitizeAppliedPlan: stripHostProxyRunLando,
            platform: "linux",
            socketPath: socketPath ?? "",
            resolveContainerHelper: realContainerHelper,
          }),
        );

        expect(provider.capabilities.serviceLogSources).toBe(true);

        await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: false })));
        await execOk(
          provider,
          plan,
          `const fs = require('node:fs');
           fs.mkdirSync('/tmp/lando-live', { recursive: true });
           fs.writeFileSync('${sources.main.path}', 'finite-one\\nfinite-two\\n');
           fs.writeFileSync('${sources.tail.path}', 'tail-old\\ntail-new\\n');
           fs.writeFileSync('${sources.since.path}', '2026-05-14T00:00:00Z too-old\\n2026-05-14T00:00:02Z new-enough\\n');
           fs.writeFileSync('${sources.copytruncate.path}', '');
           fs.writeFileSync('${sources.rotate.path}', '');
           fs.writeFileSync('${sources.utf8.path}', '');
           fs.writeFileSync('${sources.partial.path}', 'partial-final');
           fs.writeFileSync('${sources.binary.path}', Buffer.concat([Buffer.from('binary-start-'), Buffer.alloc(70000, 0xff), Buffer.from('\\n')]));`,
        );

        const finite = await collectStage("finite main snapshot", fileLogs(provider, plan, sources.main));
        expect(finite.map((chunk) => [chunk.source, chunk.stream, chunk.line])).toEqual([
          [sources.main.id, "stderr", "finite-one"],
          [sources.main.id, "stderr", "finite-two"],
        ]);

        const missing = await collectStage(
          "finite missing optional",
          fileLogs(provider, plan, sources.missing),
        );
        expect(missing).toEqual([]);

        const tail = await collectStage(
          "finite tail source",
          fileLogs(provider, plan, sources.tail, { tail: 1 }),
        );
        expect(tail.map((chunk) => chunk.line)).toEqual(["tail-new"]);

        const since = await collectStage(
          "finite timestamped since source",
          fileLogs(provider, plan, sources.since, { since: "1778716801" }),
        );
        expect(since.map((chunk) => [chunk.line, chunk.timestamp?.toISOString()])).toEqual([
          ["new-enough", "2026-05-14T00:00:02.000Z"],
        ]);

        const copytruncatePromise = withTimeout(
          "copytruncate follow",
          collect(fileLogs(provider, plan, sources.copytruncate, { follow: true }).pipe(Stream.take(1))),
        );
        await execOk(
          provider,
          plan,
          `const fs = require('node:fs'); fs.truncateSync('${sources.copytruncate.path}', 0); fs.appendFileSync('${sources.copytruncate.path}', 'copytruncate-after\\n');`,
        );
        expect((await copytruncatePromise).map((chunk) => [chunk.source, chunk.stream, chunk.line])).toEqual([
          [sources.copytruncate.id, "stderr", "copytruncate-after"],
        ]);

        await execOk(
          provider,
          plan,
          `const fs = require('node:fs'); fs.appendFileSync('${sources.rotate.path}', 'old-inode-ready\\n');`,
        );
        let markRotateReady: (() => void) | undefined;
        const rotateReady = withTimeout(
          "rename-create rotation readiness",
          new Promise<void>((resolve) => {
            markRotateReady = resolve;
          }),
        );
        const rotatePromise = withTimeout(
          "rename-create rotation follow",
          collect(
            fileLogs(provider, plan, sources.rotate, { follow: true }).pipe(
              Stream.tap((chunk) =>
                Effect.sync(() => {
                  if (chunk.line === "old-inode-ready") markRotateReady?.();
                }),
              ),
              Stream.take(3),
            ),
          ),
        );
        await rotateReady;
        await execOk(
          provider,
          plan,
          `const fs = require('node:fs'); fs.appendFileSync('${sources.rotate.path}', 'old-inode-drain\\n'); fs.renameSync('${sources.rotate.path}', '${sources.rotate.path}.1'); fs.writeFileSync('${sources.rotate.path}', 'new-inode\\n');`,
        );
        expect((await rotatePromise).map((chunk) => chunk.line)).toEqual([
          "old-inode-ready",
          "old-inode-drain",
          "new-inode",
        ]);

        const utf8Promise = withTimeout(
          "split utf8 follow",
          collect(fileLogs(provider, plan, sources.utf8, { follow: true }).pipe(Stream.take(1))),
        );
        await execOk(
          provider,
          plan,
          `const fs = require('node:fs'); fs.appendFileSync('${sources.utf8.path}', Buffer.from([0xe2])); setTimeout(() => fs.appendFileSync('${sources.utf8.path}', Buffer.from([0x98, 0x83, 0x0a])), 50);`,
        );
        expect((await utf8Promise).map((chunk) => chunk.line)).toEqual(["☃"]);

        const partial = await collectStage(
          "finite partial-line flush",
          fileLogs(provider, plan, sources.partial),
        );
        expect(partial.map((chunk) => chunk.line)).toEqual(["partial-final"]);

        const binary = await collectStage(
          "finite binary oversized bound",
          fileLogs(provider, plan, sources.binary),
        );
        expect(binary).toHaveLength(1);
        expect(binary[0]?.line.startsWith("binary-start-")).toBe(true);
        expect(binary[0]?.line).toContain("truncated");

        const merged = await collectStage(
          "finite console plus file merge",
          provider.logs(
            { app: plan.id, service: serviceName, plan },
            { follow: false, tail: 20, sources: [sources.main] },
          ),
        );
        expect(
          merged.some((chunk) => chunk.source === undefined && chunk.line === "live-console-ready"),
        ).toBe(true);
        expect(merged.some((chunk) => chunk.source === sources.main.id && chunk.line === "finite-one")).toBe(
          true,
        );
        expect(merged.every((chunk) => "line" in chunk && !("diagnostic" in chunk))).toBe(true);

        const helperProcesses = await execShellOk(
          provider,
          plan,
          "ps | grep lando-container-helper | grep -v grep || true",
        );
        expect(helperProcesses.trim()).toBe("");
        await Effect.runPromise(
          provider
            .bringDown({ app: plan.id, plan }, { containers: "remove", volumes: true, removeState: false })
            .pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });

      const inspectAfterDestroy: EngineHttpResponse = await Effect.runPromise(
        api.request?.({ method: "GET", path: `/containers/${containerName}/json` }) ??
          Effect.succeed({ status: 500, body: "missing request client" }),
      );
      expect(inspectAfterDestroy.status).toBe(404);
      console.log(
        `[live-container-file-logs] teardown receipt: ${containerName} inspect returned ${inspectAfterDestroy.status}; helper ps was empty before destroy`,
      );
    },
    120_000,
  );

  test.skipIf(skipReason !== undefined)(
    `follows a file in an Alpine (musl) container${skipReason === undefined ? "" : ` (skipped: ${skipReason})`}`,
    async () => {
      const socketPath = liveSocket?.socketPath ?? "";
      const api = makePodmanApiClient(socketPath);
      await withLiveDataRoot({ api, prefix: "lando-live-alpine-logs-app-" }, async (root) => {
        const plan = makeAlpinePlan(root);
        const provider = await Effect.runPromise(
          makeRuntimeProvider({
            sanitizeAppliedPlan: stripHostProxyRunLando,
            platform: "linux",
            socketPath,
            resolveContainerHelper: realContainerHelper,
          }),
        );
        const logs = (options: { readonly follow: boolean; readonly tail?: number }) =>
          provider.logs(
            { app: plan.id, service: alpineServiceName, plan },
            { sources: [alpineSource], source: alpineSource.id, ...options },
          );
        await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: false })));
        await alpineShell(provider, plan, `printf 'line-1\\nline-2\\nline-3\\n' > ${alpineSource.path}`);
        const tail = await collectStage("alpine tail", logs({ follow: false, tail: 2 }));
        expect(tail.map((chunk) => [chunk.source, chunk.line])).toEqual([
          [alpineSource.id, "line-2"],
          [alpineSource.id, "line-3"],
        ]);

        const followed = withTimeout(
          "alpine follow",
          collect(logs({ follow: true, tail: 0 }).pipe(Stream.take(1))),
        );
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await alpineShell(provider, plan, `printf 'line-4\\n' >> ${alpineSource.path}`);
        expect((await followed).map((chunk) => chunk.line)).toEqual(["line-4"]);

        expect(
          (
            await alpineShell(provider, plan, "ls -d /tmp/lando-log-file-helper-* 2>/dev/null || true")
          ).trim(),
        ).toBe("");
        await Effect.runPromise(
          provider
            .bringDown({ app: plan.id, plan }, { containers: "remove", volumes: true, removeState: false })
            .pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    120_000,
  );
});
