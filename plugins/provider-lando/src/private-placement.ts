import { dirname } from "node:path";
import type { PodmanApiClient, ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { podmanEngineIdentity } from "@lando/container-runtime/engine-identity";
import {
  type ManagedEntryPlacement,
  managedStoragePlacement,
} from "@lando/container-runtime/podman/managed-storage-placement";
import {
  inspectPodmanReclaimableStorage,
  removePodmanReclaimableStorage,
} from "@lando/container-runtime/podman/reclaimable-storage";
import { sameRealpath } from "@lando/paths";
import type {
  EngineIdentity,
  HostPlatform,
  ReclaimableStorageInventory,
  ReclaimableStorageItem,
  ReclaimableStorageRemoval,
} from "@lando/sdk/schema";
import type { ProviderError, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";
import { inspectProviderEngine } from "./capabilities.ts";

const GraphRoot = Schema.Struct({
  store: Schema.Struct({ graphRoot: Schema.NonEmptyString }),
});

export type UnverifiedPrivateRuntimeReason =
  | "storage-not-contained"
  | "graph-root-mismatch"
  | "identity-unreadable";

export type PrivateRuntimeVerification =
  | {
      readonly placement: "unverified";
      readonly reason: UnverifiedPrivateRuntimeReason;
      readonly detail: string;
    }
  | {
      readonly placement: "verified";
      readonly runtimeDir: string;
      readonly graphRoot: string;
      readonly engine: EngineIdentity;
    };

export const verifyPrivateRuntime = Effect.fnUntraced(function* (input: {
  readonly api: PodmanApiClient;
  readonly platform: HostPlatform;
  readonly runtimeStorageDir: string | undefined;
  readonly socketPath: string | undefined;
  readonly userDataRoot?: string;
}): Effect.fn.Return<PrivateRuntimeVerification> {
  const unverified = (reason: UnverifiedPrivateRuntimeReason, detail: string) => ({
    placement: "unverified" as const,
    reason,
    detail,
  });
  const runtimeStorageDir = input.runtimeStorageDir;
  if (runtimeStorageDir === undefined) {
    return unverified(
      "storage-not-contained",
      "The managed runtime storage directory is not configured for this provider.",
    );
  }
  const socketPath = input.socketPath;
  if (socketPath === undefined) {
    return unverified("identity-unreadable", "The managed runtime socket endpoint is not configured.");
  }
  const runtimeDir = dirname(runtimeStorageDir);
  const placementRequest = {
    runtimeDir,
    userDataRoot: input.userDataRoot ?? runtimeDir,
  };
  const placementResult = yield* Effect.tryPromise({
    try: () => managedStoragePlacement(placementRequest),
    catch: () => undefined,
  }).pipe(Effect.result);
  if (Result.isFailure(placementResult)) {
    return unverified(
      "storage-not-contained",
      `Managed runtime storage at ${runtimeStorageDir} could not be inspected.`,
    );
  }
  const placement = placementResult.success;
  if (placement.runtime.kind !== "directory" || placement.storage.kind !== "directory") {
    return unverified(
      "storage-not-contained",
      describePlacement(runtimeDir, runtimeStorageDir, placement.runtime, placement.storage),
    );
  }
  const inspected = yield* inspectProviderEngine(input.api, input.platform).pipe(Effect.result);
  if (Result.isFailure(inspected)) {
    return unverified("identity-unreadable", `The engine info probe failed: ${inspected.failure.message}`);
  }
  const engine = podmanEngineIdentity(inspected.success.info, socketPath);
  if (engine === undefined) {
    return unverified("identity-unreadable", "The engine did not report its host and storage identity.");
  }
  const graphRootOption = Schema.decodeUnknownOption(GraphRoot)(inspected.success.info);
  if (Option.isNone(graphRootOption)) {
    return unverified("identity-unreadable", "The engine did not report its storage graph root.");
  }
  const graphRoot = graphRootOption.value.store.graphRoot;
  const sameGraphRootResult = Effect.try({
    try: () => sameRealpath(graphRoot, runtimeStorageDir),
    catch: () => undefined,
  }).pipe(Effect.result);
  const same = yield* sameGraphRootResult;
  if (Result.isFailure(same) || same.success !== true) {
    return unverified(
      "graph-root-mismatch",
      `The engine reports its storage graph root as ${graphRoot}, not ${runtimeStorageDir}.`,
    );
  }
  return {
    placement: "verified",
    runtimeDir,
    graphRoot,
    engine,
  };
});

const describePlacement = (
  runtimeDir: string,
  runtimeStorageDir: string,
  runtime: ManagedEntryPlacement,
  storage: ManagedEntryPlacement,
): string => {
  if (runtime.kind === "symlink") {
    return `The managed runtime directory ${runtimeDir} is a symbolic link; private runtime storage requires real directories.`;
  }
  if (storage.kind === "symlink") {
    return `The managed runtime storage at ${runtimeStorageDir} is a symbolic link; private runtime storage requires real directories.`;
  }
  if (runtime.kind === "dangling") {
    return `The managed runtime directory ${runtimeDir} is a dangling symbolic link.`;
  }
  if (storage.kind === "dangling") {
    return `The managed runtime storage at ${runtimeStorageDir} is a dangling symbolic link.`;
  }
  if (runtime.kind === "unresolved") {
    return `The managed runtime directory ${runtimeDir} could not be verified as a directory.`;
  }
  if (storage.kind === "unresolved") {
    return `The managed runtime storage at ${runtimeStorageDir} could not be verified as a directory.`;
  }
  return `Managed runtime storage at ${runtimeStorageDir} is not a verified directory.`;
};

export const makePrivateStorageMembers = (input: {
  readonly api: PodmanApiClient;
  readonly ctx: ProviderErrorContext;
  readonly platform: HostPlatform;
  readonly runtimeStorageDir: string | undefined;
  readonly socketPath: string | undefined;
  readonly userDataRoot?: string;
}): Pick<RuntimeProviderShape, "inspectReclaimableStorage" | "removeReclaimableStorage"> => {
  const verificationInput = {
    api: input.api,
    platform: input.platform,
    runtimeStorageDir: input.runtimeStorageDir,
    socketPath: input.socketPath,
    ...(input.userDataRoot === undefined ? {} : { userDataRoot: input.userDataRoot }),
  };
  return {
    inspectReclaimableStorage: Effect.fn("RuntimeProvider.inspectReclaimableStorage")(function* (request: {
      readonly detail: "summary" | "full";
      readonly sizes: boolean;
    }): Effect.fn.Return<ReclaimableStorageInventory, ProviderError> {
      const verified = yield* verifyPrivateRuntime(verificationInput);
      if (verified.placement === "unverified") return verified;
      const inventory = yield* inspectPodmanReclaimableStorage(input.api, input.ctx, request);
      return { placement: "verified" as const, engine: verified.engine, ...inventory };
    }),
    removeReclaimableStorage: Effect.fn("RuntimeProvider.removeReclaimableStorage")(function* (
      items: ReadonlyArray<ReclaimableStorageItem>,
      expected: EngineIdentity,
    ): Effect.fn.Return<ReclaimableStorageRemoval, ProviderError> {
      const verified = yield* verifyPrivateRuntime(verificationInput);
      if (verified.placement === "unverified") return verified;
      if (verified.engine.fingerprint !== expected.fingerprint) {
        return {
          placement: "unverified" as const,
          reason: "engine-changed" as const,
          detail: `The private runtime engine changed from ${expected.fingerprint.slice(0, 12)} to ${verified.engine.fingerprint.slice(0, 12)}.`,
        };
      }
      const outcomes = yield* removePodmanReclaimableStorage(input.api, input.ctx, items);
      return { placement: "verified" as const, outcomes };
    }),
  };
};
