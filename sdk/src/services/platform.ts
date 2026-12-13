import { Context, type Effect, type Scope } from "effect";
import type {
  AppPlacementError,
  HealthcheckError,
  HealthcheckTargetUnsupportedError,
  HealthcheckTimeoutError,
  HttpTrustErrorKind,
  ProxyApplyError,
  ProxyError,
  ProxySetupError,
  RouterPortPinMismatch,
  RouterPortsExhausted,
  RouterWatcherError,
  ScannerError,
  SecretStoreError,
  SecretStoreUnavailableError,
  SshError,
} from "../errors/index.ts";
import type { ProbeOutcome } from "../probe/index.ts";
import type {
  AppPlanBase,
  AppRouteOwner,
  EndpointRef,
  HealthcheckPlan,
  ProxyApplyResult,
  ProxyAuthority,
  ProxyCapabilities,
  ProxyConfig,
  ProxyStatus,
  RouteEvidence,
  RoutePlan,
  RouterPortSelection,
  ScanFailureCause,
  ScanVerdict,
  ServiceName,
} from "../schema/index.ts";
import type { AppId } from "../schema/primitives.ts";
import type { HostChangeApplier, HostChangeProposal } from "./host-change.ts";
import type { AppNetworkReconcile } from "./provider.ts";

export class RouterService extends Context.Service<
  RouterService,
  {
    readonly id: string;
    readonly capabilities: ProxyCapabilities;
    /**
     * Read the recorded host-port selection without probing or mutating the router. Returns
     * undefined when nothing is recorded. Routers that do not select host ports may omit it.
     */
    readonly portSelection?: Effect.Effect<RouterPortSelection | undefined, ProxyError>;
    /** Resolve and persist host ports. May start the router to verify engine publication. */
    readonly prepare?: (
      config: ProxyConfig,
    ) => Effect.Effect<
      void,
      AppPlacementError | ProxySetupError | RouterPortsExhausted | RouterPortPinMismatch
    >;
    /**
     * Inspect the host read-only and propose the host changes the router needs (a privileged port
     * helper). Never mutates the host, starts services, or prompts. Absent means none.
     */
    readonly planHostChanges?: (
      config: ProxyConfig,
    ) => Effect.Effect<ReadonlyArray<HostChangeProposal>, ProxyError>;
    /**
     * `configure` (setup) applies approved planned host changes through `hostChanges`; `ensure`
     * (app start) never installs or replaces a host helper, and only starts one it already owns.
     */
    readonly setup: (
      config: ProxyConfig,
      options?: {
        readonly intent?: "configure" | "ensure";
        readonly hostChanges?: HostChangeApplier;
        /** Rescan host ports instead of reusing the persisted pair; set only by explicit `lando setup`. */
        readonly reacquirePorts?: boolean;
      },
    ) => Effect.Effect<
      void,
      AppPlacementError | ProxySetupError | RouterPortsExhausted | RouterPortPinMismatch | RouterWatcherError,
      Scope.Scope
    >;
    /**
     * Re-observe router startup against the running router and refresh whatever
     * persisted startup observation the implementation keeps. Distinct from
     * `setup`: it acquires no ports, starts no services, and takes no Scope.
     */
    readonly revalidateStartup: Effect.Effect<void, ProxyError | RouterWatcherError>;
    /**
     * Externally visible authorities from the router's recorded port acquisition, without mutating
     * the router or probing ports. Empty when no acquisition is recorded; never a guessed default.
     */
    readonly routeAuthorities?: (
      routes: ReadonlyArray<RoutePlan>,
    ) => Effect.Effect<ReadonlyArray<ProxyAuthority>, ProxyError>;
    readonly applyRoutes: (
      routes: ReadonlyArray<RoutePlan>,
      owner: AppRouteOwner,
    ) => Effect.Effect<ProxyApplyResult, ProxyApplyError>;
    readonly removeRoutes: (owner: AppRouteOwner) => Effect.Effect<void, ProxyError>;
    /**
     * Answer every applied app's exact route hostnames (`landoRouterNetworkAliases`) on the private
     * network of each applied app on the router's provider, and leave every other app network, so
     * Lando containers reach the router by public names. The desired state is read under the router
     * mutation lock, so concurrent callers cannot apply a stale one. Never changes the router's own
     * networks. Undefined when the router is not running or its provider lacks `appNetworkAttach`.
     * Absent means the router never joins app networks.
     */
    readonly reconcileAppNetworks?: Effect.Effect<AppNetworkReconcile | undefined, ProxyError>;
    readonly observeRoutes: (
      owner: AppRouteOwner,
      requestedRoutes: ReadonlyArray<RoutePlan>,
    ) => Effect.Effect<RouteEvidence, ProxyError>;
    readonly status: Effect.Effect<ProxyStatus, ProxyError>;
    readonly stop: Effect.Effect<void, ProxyError>;
  }
>()("@lando/core/RouterService") {}

export type RouterServiceShape = RouterService["Service"];

export interface SshSetupOptions {
  readonly force: boolean;
}

export interface SshAgentSocket {
  readonly socketPath: string;
  readonly appId: AppId;
  readonly runtimeVolume?: string;
}

export class SshService extends Context.Service<
  SshService,
  {
    readonly id: string;
    readonly setup: (options: SshSetupOptions) => Effect.Effect<void, SshError>;
    readonly getAgentSocket: (appId: AppId) => Effect.Effect<SshAgentSocket, SshError>;
  }
>()("@lando/core/SshService") {}

export type SshServiceShape = SshService["Service"];

export interface HealthcheckResult {
  readonly healthy: boolean;
  readonly service: ServiceName;
  readonly attempts: number;
  readonly lastStatus?: string;
}

export type HealthcheckRunError =
  | HealthcheckTimeoutError
  | HealthcheckError
  | HealthcheckTargetUnsupportedError;

export class HealthcheckRunner extends Context.Service<
  HealthcheckRunner,
  {
    readonly id: string;
    readonly run: (
      plan: HealthcheckPlan,
      appId: AppId,
      service: ServiceName,
      appPlan?: AppPlanBase,
    ) => Effect.Effect<HealthcheckResult, HealthcheckRunError>;
  }
>()("@lando/core/HealthcheckRunner") {}

export type HealthcheckRunnerShape = HealthcheckRunner["Service"];

export type { ScanFailureCause, ScanVerdict } from "../schema/networking.ts";

export interface ScanEndpoint {
  readonly verdict: ScanVerdict;
  readonly routerMarker?: string;
  readonly service: ServiceName;
  readonly url: string;
  readonly reachable: boolean;
  readonly statusCode?: number;
  /**
   * Why the probe could not reach the URL: `dns`, `connection`, `proxy`,
   * `tls`, `timeout`, `upstream`, or `no-route`. Scanners SHOULD set it when
   * they can tell; absent means the scanner could not.
   */
  readonly cause?: ScanFailureCause;
  /**
   * Classified trust failure behind the cause, or behind a failure that names no cause such as a
   * blocked network path, so a consumer can pick advice that fits what it observed.
   */
  readonly trustKind?: HttpTrustErrorKind;
  /**
   * Probe-primitive verdict for this URL: `green` (responded with an accepted
   * status), `yellow` (responded, but outside the accepted set), or `red` (no
   * HTTP response). Populated by probe-backed scanners.
   */
  readonly outcome?: ProbeOutcome;
  /**
   * Optional diagnostic detail (e.g. a redirect or a transport error). Scanners MUST redact this
   * through the canonical redaction primitive before returning it.
   */
  readonly detail?: string;
  /**
   * Optional next step for the user on an `expected` verdict, such as starting an idle service's
   * server; consumers ignore it on other verdicts. Scanners MUST redact this through the canonical
   * redaction primitive before returning it.
   */
  readonly next?: string;
}

/** One completed probe attempt; detail is redacted by the scanner before notification. */
export interface ScanAttempt {
  readonly verdict: ScanVerdict;
  readonly willRetry?: boolean;
  readonly service: ServiceName;
  readonly url: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly outcome: ProbeOutcome;
  readonly statusCode?: number;
  readonly detail?: string;
}

export interface ScanResult {
  readonly appId: AppId;
  readonly endpoints: ReadonlyArray<ScanEndpoint>;
}

export class UrlScanner extends Context.Service<
  UrlScanner,
  {
    readonly id: string;
    /**
     * Probes the host-facing URLs in `options.urls` and never discovers endpoints or reads provider
     * state; the caller selects the targets. Per-service settings come from
     * `options.plan.services[name].scanner`; without a plan the scanner uses its own defaults.
     */
    readonly scan: (
      appId: AppId,
      options: {
        readonly plan?: AppPlanBase;
        readonly urls: ReadonlyArray<{
          readonly service: ServiceName;
          readonly url: string;
          readonly endpoint?: EndpointRef;
        }>;
        /** Observe completed attempts without affecting probe verdicts; detail is redacted and expected is final. */
        readonly onAttempt?: (attempt: ScanAttempt) => Effect.Effect<void>;
      },
    ) => Effect.Effect<ScanResult, ScannerError>;
  }
>()("@lando/core/UrlScanner") {}

export type UrlScannerShape = UrlScanner["Service"];

export class PluginSource extends Context.Service<
  PluginSource,
  {
    readonly id: string;
  }
>()("@lando/core/PluginSource") {}

export class UpdateService extends Context.Service<
  UpdateService,
  {
    readonly id: string;
  }
>()("@lando/core/UpdateService") {}

/**
 * SecretStore resolves `${secret:...}` references in Landofiles.
 *
 * Default: env-var store. Pluggable via the `secretStores:` contribution
 * surface (Vault, 1Password CLI, AWS SM, …). `get` fails with
 * `SecretNotFoundError` when absent, `SecretReferenceInvalidError` for invalid
 * references, or `SecretStoreUnavailableError` for backend failures. `has`
 * propagates unavailability rather than reporting absence. `list` is total;
 * CLI stores list references resolved in this process. Values MUST be redacted from log/event output
 * (see `@lando/sdk/secrets`).
 */
export class SecretStore extends Context.Service<
  SecretStore,
  {
    readonly id: string;
    readonly schemes?: ReadonlyArray<string>;
    readonly get: (secret: string) => Effect.Effect<string, SecretStoreError>;
    readonly has: (secret: string) => Effect.Effect<boolean, SecretStoreUnavailableError>;
    readonly list: Effect.Effect<ReadonlyArray<string>>;
  }
>()("@lando/core/SecretStore") {}

export type SecretStoreShape = SecretStore["Service"];
