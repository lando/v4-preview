import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type LogLevel, ProviderCapabilities, type ResolvedPluginInput } from "@lando/sdk/schema";
import { Renderer, RuntimeProvider, type RuntimeProviderRegistry } from "@lando/sdk/services";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { type Context, Effect, type Layer, Schema, Stream } from "effect";
import type { LoggerMode } from "../logging/service.ts";
import type { ProjectPluginMode } from "../plugins/project-plugins.ts";
import type { ProjectApprovalPrompt, ProjectApprovalRootPin } from "../project-approval/authorize.ts";
import { CORE_VERSION } from "../version.ts";
import type { BootstrapLifecycleTracker } from "./bootstrap-lifecycle.ts";
import type { RuntimeLayerFactory } from "./runtime-layer-factory.ts";
import type { HostProjectApproval } from "./runtime-options.ts";

export type LibraryRendererMode = "json" | "plain" | "verbose" | "lando";

export interface BootstrapLayerPluginDiscovery {
  readonly bundled: boolean;
  readonly system: boolean;
  readonly user: boolean;
  readonly app: boolean;
  readonly disable: ReadonlyArray<string>;
}

export interface BootstrapLayerInputs<R = unknown> {
  readonly runtimeLayerFactory: Context.Service.Shape<typeof RuntimeLayerFactory>;
  readonly lifecycle: BootstrapLifecycleTracker;
  readonly loggerMode: LoggerMode;
  readonly logLevel: LogLevel | undefined;
  readonly structured: boolean;
  readonly writeDiagnosticLine?: (line: string) => void;
  readonly stderrIsTTY?: boolean;
  readonly rendererMode: LibraryRendererMode;
  readonly telemetryEnabled: boolean;
  readonly pluginDiscovery: BootstrapLayerPluginDiscovery;
  readonly pluginLayers: ReadonlyArray<Layer.Layer<never, unknown, R>>;
  /** Replaces the bundled provider registry for every provider-level consumer (test hosts). */
  readonly runtimeProviderRegistry?: Layer.Layer<RuntimeProviderRegistry>;
  readonly pluginManifests: ReadonlyArray<ResolvedPluginInput>;
  readonly externalImports: boolean;
  readonly cwd: string;
  readonly projectHostApproval?: HostProjectApproval;
  readonly projectApprovalPrompt?: NonNullable<typeof ProjectApprovalPrompt.Service>;
  readonly explicitlyTrustedProjectRoot?: string;
  readonly trustScratch?: true;
  /** Left out, nobody is asked, and a plugin of the project that waits for an approval is refused. */
  readonly projectPlugins?: ProjectPluginMode;
  readonly projectApprovalRootPin?: NonNullable<typeof ProjectApprovalRootPin.Service>;
  readonly privateFileAccess?: PrivateFileAccess;
  readonly configInputs: import("../services/config.ts").GlobalConfigSources["Service"];
}

const providerCapabilities = Schema.decodeUnknownSync(ProviderCapabilities)({
  artifactBuild: false,
  artifactPull: false,
  buildSecrets: false,
  buildSsh: false,
  multiServiceApply: false,
  serviceExec: false,
  serviceLogs: false,
  serviceLogSources: false,
  serviceHealth: "none",
  hostReachability: "none",
  sharedCrossAppNetwork: false,
  persistentStorage: false,
  bindMounts: false,
  bindMountPerformance: "none",
  copyOnWriteAppRoot: false,
  serializesVolumeCopyUp: false,
  volumeSnapshot: "none",
  volumeArchive: false,
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "none",
  routeProvider: false,
  tlsCertificates: "none",
  rootless: true,
  projectUserMapping: "unsupported",
  bindOwnership: "unknown",
  privilegedServices: false,
  composeSpec: "none",
  providerExtensions: [],
});

const unsupportedProviderOperation = (operation: string) =>
  new ProviderUnavailableError({
    providerId: "stub",
    operation,
    message: `runtime provider stub cannot ${operation}`,
    remediation: `Run lando setup if no runtime provider is installed. Embedding hosts select the target app's provider through RuntimeProviderRegistry.select(plan) before calling ${operation}.`,
  });

export const runtimeProviderService: Context.Service.Shape<typeof RuntimeProvider> = RuntimeProvider.of({
  id: "stub",
  displayName: "Stub Runtime Provider",
  version: CORE_VERSION,
  platform: "linux",
  capabilities: providerCapabilities,
  isAvailable: Effect.succeed(false),
  planHostChanges: () => Effect.fail(unsupportedProviderOperation("planHostChanges")),
  setup: () => Effect.fail(unsupportedProviderOperation("setup")),
  getStatus: Effect.fail(unsupportedProviderOperation("getStatus")),
  getVersions: Effect.fail(unsupportedProviderOperation("getVersions")),
  buildArtifact: () => Effect.fail(unsupportedProviderOperation("buildArtifact")),
  pullArtifact: () => Effect.fail(unsupportedProviderOperation("pullArtifact")),
  findArtifact: () => Effect.fail(unsupportedProviderOperation("findArtifact")),
  removeArtifact: () => Effect.fail(unsupportedProviderOperation("removeArtifact")),
  listArtifacts: () => Effect.fail(unsupportedProviderOperation("listArtifacts")),
  apply: () => Effect.fail(unsupportedProviderOperation("apply")),
  restart: () => Effect.fail(unsupportedProviderOperation("restart")),
  waitForExit: () => Effect.fail(unsupportedProviderOperation("waitForExit")),
  bringDown: () => Effect.fail(unsupportedProviderOperation("bringDown")),
  bringDownObserved: () => Effect.fail(unsupportedProviderOperation("bringDownObserved")),
  readContainerSecrets: () => Effect.fail(unsupportedProviderOperation("readContainerSecrets")),
  exec: () => Effect.fail(unsupportedProviderOperation("exec")),
  execStream: () => Stream.fail(unsupportedProviderOperation("execStream")),
  run: () => Effect.fail(unsupportedProviderOperation("run")),
  runStream: () => Stream.fail(unsupportedProviderOperation("runStream")),
  exportVolume: () => Stream.fail(unsupportedProviderOperation("exportVolume")),
  importVolume: () => Effect.fail(unsupportedProviderOperation("importVolume")),
  logs: () => Stream.fail(unsupportedProviderOperation("logs")),
  inspect: () => Effect.fail(unsupportedProviderOperation("inspect")),
  list: () => Effect.fail(unsupportedProviderOperation("list")),
  snapshotVolume: () => Effect.fail(unsupportedProviderOperation("snapshotVolume")),
  removeVolumeSnapshot: () => Effect.fail(unsupportedProviderOperation("removeVolumeSnapshot")),
  restoreVolume: () => Effect.fail(unsupportedProviderOperation("restoreVolume")),
  locateVolume: () => Effect.fail(unsupportedProviderOperation("locateVolume")),
  volumeHolders: () => Effect.fail(unsupportedProviderOperation("volumeHolders")),
  listVolumes: () => Effect.fail(unsupportedProviderOperation("listVolumes")),
  removeVolume: () => Effect.fail(unsupportedProviderOperation("removeVolume")),
  copyToService: () => Effect.fail(unsupportedProviderOperation("copyToService")),
  copyFromService: () => Stream.fail(unsupportedProviderOperation("copyFromService")),
  exportArtifact: () => Stream.fail(unsupportedProviderOperation("exportArtifact")),
  importArtifact: () => Effect.fail(unsupportedProviderOperation("importArtifact")),
});

const libraryRenderers = new WeakSet<object>();

export const isLibraryRenderer = (renderer: Context.Service.Shape<typeof Renderer>): boolean =>
  libraryRenderers.has(renderer);

export const makeLibraryRenderer = (id: LibraryRendererMode): Context.Service.Shape<typeof Renderer> => {
  const renderer = Renderer.of({
    id,
    capabilities: {
      color: false,
      interactive: false,
      animation: false,
      notifications: false,
    },
    message: {
      info: () => Effect.void,
      warn: () => Effect.void,
      error: () => Effect.void,
    },
    output: {
      stdout: () => Effect.void,
      stderr: () => Effect.void,
      document: () => Effect.void,
    },
  });
  libraryRenderers.add(renderer);
  return renderer;
};
