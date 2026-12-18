import type { observeTlsPeer } from "@lando/http-client/tls-peer";
import type { DataRootState } from "@lando/container-runtime/data-root-state";
import type { PluginStateStore } from "@lando/sdk/plugins";
import type { PortNumber, PublicationObservation, ServiceName, StartedService } from "@lando/sdk/schema";
import type {
  AppNetworkReconcile,
  CertificateAuthorityShape,
  EventService,
  GlobalAppService,
  GlobalPublishEngine,
  HostChangeApplier,
  ProcessRunner,
} from "@lando/sdk/services";
import type { Context, Effect } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import type { ForwarderHost } from "./loopback-forwarder-host.ts";
import type {
  AcquisitionFingerprint,
  BindOutcome,
  ForwardOutcome,
  ForwardProbeRole,
  SchemeProbe,
} from "./port-acquisition.ts";
import type { ProcWalk } from "./proc-walk.ts";
import type { HostPathAccess } from "./socket-proxy-ownership.ts";
import type { SocketProxyServiceType } from "./socket-proxy-units.ts";

export interface ProxyFileSystem {
  readonly mkdir: (path: string) => Effect.Effect<void, unknown>;
  readonly exists: (path: string) => Effect.Effect<boolean, unknown>;
  readonly readDir: (path: string) => Effect.Effect<ReadonlyArray<string>, unknown>;
  readonly readText: (path: string) => Effect.Effect<string, unknown>;
  readonly writeAtomic: (path: string, content: string | Uint8Array) => Effect.Effect<void, unknown>;
  readonly writeSecretAtomic: (path: string, content: string | Uint8Array) => Effect.Effect<void, unknown>;
  readonly remove: (path: string) => Effect.Effect<void, unknown>;
}

export interface ProxyPaths {
  readonly platform: "darwin" | "linux" | "win32" | "wsl";
  readonly globalAppRoot: string;
  readonly userDataRoot?: string;
}

export interface ProxyGlobalApp {
  readonly publishEngine?: (options: {
    readonly ready: boolean;
  }) => Effect.Effect<GlobalPublishEngine, unknown>;
  readonly observePublishPorts?: Context.Service.Shape<typeof GlobalAppService>["observePublishPorts"];
  readonly ensureProviderReady?: Effect.Effect<void, unknown>;
  readonly restartRunningService?: (service: ServiceName) => Effect.Effect<boolean, unknown>;
  readonly reconcileAppNetworks?: (
    service: ServiceName,
  ) => Effect.Effect<AppNetworkReconcile | undefined, unknown>;
  readonly occupiedPublishPorts?: (
    ports: ReadonlyArray<PortNumber>,
  ) => Effect.Effect<ReadonlyArray<PortNumber>, unknown>;
  readonly ownedPublishPorts?: (
    service: ServiceName,
    ports: ReadonlyArray<PortNumber>,
  ) => Effect.Effect<ReadonlyArray<PortNumber>, unknown>;
  readonly ensureRunning: (
    services: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<Pick<StartedService, "name" | "state">>, unknown>;
}

export type { GlobalPublishEngine as PublishEngine } from "@lando/sdk/services";

export interface ContainerPortHolder {
  readonly port: number;
  readonly containerName: string;
  readonly containerId?: string;
  readonly app?: string;
  readonly service?: string;
  readonly bindAddress?: string;
  readonly dataRoot?: string;
  readonly dataRootState: DataRootState;
}

export interface PublishPortHolderReadInput {
  readonly engine?: GlobalPublishEngine;
  readonly ports: ReadonlyArray<number>;
  readonly bindAddress: string;
}

export interface SocketProxyDependencies extends HostPathAccess {
  readonly user: string;
  readonly hasHostSystemd: () => boolean;
  readonly processRunner: Context.Service.Shape<typeof ProcessRunner>;
  /** setup intent: ensure (default, start path) never installs or replaces a helper; configure may. */
  readonly intent?: "configure" | "ensure";
  /** The run's approved host changes; only `configure` applies the helper change from it. */
  readonly hostChanges?: HostChangeApplier;
  readonly probeBind?: (host: string, port: number) => Effect.Effect<BindOutcome>;
  readonly serviceType?: SocketProxyServiceType;
  readonly probeForward?: (
    host: string,
    port: number,
    role: ForwardProbeRole,
  ) => Effect.Effect<ForwardOutcome>;
  readonly classifyOverride?: {
    readonly http: SchemeProbe;
    readonly https: SchemeProbe;
    readonly httpBinds?: Readonly<Record<number, BindOutcome>>;
    readonly httpsBinds?: Readonly<Record<number, BindOutcome>>;
  };
}

export interface TraefikRouterPin {
  readonly httpPort?: number;
  readonly httpsPort?: number;
}

export interface TraefikRouterLists {
  readonly httpPort?: number;
  readonly httpsPort?: number;
  readonly httpFallbacks?: readonly number[];
  readonly httpsFallbacks?: readonly number[];
  readonly bindAddress?: string;
}

export type TraefikLogObservation = {
  readonly providerId: string;
  readonly text: string;
};

export type TraefikStateObservation =
  | "running"
  | "stopped"
  | "unknown"
  | { readonly state: "unknown"; readonly providerId: string };

export interface TraefikProxyDependencies {
  /** Fresh ownership-verified service observation; absent evidence never proves running ingress. */
  readonly readTraefikState?: () => Effect.Effect<TraefikStateObservation, unknown>;
  readonly readTraefikPublications?: () => Effect.Effect<PublicationObservation, unknown>;
  readonly httpClient?: HttpClient.HttpClient;
  readonly readTraefikLogs?: () => Effect.Effect<TraefikLogObservation, unknown>;
  readonly redactDiagnostic?: (text: string) => string;
  readonly certificateAuthority: CertificateAuthorityShape;
  readonly fileSystem: ProxyFileSystem;
  readonly paths: ProxyPaths;
  readonly globalApp: ProxyGlobalApp;
  readonly stateStore: PluginStateStore;
  readonly observeTlsPeer?: typeof observeTlsPeer;
  readonly socketProxy?: SocketProxyDependencies;
  readonly loopbackForwarder?: ForwarderHost;
  readonly fingerprint?: AcquisitionFingerprint;
  readonly router?: TraefikRouterLists;
  readonly routerPin?: TraefikRouterPin;
  readonly probeBind?: (host: string, port: number) => Effect.Effect<BindOutcome>;
  /** Reads `/proc` to name the holder of an occupied preferred port. */
  readonly procWalk?: ProcWalk;
  /** Reads running containers that publish the exhausted host ports, when a provider registry is available. */
  readonly readPublishPortHolders?: (
    input: PublishPortHolderReadInput,
  ) => Effect.Effect<ReadonlyArray<ContainerPortHolder>, unknown>;
  readonly probeTcpOpen?: (host: string, port: number) => Effect.Effect<boolean>;
  readonly probeForward?: (
    host: string,
    port: number,
    role: ForwardProbeRole,
  ) => Effect.Effect<ForwardOutcome>;
  readonly events?: Pick<Context.Service.Shape<typeof EventService>, "publish">;
}
