import { Schema } from "effect";
import { AgentSocketProviderCapabilities } from "./agent-forwarding.ts";
import { ComposeKnobCapabilities } from "./compose-knob-capabilities.ts";
import { ComposePreservedPathCapabilities } from "./compose-preserved-path-capabilities.ts";
import { ComposeProjectFieldCapabilities } from "./compose-project-field-capabilities.ts";
import { ComposeServiceFieldCapabilities } from "./compose-service-field-capabilities.ts";
import { withDefaultKey } from "./default-key.ts";
import { EndpointPlan as EndpointPlanSchema } from "./endpoint.ts";
import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { CertificateName, HostAliasName, RouteHostname, RoutePathPrefix } from "./hostname.ts";
import { ListenerObservation } from "./listener-observation.ts";
import { AbsolutePath, PortNumber, ServiceName } from "./primitives.ts";
import { RouteFilter } from "./route-filter.ts";
import { scanFields } from "./scan-fields.ts";
import { ServiceDependencyCondition } from "./service-dependency.ts";
import { userNamedKeys } from "./user-named-keys.ts";

export { HealthcheckPlan } from "./healthcheck-plan.ts";

const HOST_PROXY_GATEWAY_HOSTNAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/u;

/**
 * Endpoint — a service listener.
 */
export const EndpointPlan = EndpointPlanSchema;
export type EndpointPlan = typeof EndpointPlan.Type;
export { BindAddress, canonicalBindAddress } from "./bind-address.ts";
export { ComposeKnobCapabilities, ComposeServiceKnobKey } from "./compose-knob-capabilities.ts";
export { InternalEndpoint, PublishedEndpoint } from "./endpoint.ts";

/**
 * Route reference attached to a service — points at AppPlan.routes by index.
 */
export const RouteRef = Schema.Struct({
  index: Schema.Number,
}).annotate({
  description:
    "Index of a route in the enclosing application plan. A service lists these references instead of duplicating the full route definitions.",
});
export type RouteRef = typeof RouteRef.Type;

/** Reserved priority for a router's own diagnostic fallback; below every app route. */
export const ROUTE_PRIORITY_DIAGNOSTIC = 1;

/**
 * Reserved priority for a router's implicit HTTP-to-HTTPS upgrade companion.
 * Above the diagnostic fallback (1) and below every planned app route (minimum 3:
 * wildcard base 2 plus path length >= 1), so an upgrade only answers requests that
 * would otherwise hit the no-route page.
 */
export const ROUTE_PRIORITY_HTTPS_UPGRADE = 2;

/**
 * Largest path-prefix length that still widens a route's priority. Longer
 * prefixes share the top of their own specificity band rather than crossing
 * into the band above, which keeps the hostname classes strictly separated.
 */
export const ROUTE_PATH_WEIGHT_CAP = 65_536;

/** Base for wildcard-hostname priorities; a path prefix adds at least 1, so assigned priorities start at 3. */
export const ROUTE_PRIORITY_WILDCARD_BASE = 2;

/** Base for exact-hostname priorities, equal to one more than the highest wildcard priority. */
export const ROUTE_PRIORITY_EXACT_BASE = ROUTE_PRIORITY_WILDCARD_BASE + ROUTE_PATH_WEIGHT_CAP + 1;

/** Highest priority any app route can receive; routers own the space above it. */
export const ROUTE_PRIORITY_MAX = ROUTE_PRIORITY_EXACT_BASE + ROUTE_PATH_WEIGHT_CAP;

/** Verified TLS a router must use when dialing a managed backend. */
export const RouteBackendTls = Schema.Struct({
  caId: Schema.String.annotateKey({
    description: "Certificate authority whose root signs the backend leaf.",
  }),
  serverName: CertificateName.annotateKey({
    description: "Verified SNI and dial host: the canonical internal alias the generated certificate names.",
  }),
}).annotate({
  identifier: "RouteBackendTls",
  title: "Route Backend TLS",
  description:
    "Planner-only verified TLS intent for a managed backend certificate; no PEM, path, or skip option.",
});
export type RouteBackendTls = typeof RouteBackendTls.Type;

/**
 * Route plan — host-facing HTTP/TLS mapping.
 */
export const RoutePlan = Schema.Struct({
  priority: Schema.Number.pipe(
    Schema.check(Schema.isInt()),
    Schema.check(Schema.isGreaterThanOrEqualTo(2)),
  ).pipe(
    withDefaultKey(2, {
      description:
        "Planner-assigned router priority; higher wins. Priority 1 is reserved for diagnostics. Standalone routes default to 2.",
    }),
  ),
  /** Host header pattern (`*.lndo.site`, `app.example.test`, …). */
  hostname: RouteHostname.annotateKey({
    description:
      "Host header pattern. Planning requires an https or both route's wildcards to sit only in the leftmost label, with at least two domain labels after it, so a certificate can cover the route.",
  }),
  /** TLS scheme (`http`, `https`, `both`). */
  scheme: Schema.Literals(["http", "https", "both"]),
  /** Service name this route targets. */
  service: ServiceName,
  /** Endpoint name or port to forward to. */
  endpoint: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  /** Optional path prefix (e.g., `/api`). */
  pathPrefix: Schema.optionalKey(RoutePathPrefix),
  filters: Schema.optionalKey(Schema.Array(RouteFilter)).annotate({
    description: "Ordered provider-neutral filters applied to this route.",
  }),
  /** Planner-resolved service endpoint; proxy implementations never infer it. */
  backend: Schema.Struct({
    service: ServiceName,
    protocol: Schema.Literals(["http", "https"]),
    port: PortNumber,
    host: Schema.optionalKey(Schema.String).annotate({
      description: "Host Traefik should dial when the backend is not on the managed shared network.",
    }),
    tls: Schema.optionalKey(RouteBackendTls).annotate({
      description:
        "Verified TLS under the selected Lando authority; absent means the router uses its ordinary system trust.",
    }),
  }).annotateKey({ description: "Planner-resolved service endpoint consumed by the route provider." }),
}).annotate({
  description:
    "Resolved host-facing route to a service endpoint. Records the hostname, optional path prefix, route priority, schemes and selected backend.",
});
export type RoutePlan = typeof RoutePlan.Type;

export const ScannerConfig = Schema.Union([
  Schema.Literal(false),
  Schema.Struct({
    ...scanFields,
    retries: Schema.optionalKey(
      Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 20 }))),
    ).annotate({
      description: "Retry budget after the first attempt; N retries allow N+1 attempts.",
    }),
    timeoutMs: Schema.optionalKey(
      Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 600000 }))),
    ).annotate({
      description: "Overall probe deadline in milliseconds, including all retry attempts.",
    }),
  }),
]).annotate({
  identifier: "ScannerConfig",
  title: "Scanner Config",
  description: "Post-start URL scan settings, or false to skip scanning.",
});
export type ScannerConfig = typeof ScannerConfig.Type;

/** The `User-Agent` of Lando's own URL checks, so an app and its access log can tell them from visitors. */
export const URL_CHECK_USER_AGENT = "Lando URL check";

export const ScanPlan = Schema.Struct({
  enabled: Schema.Boolean.annotate({ description: "Whether to scan this service after start." }),
  path: Schema.String.annotate({ description: "Resolved URL path to probe." }),
  okCodes: Schema.Array(Schema.Int).annotate({
    description: "Resolved HTTP response status codes accepted as reachable.",
  }),
  retries: Schema.Int.annotate({
    description: "Resolved retry budget after the first attempt; N retries allow N+1 attempts.",
  }),
  timeoutMs: Schema.Int.annotate({
    description: "Resolved overall probe deadline in milliseconds, including all retry attempts.",
  }),
}).annotate({
  identifier: "ScanPlan",
  description: "Fully resolved post-start URL scan settings for a service.",
});
export type ScanPlan = typeof ScanPlan.Type;

// ============================================================================
// HTTP app check results
// ============================================================================
const ScanVerdictSchema = Schema.Literals(["ready", "expected", "app-error", "service-error", "lando-error"]);
export type ScanVerdict = typeof ScanVerdictSchema.Type;

const ScanFailureCauseSchema = Schema.Literals([
  "dns",
  "connection",
  "proxy",
  "tls",
  "timeout",
  "upstream",
  "no-route",
]);
export type ScanFailureCause = typeof ScanFailureCauseSchema.Type;

export const CheckResult = Schema.Struct({
  id: Schema.String.annotate({
    description:
      "HTTP check id (http:<service>:<url>), prefixed with a number and colon when masking makes ids equal.",
  }),
  kind: Schema.Literal("http").annotate({ description: "Observation kind." }),
  service: ServiceName.annotate({ description: "Service that owns the checked endpoint." }),
  url: Schema.String.annotate({ description: "Checked host-facing URL." }),
  verdict: ScanVerdictSchema.annotate({
    description: "Readiness and ownership of the observation; expected is neutral and has a user next step.",
  }),
  statusCode: Schema.optionalKey(Schema.Int).annotate({ description: "Observed HTTP response status." }),
  cause: Schema.optionalKey(ScanFailureCauseSchema).annotate({
    description:
      "Why the URL was unreachable: dns, connection, proxy, tls, timeout, upstream, or no-route. Absent when Lando could not tell.",
  }),
  message: Schema.optionalKey(Schema.String).annotate({ description: "Redacted result summary." }),
  detail: Schema.optionalKey(Schema.String).annotate({ description: "Redacted diagnostic detail." }),
  next: Schema.optionalKey(Schema.String).annotate({
    description:
      "Redacted next step for the user. On a lando-error check it is the same text as the LANDO_URL_UNREACHABLE warning's remediation. Absent when Lando has no advice.",
  }),
  listener: Schema.optionalKey(ListenerObservation).annotate({
    description:
      "TCP bindings observed in the service when an unreachable check targets its expected listener.",
  }),
}).annotate({
  identifier: "CheckResult",
  description: "An owner-classified HTTP check from the post-start scan or `lando check`.",
});
export type CheckResult = typeof CheckResult.Type;

/**
 * Certificate plan — leaf certs reserved for this service.
 */
export const CertificatePlan = Schema.Struct({
  /** Common name. */
  cn: CertificateName,
  /** Subject Alt Names. */
  sans: Schema.Array(CertificateName),
  /** CA id this cert was issued by. */
  caId: Schema.String,
});
export type CertificatePlan = typeof CertificatePlan.Type;

/** Leaf certificate request a `CertificateAuthority` decodes before it issues anything. */
export const CertificateSpec = Schema.Struct({
  cn: CertificateName.annotateKey({ description: "Common name of the leaf certificate." }),
  sans: Schema.Array(CertificateName).annotateKey({
    description: "Subject alternative names: DNS names, leftmost *. wildcards, or IP addresses.",
  }),
}).annotate({
  identifier: "CertificateSpec",
  title: "Certificate Spec",
  description: "Leaf certificate request names, validated before a certificate authority issues them.",
});
export type CertificateSpec = typeof CertificateSpec.Type;

/**
 * Dedicated hostname containers use to reach a debugger/IDE on the host.
 * Distinct from `host.lando.internal`, which stays on the host gateway for
 * cross-engine proxy routes and general host reachability.
 */
export const DEBUGGER_HOST_ALIAS = "debugger.lando.internal" as const;

/**
 * Compose/runtime sentinel the provider rewrites to the host gateway address
 * when creating the container. Keeps plans from guessing a numeric address.
 */
export const HOST_GATEWAY_TARGET = "host-gateway" as const;

/**
 * Host alias — extra `/etc/hosts` entry inside the service container.
 */
export const HostAliasPlan = Schema.Struct({
  hostname: HostAliasName,
  ip: Schema.String,
}).annotate({ description: "Additional hostname-to-IP mapping planned for a service container." });
export type HostAliasPlan = typeof HostAliasPlan.Type;

/**
 * Inter-service dependency.
 */
export const DependencyPlan = Schema.Struct({
  /** The service this one depends on. */
  service: ServiceName,
  /** How the dependency must be satisfied before this service starts. */
  condition: ServiceDependencyCondition,
  /** Whether a missing or failed dependency blocks this service. Planner resolves the default (`true`). */
  required: Schema.Boolean,
}).annotate({
  description:
    "Resolved dependency on another service, including the condition that must be satisfied and whether failure or absence blocks the dependent service.",
});
export type DependencyPlan = typeof DependencyPlan.Type;

/**
 * Per-app bridge network — the isolated network every service in an app joins
 * so intra-app service-name DNS (`<service>`) resolves.
 */
export const PerAppBridgePlan = Schema.Struct({
  /** Provider-visible per-app network name (e.g. `lando-<slug>`). */
  name: Schema.String,
  /** Driver (provider-specific; defaults to a bridge driver). */
  driver: Schema.optionalKey(Schema.String),
  /**
   * Extra per-service DNS aliases on this network, from a service's
   * `networks.default.aliases`. Every service also keeps its service name.
   */
  aliases: Schema.optionalKey(
    Schema.Record(ServiceName, Schema.Array(Schema.String)).annotate(userNamedKeys),
  ).annotate({
    description: "Extra per-service DNS aliases on the per-app bridge from networks.default.aliases.",
  }),
}).annotate({
  description:
    "Plan for the application-specific network, with its provider-visible name and optional extra service aliases.",
});
export type PerAppBridgePlan = typeof PerAppBridgePlan.Type;

/**
 * Shared cross-app network membership — how an app attaches to the
 * provider-owned shared network so sibling apps and global services (e.g. the
 * global Traefik proxy) can reach it via `<service>.<app>.internal`.
 *
 * The shared network is owned by the global app: app destroy removes the
 * per-app bridge but leaves the shared network in place.
 */
export const SharedNetworkMembershipPlan = Schema.Struct({
  /** Provider-owned shared cross-app network name (e.g. `lando_bridge_network`). */
  name: Schema.String,
  /**
   * Cross-app DNS aliases per service. Each service gets
   * `<service>.<app>.internal` so siblings and global services resolve it on
   * the shared network.
   */
  aliases: Schema.Record(ServiceName, Schema.Array(Schema.String)).annotate(userNamedKeys),
}).annotate({
  description:
    "Planned membership in a shared cross-application network, with the network name and DNS aliases for each service.",
});
export type SharedNetworkMembershipPlan = typeof SharedNetworkMembershipPlan.Type;

/**
 * A top-level Landofile network that at least one service joins, in addition
 * to the per-app bridge and shared network every service keeps.
 *
 * An external network already exists outside Lando: Lando joins it but never
 * creates, labels, or removes it. Any other authored network is private to the
 * app: Lando creates it with app ownership labels under a Lando-generated name
 * and removes it with the app.
 */
export const AuthoredNetworkPlan = Schema.Struct({
  key: Schema.String.annotate({ description: "Key under the Landofile's top-level networks: mapping." }),
  name: Schema.String.annotate({ description: "Provider-visible network name." }),
  external: Schema.Boolean.annotate({
    description: "Whether the network exists outside Lando; Lando joins it but never creates or removes it.",
  }),
  driver: Schema.optionalKey(Schema.String).annotate({
    description: "Driver for a network Lando creates; absent for external networks.",
  }),
  members: Schema.Record(
    ServiceName,
    Schema.Struct({
      aliases: Schema.Array(Schema.String).annotate({
        description: "DNS aliases: <service>.<slug>.internal, then authored aliases.",
      }),
    }),
  ).annotate({
    ...userNamedKeys,
    description: "Services that join this network, keyed by service name.",
  }),
});
export type AuthoredNetworkPlan = typeof AuthoredNetworkPlan.Type;

/**
 * Networking plan — the per-app networking *intent*. Core defines the intent;
 * the `RuntimeProvider` realizes it: a nullable per-app bridge network plus
 * optional membership in the provider-owned shared cross-app network.
 *
 * `sharedNetworkMembership` is present when the selected provider advertises
 * `sharedCrossAppNetwork`; it is omitted for providers without shared
 * networking, which keeps cross-app features from silently depending on it.
 */
export const NetworkingPlan = Schema.Struct({
  /** The per-app bridge to create, or null for shared-only services such as the global app. */
  perAppBridge: Schema.NullOr(PerAppBridgePlan),
  /** Shared cross-app network membership, present when the app joins it. */
  sharedNetworkMembership: Schema.optionalKey(SharedNetworkMembershipPlan),
  authoredNetworks: Schema.optionalKey(Schema.Array(AuthoredNetworkPlan)).annotate({
    description:
      "Top-level Landofile networks that services join in addition to the app and shared networks.",
  }),
}).annotate({
  description:
    "Resolved networking intent for an application: its per-app bridge (or none), optional shared network membership, and any additional authored networks.",
});
export type NetworkingPlan = typeof NetworkingPlan.Type;

// Provider capabilities — the typed manifest of what a provider can do.

export const HostProxyContainerTarget = Schema.Union([
  Schema.Struct({
    os: Schema.Literal("linux").annotateKey({
      description: "Container operating system.",
    }),
    arch: Schema.Literal("x64").annotateKey({
      description: "x64 container CPU architecture.",
    }),
  }),
  Schema.Struct({
    os: Schema.Literal("linux").annotateKey({
      description: "Container operating system.",
    }),
    arch: Schema.Literal("arm64").annotateKey({
      description: "arm64 container CPU architecture.",
    }),
  }),
]).annotate({
  identifier: "HostProxyContainerTarget",
  title: "Host Proxy Container Target",
  description: "Linux container architecture eligible for the host-proxy shim.",
});
export type HostProxyContainerTarget = typeof HostProxyContainerTarget.Type;

export const HostProxyGatewayHostname = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(HOST_PROXY_GATEWAY_HOSTNAME_PATTERN, {
      message: "Expected a non-empty hostname without scheme, port, or path.",
    }),
  ),
).annotate({
  identifier: "HostProxyGatewayHostname",
  title: "Host Proxy Gateway Hostname",
  description: "Provider DNS hostname that Linux containers use to reach the host TCP gateway.",
});
export type HostProxyGatewayHostname = typeof HostProxyGatewayHostname.Type;

export const HostProxyProviderCapabilities = Schema.Struct({
  /** Linux container targets eligible for the host-proxy shim. */
  containerTargets: Schema.Array(HostProxyContainerTarget).annotate({
    title: "Host Proxy Container Targets",
    description: "Linux container targets the provider can run for host-proxy shim dispatch.",
  }),
  /** Hostname for TCP host-gateway transport from Linux containers on VM-backed hosts. */
  tcpHostGateway: Schema.optionalKey(HostProxyGatewayHostname).annotate({
    title: "Host Proxy TCP Host Gateway",
    description: "Provider DNS hostname used for host-proxy TCP host-gateway transport.",
  }),
}).annotate({
  identifier: "HostProxyProviderCapabilities",
  title: "Host Proxy Provider Capabilities",
  description: "Structured host-proxy transport capabilities declared by a runtime provider.",
});
export type HostProxyProviderCapabilities = typeof HostProxyProviderCapabilities.Type;

export const ProviderCapabilities = Schema.Struct({
  agentSocket: Schema.optionalKey(AgentSocketProviderCapabilities).annotate({
    description:
      "Agent socket delivery supported by this provider; omission means forwarding is unsupported.",
  }),
  artifactBuild: Schema.Boolean,
  artifactPull: Schema.Boolean,
  buildSecrets: Schema.Boolean.annotate({
    description:
      "Whether an image build can read secrets by id without keeping them in the image (`ArtifactBuildRequest.secrets`).",
    [SchemaNotCredentialAnnotationId]: true,
  }),
  buildSsh: Schema.Boolean,
  multiServiceApply: Schema.Boolean,
  serviceExec: Schema.Boolean,
  ephemeralServiceRun: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether the provider runs a command in a temporary container created from a planned service (`runEphemeralService`); omission means unsupported.",
  }),
  dataRootResources: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Lists and removes containers and networks by their data-root label; omission means unsupported.",
  }),
  privateStorageReclaim: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Reports and removes dangling anonymous volumes and untagged image chains in the provider's own private runtime storage; omission means unsupported.",
  }),
  serviceInit: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether native service init is supported; omission means unsupported.",
  }),
  parkedServices: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether the provider can run a service parked, holding its container with Lando's process instead of the service's own; omission means unsupported.",
  }),
  serviceLogs: Schema.Boolean,
  serviceLogSources: Schema.Boolean,
  serviceHealth: Schema.Literals(["native", "lando", "none"]).annotate({
    description:
      "Who schedules native container healthchecks: `native` means the engine or its runtime service schedules them, `lando` means Lando schedules them, and `none` means nothing schedules them, so inspected native health is not evidence.",
  }),
  hostReachability: Schema.Literals(["native", "emulated", "none"]),
  sharedCrossAppNetwork: Schema.Boolean,
  authoredNetworks: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether the provider realizes authored network attachments and aliases; omission means unsupported.",
  }),
  appNetworkAttach: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether the provider can join a running service to another app's private network with DNS aliases, and leave it again, without recreating either; omission means unsupported.",
  }),
  persistentStorage: Schema.Boolean,
  bindMounts: Schema.Boolean,
  bindMountPerformance: Schema.Literals(["native", "slow", "none"]),
  fileSyncTargets: Schema.optionalKey(Schema.Literal("prepared-volume")).annotate({
    description: "Provider implements preparation and inspection of owned file-sync volume targets.",
  }),
  secretFiles: Schema.optionalKey(Schema.Literals(["none", "writable-root", "any-root"])).annotate({
    title: "Secret Files",
    description:
      "Where the provider can write secret files before a container starts: any-root includes a read-only root filesystem and a path beneath a tmpfs, writable-root includes neither, and none (or omission) means unsupported.",
    [SchemaNotCredentialAnnotationId]: true,
  }),
  copyOnWriteAppRoot: Schema.Boolean,
  serializesVolumeCopyUp: Schema.optionalKey(Schema.Boolean).annotate({
    title: "Serializes Volume Copy-Up",
    description:
      "Whether the provider serializes first-mount image copy-up into a named volume. Omission means serialization is not guaranteed.",
  }),
  volumeSnapshot: Schema.Literals(["native", "none"]),
  volumeArchive: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether the provider streams whole-volume archives and replaces volume contents in one staged operation; omission means unsupported.",
  }),
  volumeSubpath: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether a container can mount a directory inside a volume, which lets a volume's new contents be built in place before they are swapped in; omission means unsupported.",
  }),
  serviceFileCopy: Schema.Literals(["native", "exec", "none"]),
  artifactExport: Schema.Boolean,
  artifactImport: Schema.Boolean,
  ephemeralMounts: Schema.Boolean,
  hostPortPublish: Schema.Literals(["native", "proxy", "manual", "none"]),
  routeProvider: Schema.Boolean,
  tlsCertificates: Schema.Literals(["native", "lando", "none"]),
  rootless: Schema.Boolean,
  projectUserMapping: Schema.Literals(["userns-keep-id", "image-renumber", "unsupported"]).annotate({
    title: "Project User Mapping",
    description:
      "Whether the provider maps one container id to the host user for a service. userns-keep-id realizes keep-id:<uid>:<gid>; image-renumber realizes the catalog project user by renumbering it to the host ids in the derived image; unsupported keeps the historical identity behavior.",
  }),
  bindOwnership: Schema.Literals(["root-is-host-user", "host-ids", "userns-remap", "unknown"]).annotate({
    title: "Bind Ownership",
    description:
      "How files a container writes to a host bind appear on the host: host-ids for rootful engines, root-is-host-user for a rootless user namespace, userns-remap when a daemon user namespace stores subordinate host ids, unknown when the engine cannot be inspected.",
  }),
  privilegedServices: Schema.Boolean,
  architectureEmulation: Schema.Boolean.pipe(
    withDefaultKey(false, {
      description:
        "Whether the provider can run container images for a CPU architecture other than the host via emulation.",
    }),
  ).annotate({ title: "Architecture Emulation" }),
  composeSpec: Schema.Literals(["none", "portable", "native"]),
  composeKnobs: Schema.optionalKey(ComposeKnobCapabilities).annotate({
    title: "Compose Knobs",
    description: "Fail-closed support declaration for preserved Compose runtime knobs.",
  }),
  composeServiceFields: Schema.optionalKey(ComposeServiceFieldCapabilities).annotate({
    title: "Compose Service Fields",
    description: "Native-tier fail-closed support declaration for preserved Compose service-level fields.",
  }),
  composeProjectFields: Schema.optionalKey(ComposeProjectFieldCapabilities).annotate({
    title: "Compose Project Fields",
    description: "Native-tier fail-closed support declaration for preserved Compose project-level fields.",
  }),
  composePreservedPaths: Schema.optionalKey(ComposePreservedPathCapabilities).annotate({
    title: "Compose Preserved Paths",
    description:
      "Native-tier fail-closed support declaration for matrix-preserved Compose service descendants.",
  }),
  providerExtensions: Schema.Array(Schema.String),
  /** Structured host-proxy transport support declared by the provider. */
  hostProxy: Schema.optionalKey(HostProxyProviderCapabilities).annotate({
    title: "Host Proxy",
    description: "Structured provider-declared host-proxy transport capabilities.",
  }),
});
export type ProviderCapabilities = typeof ProviderCapabilities.Type;

export const IsolateMode = Schema.Literals(["full", "baked", "cwd"]);
export type IsolateMode = typeof IsolateMode.Type;

// AppRef — shared identity field across App, Global, and Scratch event scopes.
// Carries `kind` discriminator splitting the identifier namespace across user,
// global, and scratch apps.

export const AppRef = Schema.Struct({
  /** Identity namespace this app belongs to. */
  kind: Schema.Literals(["user", "global", "scratch"]),
  /** User slug, the literal `"global"`, or a scratch id. */
  id: Schema.String,
  /**
   * Materialized app root (user app root, `<userDataRoot>/global/`, or
   * `<userDataRoot>/scratch/<id>/root/`).
   */
  root: AbsolutePath,
}).annotate({
  description:
    "Application identity used by lifecycle and other app references. The kind distinguishes user, global and scratch applications, with their identifier and materialized root.",
});
export type AppRef = typeof AppRef.Type;
