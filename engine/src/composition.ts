import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import type { ContainerHelperUnavailableError } from "@lando/sdk/errors";
import type { ResolvedNetworkTrust } from "@lando/sdk/network-trust";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { ContainerHelperArtifact, ContainerHelperTarget } from "@lando/sdk/schema";
import type { Downloader, ProcessRunner } from "@lando/sdk/services";
import type { Context, Effect } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import type { BuiltInEventCommands } from "./commands/event-command-policy.ts";
import type { BuiltInCommandFacts } from "./commands/ownership.ts";
import type { HostConfigReadPolicy } from "./services/config.ts";

export interface EngineCompositionInputs {
  readonly bundledPluginModules: ReadonlyArray<LandoPluginModule>;
  /** The host's built-in command ids, top-level aliases, and help topics. */
  readonly builtInCommands: BuiltInCommandFacts;
  readonly builtInEventCommands: BuiltInEventCommands;
  readonly landofileRuntimeInputs: LandofileRuntimeInputs;
  readonly landofileSourcePorts: (
    client: HttpClient.HttpClient | undefined,
    downloader: typeof Downloader.Service | undefined,
    runtime?: LandofileSourcePortRuntime,
  ) => Pick<LandofileRuntimeInputs["ports"], "sources">;
  readonly hostProxyWorkerEntry: () => HostProxyWorkerEntry;
  /** Names the helper `resolveContainerHelper` delivers without writing it. */
  readonly locateContainerHelper: (
    target: ContainerHelperTarget,
    options: { readonly cacheRoot: string },
  ) => Effect.Effect<ContainerHelperArtifact, ContainerHelperUnavailableError>;
  readonly resolveContainerHelper: (
    target: ContainerHelperTarget,
    options: { readonly cacheRoot: string },
  ) => Effect.Effect<ContainerHelperArtifact, ContainerHelperUnavailableError>;
}

/** Runtime capabilities that host-side source acquisition must honor. */
export interface LandofileSourcePortRuntime {
  readonly requestContext?: Context.Context<never>;
  readonly processRunner?: typeof ProcessRunner.Service;
  readonly registerSecrets?: (values: ReadonlyArray<string>) => Promise<void>;
  readonly readPolicy?: HostConfigReadPolicy;
  /** Lazy network trust for git/http source ports; same precedence as HttpClient. */
  readonly resolveNetworkTrust?: () => Promise<ResolvedNetworkTrust | undefined>;
}

export interface HostProxyWorkerEntry {
  readonly execPath: string;
  readonly entryPath: string | undefined;
  readonly bunSourceEntryPath: string;
}

declare global {
  var __landoEngineCompositionInputs: EngineCompositionInputs | undefined;
}

export const installEngineComposition = (inputs: EngineCompositionInputs): void => {
  globalThis.__landoEngineCompositionInputs = inputs;
};

export const installEngineCompositionIfAbsent = (inputs: EngineCompositionInputs): void => {
  globalThis.__landoEngineCompositionInputs ??= inputs;
};

const requireComposition = (): EngineCompositionInputs => {
  const installed = globalThis.__landoEngineCompositionInputs;
  if (installed !== undefined) return installed;
  throw new TypeError("Engine composition inputs have not been installed by the host package.");
};

export const bundledPluginModules = (): ReadonlyArray<LandoPluginModule> =>
  requireComposition().bundledPluginModules;

export const builtInCommandIds = (): ReadonlyArray<string> => requireComposition().builtInCommands.ids;

export const builtInCommandFacts = (): BuiltInCommandFacts => requireComposition().builtInCommands;

export const builtInEventCommands = (): BuiltInEventCommands => requireComposition().builtInEventCommands;

export const landofileRuntimeInputs = (): LandofileRuntimeInputs =>
  requireComposition().landofileRuntimeInputs;

export const landofileSourcePorts = (
  client: HttpClient.HttpClient | undefined,
  downloader: typeof Downloader.Service | undefined,
  runtime?: LandofileSourcePortRuntime,
) => requireComposition().landofileSourcePorts(client, downloader, runtime);

export const hostProxyWorkerEntry = (): HostProxyWorkerEntry => requireComposition().hostProxyWorkerEntry();

export const locateContainerHelper = (
  target: ContainerHelperTarget,
  options: { readonly cacheRoot: string },
): Effect.Effect<ContainerHelperArtifact, ContainerHelperUnavailableError> =>
  requireComposition().locateContainerHelper(target, options);

export const resolveContainerHelper = (
  target: ContainerHelperTarget,
  options: { readonly cacheRoot: string },
): Effect.Effect<ContainerHelperArtifact, ContainerHelperUnavailableError> =>
  requireComposition().resolveContainerHelper(target, options);
