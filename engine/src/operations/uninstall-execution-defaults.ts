import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { LandoPaths } from "@lando/paths";
import { HostEnvironment } from "@lando/sdk/services";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Option, Schema } from "effect";
import {
  type HostMaintainersTeardown,
  type HostMaintenanceRegistryShape,
  nothingToTearDown,
  teardownHostMaintainers,
} from "../runtime/host-maintenance";
import { TerminableAgentRelayWorkerRecord } from "../subsystems/ssh-agent/worker-protocol.ts";
import { terminateOwnedAgentRelayWorker } from "../subsystems/ssh-agent/worker-state.ts";
import { CORE_VERSION } from "../version.ts";
import { defaultReadText, tryReadText } from "./uninstall-input";
import { UninstallProtectedPathError } from "./uninstall-protected-paths.ts";

export const defaultRemove = (path: string): Promise<void> => rm(path, { recursive: true, force: true });

export const defaultWriteText = (path: string, content: string): void => {
  writeFileSync(path, content, { mode: 0o644 });
};

export const defaultTeardownHostProxySessions = async (
  paths: LandoPaths,
  privateFileAccess: PrivateFileAccess,
  removeDir?: (path: string) => Promise<void>,
): Promise<void> => {
  const { terminateOwnedHostProxyWorkersInRoot } = await import("../subsystems/host-proxy/worker");
  const { userDataRoot } = paths.roots;
  const removal = removeDir === undefined ? {} : { removeDir };
  await Effect.runPromise(
    terminateOwnedHostProxyWorkersInRoot(userDataRoot, { privateFileAccess, ...removal }),
  );
  if (!existsSync(paths.hostProxyRunRoot)) return;
  for (const entry of readdirSync(paths.hostProxyRunRoot, { withFileTypes: true })) {
    const kind = entry.name.endsWith("-ssh-agent")
      ? "ssh"
      : entry.name.endsWith("-gpg-agent")
        ? "gpg"
        : undefined;
    if (!entry.isDirectory() || kind === undefined) continue;
    const directory = join(paths.hostProxyRunRoot, entry.name);
    const text = tryReadText(join(directory, "worker.json"), defaultReadText);
    if (text === undefined) continue;
    const record = Schema.decodeUnknownOption(Schema.fromJsonString(TerminableAgentRelayWorkerRecord))(text);
    if (Option.isNone(record) || record.value.kind !== kind) continue;
    const app = { id: record.value.appId, root: record.value.appRoot };
    if (paths.agentRelayRunDir(kind, app.id, app.root) !== directory) continue;
    await Effect.runPromise(
      terminateOwnedAgentRelayWorker(app, {
        kind,
        paths: { userDataRoot },
        privateFileAccess,
        ...removal,
      }).pipe(
        Effect.catch((cause) =>
          cause instanceof UninstallProtectedPathError ? Effect.fail(cause) : Effect.void,
        ),
      ),
    );
  }
};

export const defaultTeardownRuntimeService = (
  registry: Option.Option<HostMaintenanceRegistryShape>,
  paths: LandoPaths,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<HostMaintainersTeardown> => {
  return Option.match(registry, {
    onNone: () => Promise.resolve(nothingToTearDown),
    onSome: (service) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const privateFileAccess = yield* PrivateFileAccessService;
          return yield* teardownHostMaintainers(service, {
            paths,
            platform: paths.platform,
            privateFileAccess,
            stateStore: makeStateStore({ privateFileAccess, roots: paths.roots, writer: CORE_VERSION }),
          });
        }).pipe(Effect.provide(PrivateFileAccessService.layer), Effect.provideService(HostEnvironment, env)),
      ),
  });
};
