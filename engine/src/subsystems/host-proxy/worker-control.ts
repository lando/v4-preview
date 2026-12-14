import type { IncomingMessage } from "node:http";
import { request as httpRequest } from "node:http";
import { runProbe } from "@lando/sdk/probe";
import { AppPlanBase } from "@lando/sdk/schema";
import { Duration, Effect, Schema } from "effect";
import type { WorkerClaim } from "../detached-worker/claim.ts";
import { terminateWorker } from "../detached-worker/lifecycle.ts";

import { ensureHostProxyNoProxy } from "./proxy-bypass.ts";
import {
  type HostProxyControlRecord,
  HostProxyWorkerIdentity,
  type HostProxyWorkerRecord,
} from "./worker-records.ts";

const CONTROL_HEADER = "x-lando-host-proxy-control";
const CONTROL_TIMEOUT_MS = 2_000;
const SHUTDOWN_WAIT_MS = 5_000;
type ControlRecord = HostProxyControlRecord &
  Partial<Pick<HostProxyWorkerRecord, "token" | "sessionId" | "configDigest" | "appRoot" | "providerId">>;

export type ProbeWorkerResult = "live" | "dead";

export interface WorkerControlTerminationOptions {
  readonly terminateProcess?: (pid: number, signal: NodeJS.Signals) => Promise<void>;
}

const readBody = (response: IncomingMessage, timeoutMs: number): Promise<string> =>
  new Promise((resolveBody, reject) => {
    let body = "";
    const timeout = setTimeout(() => {
      response.destroy(new Error("Host-proxy control response timed out."));
    }, timeoutMs);
    response.setEncoding("utf8");
    response.on("data", (chunk) => {
      body += chunk;
    });
    response.once("error", reject);
    response.once("end", () => {
      clearTimeout(timeout);
      resolveBody(body);
    });
  });

const controlRequest = (
  record: ControlRecord,
  input: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly timeoutMs: number;
    readonly body?: string;
  },
): Promise<{ readonly statusCode: number; readonly body: string }> =>
  new Promise((resolveResponse, reject) => {
    const options = {
      method: input.method,
      headers: {
        [CONTROL_HEADER]: record.controlToken,
        ...(record.token === undefined || record.sessionId === undefined
          ? {}
          : {
              authorization: `Bearer ${record.token}`,
              "x-lando-host-proxy-session": record.sessionId,
              "x-lando-host-proxy-app": record.appId,
            }),
      },
    };
    const onResponse = (response: IncomingMessage): void => {
      void readBody(response, input.timeoutMs).then(
        (body) => resolveResponse({ statusCode: response.statusCode ?? 0, body }),
        reject,
      );
    };
    if (record.url !== undefined) ensureHostProxyNoProxy(new URL(record.url).hostname);
    const req =
      record.url === undefined
        ? httpRequest({ socketPath: record.socketPath, path: input.path, ...options }, onResponse)
        : httpRequest(new URL(input.path, record.url), options, onResponse);
    const timeout = setTimeout(() => {
      req.destroy(new Error("Host-proxy control request timed out."));
    }, input.timeoutMs);
    req.once("error", reject);
    req.once("close", () => clearTimeout(timeout));
    req.end(input.body);
  });

const identifyWorker = (record: ControlRecord) =>
  Effect.tryPromise({
    try: async () => {
      const response = await controlRequest(record, {
        method: "GET",
        path: "/_lando/host-proxy/identify",
        timeoutMs: CONTROL_TIMEOUT_MS,
      });
      if (response.statusCode !== 200) throw new Error(`identify returned ${response.statusCode}`);
      return Schema.decodeUnknownSync(HostProxyWorkerIdentity)(JSON.parse(response.body));
    },
    catch: (cause) => cause,
  });

export const probeWorker = (
  record: ControlRecord,
  options: { readonly requireSessionIdentity?: boolean; readonly requireHealthyBridge?: boolean } = {},
): Effect.Effect<ProbeWorkerResult> =>
  runProbe(
    {
      id: `host-proxy-worker:${record.appId}`,
      policy: { maxAttempts: 1, timeout: Duration.millis(CONTROL_TIMEOUT_MS) },
      classify: {
        success: (value) => {
          const identity = value as HostProxyWorkerIdentity;
          return (options.requireHealthyBridge === false ||
            identity.bridge === "none" ||
            identity.bridge === "alive") &&
            identity.appId === record.appId &&
            identity.protocolVersion === record.protocolVersion &&
            identity.pid === record.pid &&
            (options.requireSessionIdentity !== true ||
              (identity.sessionId === record.sessionId &&
                identity.configDigest === record.configDigest &&
                identity.appRoot === record.appRoot &&
                identity.providerId === record.providerId &&
                identity.appRoot !== undefined &&
                identity.providerId !== undefined)) &&
            identity.transport === (record.url === undefined ? record.transport : "tcp-host-gateway")
            ? "green"
            : "red";
        },
        failure: () => "red",
      },
    },
    identifyWorker(record),
  ).pipe(
    Effect.map((result) => (result.outcome === "green" ? "live" : "dead")),
    Effect.catch(() => Effect.succeed("dead" as const)),
  );

export const configureWorker = (record: HostProxyWorkerRecord, plan: AppPlanBase): Effect.Effect<boolean> =>
  Effect.tryPromise(async () => {
    const response = await controlRequest(record, {
      method: "POST",
      path: "/_lando/host-proxy/configure",
      timeoutMs: CONTROL_TIMEOUT_MS,
      body: JSON.stringify(Schema.encodeUnknownSync(AppPlanBase)(plan)),
    });
    return response.statusCode === 200;
  }).pipe(Effect.catch(() => Effect.succeed(false)));

const shutdownWorker = (record: ControlRecord) =>
  Effect.tryPromise({
    try: async () => {
      const response = await controlRequest(record, {
        method: "POST",
        path: "/_lando/host-proxy/shutdown",
        timeoutMs: CONTROL_TIMEOUT_MS,
      });
      return response.statusCode === 202;
    },
    catch: () => undefined,
  }).pipe(Effect.catch(() => Effect.succeed(false)));

const defaultTerminateProcess = async (pid: number, signal: NodeJS.Signals): Promise<void> => {
  try {
    process.kill(pid, signal);
  } catch (cause) {
    if (cause instanceof Error) return;
    throw cause;
  }
};

const awaitWorkerDisconnect = (record: HostProxyControlRecord): Effect.Effect<boolean> =>
  runProbe(
    {
      id: `host-proxy-worker-shutdown:${record.appId}`,
      policy: { maxAttempts: 25, delay: Duration.millis(200), timeout: Duration.millis(SHUTDOWN_WAIT_MS) },
      classify: { success: () => "red", failure: () => "green" },
    },
    identifyWorker(record),
  ).pipe(
    Effect.map((result) => result.outcome === "green"),
    Effect.catch(() => Effect.succeed(false)),
  );

const workerProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return !(cause instanceof Error && "code" in cause && cause.code === "ESRCH");
  }
};

const awaitWorkerProcessExit = (record: HostProxyControlRecord): Effect.Effect<boolean> =>
  runProbe(
    {
      id: `host-proxy-worker-process-exit:${record.appId}`,
      policy: { maxAttempts: 25, delay: Duration.millis(200), timeout: Duration.millis(SHUTDOWN_WAIT_MS) },
      classify: { success: (alive) => (alive ? "red" : "green"), failure: () => "red" },
    },
    Effect.sync(() => workerProcessAlive(record.pid)),
  ).pipe(
    Effect.map((result) => result.outcome === "green"),
    Effect.catch(() => Effect.succeed(false)),
  );

const terminateWorkerProcess = Effect.fnUntraced(function* (
  record: ControlRecord,
  options: WorkerControlTerminationOptions,
): Effect.fn.Return<void> {
  const terminate = options.terminateProcess ?? defaultTerminateProcess;
  yield* Effect.promise(() => terminate(record.pid, "SIGTERM"));
  if (yield* awaitWorkerProcessExit(record)) return;
  yield* Effect.promise(() => terminate(record.pid, "SIGKILL"));
  if (!(yield* awaitWorkerProcessExit(record))) {
    return yield* Effect.die(new Error(`Host-proxy worker ${record.appId} did not exit after termination.`));
  }
});

export const terminateControlRecord = (
  record: HostProxyControlRecord,
  options: WorkerControlTerminationOptions & { readonly claim: WorkerClaim },
  removeDir: Effect.Effect<void>,
): Effect.Effect<void> => {
  const control: HostProxyControlRecord = {
    appId: record.appId,
    pid: record.pid,
    transport: record.transport,
    protocolVersion: record.protocolVersion,
    controlToken: record.controlToken,
    ...(record.socketPath === undefined ? {} : { socketPath: record.socketPath }),
    ...(record.url === undefined ? {} : { url: record.url }),
  };
  const owned = probeWorker(record, { requireHealthyBridge: false }).pipe(
    Effect.flatMap((status) =>
      status === "live" ? Effect.succeed(status) : probeWorker(control, { requireHealthyBridge: false }),
    ),
    Effect.map((status) => status === "live"),
  );
  return terminateWorker({
    claim: options.claim,
    owned,
    shutdown: shutdownWorker(record).pipe(
      Effect.flatMap((accepted) => (accepted ? Effect.void : shutdownWorker(control).pipe(Effect.asVoid))),
      Effect.andThen(awaitWorkerDisconnect(control)),
      Effect.andThen(awaitWorkerProcessExit(record)),
      Effect.flatMap((stopped) => (stopped ? Effect.void : terminateWorkerProcess(record, options))),
    ),
    remove: removeDir,
  }).pipe(Effect.orDie);
};
