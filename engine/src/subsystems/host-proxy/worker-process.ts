import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { Schema } from "effect";
import type { HostProxyWorkerEntry } from "../../composition.ts";
import {
  DetachedWorkerExitedBeforeReadyError,
  type DetachedWorkerProcess,
  type DetachedWorkerSpawnSpec,
  type WorkerExitDetails,
  spawnDetachedWorker,
} from "../detached-worker/process.ts";
import { isHostProxyRunLandoEnvName } from "./session-env.ts";

export { writeWorkerDiagnostic } from "../detached-worker/log.ts";

export const HOST_PROXY_WORKER_COMMAND = "__internal:host-proxy-worker";
/**
 * Identifies the installed Lando executable, or the entry script when run from source, without
 * reading it: replacing or rebuilding the binary changes its inode, size, or timestamps, so a worker
 * started from an older build is replaced on the next owning start. Hashing the compiled binary
 * would add a full-file read to every `lando start`.
 */
export const hostProxyExecutableIdentity = async (entry: HostProxyWorkerEntry): Promise<string> => {
  const target = hostProxyWorkerArgv(entry).at(-2) ?? entry.execPath;
  const metadata = await stat(target);
  return `${target}:${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeMs}:${metadata.ctimeMs}`;
};
export const WorkerReady = Schema.TaggedStruct("ready", {
  appId: Schema.String,
  sessionId: Schema.String,
  token: Schema.String,
  controlToken: Schema.String,
  socketPath: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  containerUrl: Schema.optionalKey(Schema.String),
  shimPath: Schema.String,
  transport: Schema.optionalKey(Schema.Literals(["unix-socket", "tcp-host-gateway"])),
});
export type WorkerReady = typeof WorkerReady.Type;
export type HostProxyWorkerProcess = DetachedWorkerProcess<WorkerReady>;
export type HostProxyWorkerSpawnSpec = DetachedWorkerSpawnSpec;
export type HostProxyWorkerSpawner = (
  spec: HostProxyWorkerSpawnSpec,
) => HostProxyWorkerProcess | Promise<HostProxyWorkerProcess>;

export class HostProxyWorkerExitedBeforeReadyError extends DetachedWorkerExitedBeforeReadyError {
  constructor(input: WorkerExitDetails) {
    super(input, "host-proxy");
    this.name = "HostProxyWorkerExitedBeforeReadyError";
  }
}

export const hostProxyWorkerEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !isHostProxyRunLandoEnvName(entry[0]),
    ),
  );

export const hostProxyWorkerArgv = (
  input: HostProxyWorkerEntry & { readonly appId?: string | undefined },
): ReadonlyArray<string> => {
  const ownerArgs = input.appId === undefined ? [] : ["--app-id", input.appId];
  if (input.entryPath?.includes("$bunfs") === true)
    return [input.execPath, HOST_PROXY_WORKER_COMMAND, ...ownerArgs];
  if (
    input.entryPath !== undefined &&
    extname(input.entryPath) === ".ts" &&
    input.entryPath.endsWith("bin/lando.ts")
  )
    return [input.execPath, input.entryPath, HOST_PROXY_WORKER_COMMAND, ...ownerArgs];
  if (basename(input.execPath).startsWith("bun"))
    return [input.execPath, input.bunSourceEntryPath, HOST_PROXY_WORKER_COMMAND, ...ownerArgs];
  return [input.execPath, HOST_PROXY_WORKER_COMMAND, ...ownerArgs];
};

export const defaultSpawnWorker = (
  spec: HostProxyWorkerSpawnSpec,
  options: { readonly payloadTimeoutMs?: number; readonly readyTimeoutMs?: number } = {},
): Promise<HostProxyWorkerProcess> =>
  spawnDetachedWorker(
    { ...spec, env: hostProxyWorkerEnv() },
    {
      ...options,
      readySchema: WorkerReady,
      logLabel: "host-proxy",
      payloadLabel: "Host-proxy",
      exitedBeforeReady: (details) => new HostProxyWorkerExitedBeforeReadyError(details),
    },
  );
