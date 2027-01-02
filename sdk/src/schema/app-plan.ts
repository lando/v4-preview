import { Predicate, Schema } from "effect";

import { appIdentityKey } from "../digest/index.ts";
import { ArtifactBuildSpec, ArtifactRef } from "./artifacts.ts";
import { DatabaseConnection, KeyValueEndpoint, ServiceCreds } from "./database-connection.ts";
import { ServiceDotenvPlan } from "./dotenv-plan.ts";
import { EngineIdentity } from "./engine-identity.ts";
import { EQUALS_IN_ENVIRONMENT_NAME, isAssignableEnvironmentName } from "./environment-name.ts";
import { Environment } from "./environment-value.ts";
import { EventsPlan } from "./event-plan.ts";
import { FileSyncSessionSpec } from "./file-sync-engine.ts";
import { FileSyncPolicy } from "./file-sync-policy.ts";
import { isWildcardHostname } from "./hostname.ts";
import { ListenerAuthority } from "./listener.ts";
import { LogSource } from "./log-source.ts";
import { DataStorePlan, MountPlan } from "./mounts.ts";
import {
  type AuthoredNetworkPlan,
  CertificatePlan,
  DependencyPlan,
  EndpointPlan,
  HealthcheckPlan,
  HostAliasPlan,
  NetworkingPlan,
  RoutePlan,
  RouteRef,
  ScanPlan,
} from "./networking.ts";
import { PagePlan } from "./page-plan.ts";
import { landoNativeAppSlug, landoSharedCrossAppNetworkName, normalizeAppSlug } from "./physical-names.ts";
import {
  AbsoluteContainerPath,
  AbsolutePath,
  AppId,
  CommandSpec,
  PlanMetadata,
  PortNumber,
  PortablePath,
  ProjectUserExplanation,
  ProviderExtensionConfig,
  ProviderId,
  ServiceName,
  ServiceProcessUser,
  ServiceProjectUser,
} from "./primitives.ts";
import { BuildSecretPlan, SecretFilePlan } from "./secret-files.ts";
import { ServiceDataVersion } from "./service-data-version.ts";
import { SqliteTargetConfig } from "./sqlite.ts";
import { SHA256_HEX_PATTERN, patternString } from "./string-forms.ts";
import { userNamedKeys } from "./user-named-keys.ts";

// ServicePlan + AppPlan — the frozen, schema-validated, provider-neutral
// Description of what a provider must realize.

export const ServiceHomePlan = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("persisted").annotate({ description: "Lando generated a persistent home store." }),
    target: AbsoluteContainerPath.annotate({ description: "Resolved home directory inside the container." }),
    store: Schema.String.annotate({ description: "Generated home store name." }),
    user: Schema.optionalKey(Schema.String).annotate({
      description: "User principal whose home is persisted, when known.",
    }),
  }),
  Schema.Struct({
    state: Schema.Literal("authored").annotate({
      description: "An authored mount already covers the home directory.",
    }),
    target: AbsoluteContainerPath.annotate({ description: "Resolved home directory inside the container." }),
    mount: Schema.Literals(["volume", "bind", "tmpfs"]).annotate({
      description: "Kind of authored mount at the home target.",
    }),
  }),
  Schema.Struct({
    state: Schema.Literal("disabled").annotate({ description: "Home persistence was explicitly disabled." }),
  }),
  Schema.Struct({
    state: Schema.Literal("unknown").annotate({
      description: "No home store can be planned from the declared image identity.",
    }),
    reason: Schema.Literals(["custom-image", "no-identity", "undeclared-user"]).annotate({
      description: "Why the home directory is unknown.",
    }),
    user: Schema.optionalKey(Schema.String).annotate({
      description: "User principal whose home is unknown, when known.",
    }),
  }),
]).annotate({ identifier: "ServiceHomePlan", description: "Resolved service home persistence status." });
export type ServiceHomePlan = typeof ServiceHomePlan.Type;

export const ServicePullPolicy = Schema.Literals(["always", "never", "build"]).annotate({
  identifier: "ServicePullPolicy",
  title: "Service Pull Policy",
  description:
    "Image acquisition intent: always pulls on every start and rebuild, never uses only the local image, build runs the Compose build every time.",
});
export type ServicePullPolicy = typeof ServicePullPolicy.Type;

const ServicePlanFields = {
  name: ServiceName,
  type: Schema.String,
  serviceTypeId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))).annotate({
    description:
      "Canonical registry ID of the effective service-type declaration or composed inheritance chain.",
  }),
  provider: ProviderId,
  artifact: Schema.optionalKey(Schema.Union([ArtifactRef, ArtifactBuildSpec])),
  pullPolicy: Schema.optionalKey(ServicePullPolicy).annotate({
    description:
      "When the engine acquires the service image; absence pulls only a missing image on start and refreshes it on rebuild.",
  }),
  command: Schema.optionalKey(CommandSpec),
  entrypoint: Schema.optionalKey(CommandSpec),
  init: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Native container init for direct-child signal forwarding and orphan reaping; absence retains provider defaults.",
  }),
  parked: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "Lando's holding process runs in place of the service's entrypoint and command for this activation; set only by activation, never by a Landofile.",
  }),
  environment: Environment,
  user: Schema.optionalKey(Schema.String).annotate({
    description:
      "Composed build and process-user input; the final image USER and build key read it, while create-time identity reads processUser.",
  }),
  processUser: ServiceProcessUser.annotate({
    description:
      "Resolved main-process identity used for container creation, volume-root initialization, probes, and `lando info`.",
  }),
  projectUser: Schema.optionalKey(ServiceProjectUser).annotate({
    description:
      "Realized in-container identity whose files belong to the host user; only a provider that can map one id to the host user sets it. Execution identity reads only this field.",
  }),
  projectUserExplanation: Schema.optionalKey(ProjectUserExplanation).annotate({
    description:
      "Why no project user is realized for this service; absent when projectUser is present or the planner is not responsible.",
  }),
  home: Schema.optionalKey(ServiceHomePlan).annotate({
    description: "Resolved home status, always set by the planner; optional for hand-built plans.",
  }),
  workingDirectory: Schema.optionalKey(PortablePath),
  documentRoot: Schema.optionalKey(PortablePath).annotate({
    description:
      "Resolved directory the service serves files from; host mount preparation creates a missing document root below the app mount.",
  }),
  mounts: Schema.Array(MountPlan).annotate({
    description:
      "Every container mount, sorted shallow to deep with unique targets; the app-source bind has role app.",
  }),
  secretFiles: Schema.optionalKey(Schema.Array(SecretFilePlan)).annotate({
    description:
      "Secrets written into the container as files before it first starts; names where each value comes from, never the value.",
  }),
  buildSecrets: Schema.optionalKey(Schema.Array(BuildSecretPlan)).annotate({
    description:
      "Secrets the service's image build can read, sorted by id; names where each value comes from, never the value.",
  }),
  endpoints: Schema.Array(EndpointPlan),
  plannedPort: Schema.optionalKey(PortNumber).annotate({
    description:
      "Container listen port the service type planned for `service.port`, published to `services.<name>.port` when the service has no database connection.",
  }),
  keyValueEndpoint: Schema.optionalKey(KeyValueEndpoint).annotate({
    description:
      "Redis-protocol endpoint resolved by the service type, published as `services.<name>.connectionUrl`.",
  }),
  dotenv: Schema.optionalKey(ServiceDotenvPlan).annotate({
    description:
      "Dotenv file this service keeps settings in, with the file's values merged across every service that declares it. Absent when the service declares none.",
  }),
  routes: Schema.Array(RouteRef),
  dependsOn: Schema.Array(DependencyPlan),
  healthcheck: Schema.optionalKey(HealthcheckPlan),
  readiness: Schema.optionalKey(HealthcheckPlan).annotate({
    description:
      "Startup probe; defaults to healthcheck when absent. Ongoing native health uses healthcheck only.",
  }),
  readinessSource: Schema.optionalKey(Schema.Literals(["authored", "contributed"])).annotate({
    description:
      "Origin of explicit lifecycle readiness; absent for historical plans with unknown provenance.",
  }),
  listenerAuthority: Schema.optionalKey(ListenerAuthority).annotate({
    description: "Structured ownership and configuration advice for the planned listener.",
  }),
  dataVersion: Schema.optionalKey(ServiceDataVersion).annotate({
    description: "Database storage compatibility rules contributed by the service feature.",
  }),
  scanner: Schema.optionalKey(ScanPlan).annotate({
    description: "Fully resolved settings for this service's post-start URL scan.",
  }),
  logSources: Schema.optionalKey(Schema.Array(LogSource)),
  certs: Schema.optionalKey(CertificatePlan),
  hostAliases: Schema.Array(HostAliasPlan),
  metadata: PlanMetadata,
  provenance: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)).annotate({
    description: "Service-type resolution inputs and selected artifact, excluding source file contents.",
  }),
  extensions: ProviderExtensionConfig,
};
export const ServicePlan = Schema.Union([
  Schema.Struct({
    ...ServicePlanFields,
    sqlite: Schema.optionalKey(Schema.Never).annotate({
      description: "SQLite cannot coexist with database connections or non-SQL credentials.",
    }),
    connection: Schema.optionalKey(DatabaseConnection).annotate({
      description: "Canonical database connection resolved by the service type.",
    }),
    nonSqlCreds: Schema.optionalKey(Schema.Never).annotate({
      description: "Non-SQL credentials cannot coexist with a database connection.",
    }),
  }),
  Schema.Struct({
    ...ServicePlanFields,
    sqlite: Schema.optionalKey(Schema.Never).annotate({
      description: "SQLite cannot coexist with database connections or non-SQL credentials.",
    }),
    connection: Schema.optionalKey(Schema.Never),
    nonSqlCreds: ServiceCreds.annotate({
      description: "Published non-SQL credentials, mutually exclusive with a database connection.",
    }),
  }),
  Schema.Struct({
    ...ServicePlanFields,
    sqlite: SqliteTargetConfig.annotate({
      description: "File-backed SQLite database copied from the service's authored sqlite.path.",
    }),
    connection: Schema.optionalKey(Schema.Never),
    nonSqlCreds: Schema.optionalKey(Schema.Never),
  }),
]).annotate({
  description:
    "Resolved description of one service in an application plan. Includes its selected type, artifact, mounts, listeners, dependencies and configuration; it does not report whether the service is running.",
});
export type ServicePlan = typeof ServicePlan.Type;

/**
 * Provenance key stamped onto every service a planner feature materialized by
 * cloning a resolved parent. The writer (planning) and readers (SQL target
 * resolution, for one) share this key instead of re-spelling it.
 */
export const CLONED_SERVICE_PROVENANCE_KEY = "clonedBy" as const;

/**
 * The parent service a plan was cloned from, or `undefined` for an ordinary
 * authored service. A clone is a companion of its parent, never a meaningful
 * target on its own, so consumers that enumerate services for a purpose (SQL
 * databases, for one) skip the ones this reports.
 */
export const clonedServiceParent = (service: {
  readonly provenance?: Readonly<Record<string, unknown>> | undefined;
}): string | undefined => {
  const stamp = service.provenance?.[CLONED_SERVICE_PROVENANCE_KEY];
  if (!Predicate.isObject(stamp)) return undefined;
  const from = stamp.from;
  return typeof from === "string" && from.length > 0 ? from : undefined;
};

export const LANDO_SHARED_CROSS_APP_NETWORK = "lando_bridge_network" as const;

const perAppBridgeNetworkName = (slug: string): string => `lando-${slug}`.replace(/[^a-zA-Z0-9_.-]/gu, "-");

const serviceCrossAppAliases = (
  slug: string,
  serviceName: string,
  hostnames: ReadonlyArray<string> = [],
): ReadonlyArray<string> => Array.from(new Set([`${serviceName}.${slug}.internal`, ...hostnames]));

/**
 * Lando-generated name for an app-owned authored network. App slugs never
 * contain `_`, so the name cannot collide with any app's per-app bridge.
 */
export const landoAuthoredNetworkName = (slug: string, key: string): string => `lando-${slug}_${key}`;

/** Authored intent for one top-level Landofile network that services join. */
type AuthoredNetworkIntent = {
  readonly key: string;
  readonly external: boolean;
  /** Physical name of an external network; defaults to `key`. Owned networks always use a Lando name. */
  readonly name?: string | undefined;
  readonly driver?: string | undefined;
  /** Joined services and the aliases authored for each on this network. */
  readonly members: Readonly<Record<string, ReadonlyArray<string>>>;
};

/**
 * Build the typed `NetworkingPlan`: a private bridge unless explicitly disabled,
 * shared cross-app membership when the selected provider supports
 * `sharedCrossAppNetwork`, and the authored networks services join on top of
 * both. The planner emits this; providers consume it.
 */
export const landoNetworkingPlan = (input: {
  readonly slug: string;
  readonly identity?: Pick<AppIdentity, "dataRoot"> | undefined;
  readonly serviceNames: ReadonlyArray<string>;
  readonly sharedCrossAppNetwork: boolean;
  readonly perAppBridge?: boolean;
  readonly serviceHostnames?: Readonly<Record<string, ReadonlyArray<string>>> | undefined;
  /** Extra per-service aliases on the per-app bridge (`networks.default.aliases`). */
  readonly bridgeAliases?: Readonly<Record<string, ReadonlyArray<string>>> | undefined;
  readonly authoredNetworks?: ReadonlyArray<AuthoredNetworkIntent> | undefined;
}): NetworkingPlan => {
  const nativeSlug = landoNativeAppSlug(input);
  const bridgeAliases = Object.fromEntries(
    Object.entries(input.bridgeAliases ?? {}).filter(([, aliases]) => aliases.length > 0),
  );
  const perAppBridge =
    input.perAppBridge === false
      ? null
      : {
          name: perAppBridgeNetworkName(nativeSlug),
          driver: "bridge",
          ...(Object.keys(bridgeAliases).length === 0 ? {} : { aliases: bridgeAliases }),
        };
  const authoredNetworks = (input.authoredNetworks ?? []).map(
    (network): AuthoredNetworkPlan => ({
      key: network.key,
      name: network.external
        ? (network.name ?? network.key)
        : landoAuthoredNetworkName(nativeSlug, network.key),
      external: network.external,
      ...(network.external ? {} : { driver: network.driver ?? "bridge" }),
      members: Object.fromEntries(
        Object.entries(network.members).map(([service, aliases]) => [
          service,
          { aliases: serviceCrossAppAliases(input.slug, service, aliases) },
        ]),
      ),
    }),
  );
  const authored = authoredNetworks.length === 0 ? {} : { authoredNetworks };
  if (!input.sharedCrossAppNetwork) return { perAppBridge, ...authored };
  const aliases: Record<string, ReadonlyArray<string>> = {};
  for (const serviceName of input.serviceNames) {
    aliases[serviceName] = serviceCrossAppAliases(
      input.slug,
      serviceName,
      input.serviceHostnames?.[serviceName] ?? [],
    );
  }
  return {
    perAppBridge,
    sharedNetworkMembership: {
      name:
        input.identity?.dataRoot === undefined
          ? LANDO_SHARED_CROSS_APP_NETWORK
          : landoSharedCrossAppNetworkName(input.identity.dataRoot),
      aliases,
    },
    ...authored,
  };
};

export const landoAppNetworkName = (plan: Pick<AppPlan, "slug" | "networking">): string | undefined =>
  plan.networking === undefined ? perAppBridgeNetworkName(plan.slug) : plan.networking.perAppBridge?.name;

export const landoAppNetworkNames = (plan: Pick<AppPlan, "slug" | "networking">): ReadonlyArray<string> => {
  const name = landoAppNetworkName(plan);
  return name === undefined ? [] : [name];
};

/** Every network the plan attaches any service to: per-app bridge, shared network, then authored networks. */
export const landoNetworkNames = (plan: Pick<AppPlan, "slug" | "networking">): ReadonlyArray<string> => {
  if (plan.networking !== undefined) {
    const names = [...landoAppNetworkNames(plan)];
    if (plan.networking.sharedNetworkMembership !== undefined) {
      names.push(plan.networking.sharedNetworkMembership.name);
    }
    for (const network of plan.networking.authoredNetworks ?? []) names.push(network.name);
    return Array.from(new Set(names));
  }
  return Array.from(new Set([...landoAppNetworkNames(plan), LANDO_SHARED_CROSS_APP_NETWORK]));
};

/** Networks the app owns: the per-app bridge and every non-external authored network. */
export const landoOwnedNetworkNames = (plan: Pick<AppPlan, "slug" | "networking">): ReadonlyArray<string> =>
  Array.from(
    new Set([
      ...landoAppNetworkNames(plan),
      ...(plan.networking?.authoredNetworks ?? [])
        .filter((network) => !network.external)
        .map((network) => network.name),
    ]),
  );

/** Authored networks that exist outside Lando; Lando joins them but never creates or removes them. */
export const landoExternalNetworkNames = (plan: Pick<AppPlan, "networking">): ReadonlyArray<string> =>
  Array.from(
    new Set(
      (plan.networking?.authoredNetworks ?? [])
        .filter((network) => network.external)
        .map((network) => network.name),
    ),
  );

export const landoSharedNetworkName = (plan: Pick<AppPlan, "networking">): string | undefined =>
  plan.networking !== undefined
    ? plan.networking.sharedNetworkMembership?.name
    : LANDO_SHARED_CROSS_APP_NETWORK;

export const landoServiceNetworkAliases = (
  plan: Pick<AppPlan, "slug" | "networking">,
  service: Pick<ServicePlan, "name">,
): ReadonlyArray<string> => {
  if (plan.networking !== undefined) {
    const shared = plan.networking.sharedNetworkMembership;
    return shared === undefined
      ? []
      : serviceCrossAppAliases(plan.slug, service.name, shared.aliases[service.name]);
  }
  return serviceCrossAppAliases(plan.slug, service.name);
};

export const ServiceNetworkAttachment = Schema.Struct({
  name: Schema.String.annotate({ description: "Provider-visible name of the network the service joins." }),
  aliases: Schema.Array(Schema.String).annotate({
    description: "DNS aliases for this service on the network.",
  }),
}).annotate({
  identifier: "ServiceNetworkAttachment",
  description:
    "One realized service network attachment, including its physical network name and DNS aliases.",
});
export type ServiceNetworkAttachment = typeof ServiceNetworkAttachment.Type;

/**
 * The networks one service joins and its DNS aliases on each, in attachment
 * order: the per-app bridge (service name plus `networks.default.aliases`),
 * the shared network (`landoServiceNetworkAliases`), then each authored
 * network the service is a member of. This is the only derivation providers
 * use for container create, connect, fingerprint, and recreate checks.
 */
export const landoServiceNetworkAttachments = (
  plan: Pick<AppPlan, "slug" | "networking">,
  service: Pick<ServicePlan, "name">,
): ReadonlyArray<ServiceNetworkAttachment> => {
  const attachments: ServiceNetworkAttachment[] = [];
  const bridge = landoAppNetworkName(plan);
  const shared = landoSharedNetworkName(plan);
  if (bridge !== undefined) {
    attachments.push({
      name: bridge,
      aliases: Array.from(
        new Set([
          service.name,
          ...(shared === undefined ? [`${service.name}.${plan.slug}.internal`] : []),
          ...(plan.networking?.perAppBridge?.aliases?.[service.name] ?? []),
        ]),
      ),
    });
  }
  if (shared !== undefined)
    attachments.push({ name: shared, aliases: landoServiceNetworkAliases(plan, service) });
  for (const network of plan.networking?.authoredNetworks ?? []) {
    const member = network.members[service.name];
    if (member !== undefined) attachments.push({ name: network.name, aliases: member.aliases });
  }
  return attachments;
};

/**
 * DNS aliases the router carries on every app's private bridge so Lando
 * containers reach it by public names: the exact hostname of every planned
 * route of the given plans, lower-cased and deduplicated in plan and route
 * order. A wildcard route names no single host and contributes nothing.
 */
export const landoRouterNetworkAliases = (
  plans: ReadonlyArray<Pick<AppPlan, "routes">>,
): ReadonlyArray<string> =>
  Array.from(
    new Set(
      plans.flatMap((plan) =>
        plan.routes.flatMap((route) =>
          isWildcardHostname(route.hostname) ? [] : [route.hostname.toLowerCase()],
        ),
      ),
    ),
  );

/**
 * One file-sync session entry on an `AppPlan`.
 *
 * Emitted by `AppPlanner` when the selected provider declares
 * `bindMountPerformance: "slow"` and a service has at least one accelerated
 * mount. `engineId` names the `FileSyncEngine` plugin id (e.g. `"mutagen"`)
 * that should realize the session; `session` is the per-mount spec the
 * engine hands to `createSession` at app start.
 */
export const FileSyncPlan = Schema.Struct({
  engineId: Schema.String,
  session: Schema.suspend(
    (): Schema.Codec<FileSyncSessionSpec, typeof FileSyncSessionSpec.Encoded> => FileSyncSessionSpec,
  ).annotate({
    identifier: "FileSyncSessionSpec",
  }),
});
export type FileSyncPlan = typeof FileSyncPlan.Type;

/**
 * The one derivation behind {@link AppIdentity}'s `ownerKey` and `repoGroupKey`.
 *
 * `canonicalPath` MUST already be canonical (realpath-resolved); the planner
 * canonicalizes an app root before hashing it, and every other producer of an
 * ownership key — including volume labels written by a provider — derives it
 * from this function so one root always yields one key.
 * Scratch routes are the exception: they reserve `scratch:<unique scratch id>`
 * as the owner input because cwd forks share a source root and their configured
 * instance path need not be canonical or survive until orphan cleanup.
 */
export { appIdentityKey } from "../digest/index.ts";

/** Resolve ownership from a planned identity or an older plan's canonical root. */
export const planAppIdentity = (plan: Pick<AppPlan, "root" | "identity">): AppIdentity =>
  plan.identity ?? { appRoot: plan.root, ownerKey: appIdentityKey("owner", plan.root) };

export const AppIdentity = Schema.Struct({
  appRoot: AbsolutePath.annotate({ description: "Canonical root that owns this app instance." }),
  dataRoot: Schema.optionalKey(AbsolutePath).annotate({
    description: "Canonical Lando user data root whose state owns this app instance.",
  }),
  ownerKey: Schema.String.annotate({
    description: "Stable identity derived from the canonical app root.",
  }),
  repoGroupKey: Schema.optionalKey(Schema.String).annotate({
    description: "Stable identity shared by worktrees from one Git common directory.",
  }),
  dataName: Schema.optionalKey(Schema.String).annotate({
    description:
      "The app name this folder's persisted data was first created under. Volume names, volume ownership, and generated defaults stored in data (database names, passwords) follow it, so a renamed app keeps its data.",
  }),
});
export type AppIdentity = typeof AppIdentity.Type;

/**
 * The app id that owns a plan's persisted data. Plans recorded without a data name use their own
 * id, which is what their volumes were labeled with.
 */
export const planDataId = (plan: Pick<AppPlan, "id" | "root" | "identity">): AppId =>
  plan.identity?.dataName === undefined
    ? plan.id
    : AppId.make(normalizeAppSlug(plan.identity.dataName, plan.identity.appRoot));

/**
 * The topology, identity, and metadata an app plan describes, whether it was planned
 * from a Landofile or recorded by a provider after realizing it. Every provider seam
 * that only lowers or addresses services takes this shape, so a desired plan and an
 * applied record are both accepted without inventing absent invocation-time steps.
 *
 * Deliberately absent from the public JSON Schema registry: the published wire contracts
 * are `AppPlan`, `AppliedAppPlan` and `CurrentExecutableAppPlan`, and this shape only
 * exists to express what they share, so publishing it would invite validating against a
 * type no artifact is written as.
 */
const appPlanBaseFields = {
  valueModel: Schema.optionalKey(Schema.Literal(1)).annotate({
    description:
      "Environment descriptor model version; absence is historical observation only, never execution eligibility.",
  }),
  id: AppId.annotate({ description: "Stable application identifier." }),
  name: Schema.String.annotate({ description: "User-facing application name." }),
  slug: Schema.String.annotate({ description: "Normalized application runtime name." }),
  root: AbsolutePath.annotate({ description: "Canonical application root." }),
  identity: Schema.optionalKey(AppIdentity).annotate({
    description: "Canonical ownership and optional repository grouping identity.",
  }),
  provider: ProviderId.annotate({ description: "Provider selected to realize this application." }),
  services: Schema.Record(ServiceName, ServicePlan).annotate({
    ...userNamedKeys,
    description: "Service plans keyed by service name.",
  }),
  primaryService: Schema.optionalKey(ServiceName).annotate({
    description: "Elected app-wide default service, which may be outside a selected plan slice.",
  }),
  routes: Schema.Array(RoutePlan).annotate({ description: "Resolved application routes." }),
  pages: Schema.optionalKey(Schema.Array(PagePlan)).annotate({
    description:
      "Named pages `lando open` and `lando info` read. They describe no service, so a change to them alone replaces, restarts, and builds nothing. Omitted when the app names none.",
  }),
  /**
   * Typed per-app networking intent: the per-app bridge plus optional
   * shared cross-app network membership. Populated by the planner; omitted for
   * service-less apps and legacy/hand-built plans (providers then fall back to
   * slug-derived network names).
   */
  networking: Schema.optionalKey(NetworkingPlan).annotate({
    description: "Private bridge and shared network membership intent.",
  }),
  stores: Schema.Array(DataStorePlan).annotate({
    description: "Named data stores owned or referenced by this application.",
  }),
  /**
   * File-sync sessions auto-selected by the planner for accelerated mounts.
   * Empty when no file sync is needed (native bind-mount providers, or no
   * accelerated mounts on a slow provider).
   */
  fileSync: Schema.Array(FileSyncPlan).annotate({
    description: "File-sync sessions selected during planning.",
  }),
  fileSyncPolicy: Schema.optionalKey(FileSyncPolicy).annotate({
    description:
      "Recorded selection and per-service project-file policy; absent historical reasons are unknown.",
  }),
  committedLiteralDigests: Schema.optionalKey(Schema.Array(patternString(SHA256_HEX_PATTERN))).annotate({
    description:
      "Value-free SHA-256 digests of sensitive values written as literals in committed YAML Landofile layers; such values are masked only as whole tokens wherever they appear.",
  }),
  metadata: PlanMetadata.annotate({ description: "Plan provenance and resolution timestamp." }),
  extensions: ProviderExtensionConfig.annotate({ description: "Provider-specific extension intent." }),
  router: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.Boolean.annotate({ description: "Whether shared routing is enabled for this app." }),
      id: Schema.optionalKey(Schema.String).annotate({
        description: "Selected router contribution id for enabled routes; absent in legacy applied plans.",
      }),
    }),
  ).annotate({
    description:
      "Resolved router enablement and selected contribution identity; optional for legacy applied plans.",
  }),
  /**
   * Global-app services this app depends on at start, aggregated by the planner
   * (e.g. proxy routes require the global `traefik` service). The user-app start
   * path ensures these are running in the global app before bringing the app up.
   * Omitted when the app needs no global services.
   */
  requires: Schema.optionalKey(
    Schema.Struct({
      globalServices: Schema.Array(Schema.String),
    }),
  ).annotate({ description: "Global services that must be running before application start." }),
};
export const AppPlanBase = Schema.Struct(appPlanBaseFields).annotate({
  identifier: "AppPlanBase",
  description:
    "Topology, identity and metadata shared by a desired app plan and the record a provider keeps of realizing it.",
});
export type AppPlanBase = typeof AppPlanBase.Type;

const eventsPlanField = EventsPlan.annotate({
  description:
    "Effective event steps resolved from the current project and host configuration; every desired plan carries this field and provider applied state never records it.",
});

export const AppPlan = Schema.Struct({
  ...appPlanBaseFields,
  /**
   * Effective Landofile `events:` and `config.yml hostEvents` steps compiled by the
   * planner. Required, so a desired plan that runs no hooks says so with `{}`: a plan
   * without this field is applied state (`AppliedAppPlan`), and lifecycle operations
   * resolve Landofile events from the current Landofile, never from a provider record.
   */
  events: eventsPlanField,
}).annotate({
  description:
    "Provider-neutral plan for an application after its Landofile and service contributions have been resolved. Contains service plans, routes, data stores, networking and file-sync intent; it describes desired configuration rather than observed runtime state.",
});
export type AppPlan = typeof AppPlan.Type;

export const AppliedAppPlan = Schema.Struct({
  ...appPlanBaseFields,
  engineIdentity: Schema.optionalKey(EngineIdentity).annotate({
    description: "Engine that realized this plan, when the provider could identify it.",
  }),
}).annotate({
  identifier: "AppliedAppPlan",
  description: "Provider realization without invocation-time event hooks.",
});
export type AppliedAppPlan = typeof AppliedAppPlan.Type & { readonly events?: never };

/**
 * A plan whose provenance the reader does not know: a desired plan carries its event steps,
 * an applied record does not. Boundaries that must round-trip either variant (scratch destroy
 * payloads, tunnel start requests) use this union instead of assuming one. The desired member
 * comes first because decoding and encoding stop at the first member that applies, and the
 * applied shape would otherwise accept a desired plan and drop its events as excess properties.
 */
export const AnyAppPlan = Schema.Union([AppPlan, AppliedAppPlan]).annotate({
  identifier: "AnyAppPlan",
  description: "A desired plan or the applied record a provider kept of realizing it.",
});
export type AnyAppPlan = typeof AnyAppPlan.Type;

/**
 * The applied record for `plan`: the same topology without the invocation-time event
 * steps a provider never stores. This is the one projection of a desired plan onto
 * applied state; providers call it when they record what they realized.
 */
export const appliedPlanRecord = (
  plan: AppPlanBase & { readonly engineIdentity?: EngineIdentity },
): AppliedAppPlan => {
  if (!("events" in plan)) return plan;
  const { events: _events, ...record } = plan;
  return record;
};

/**
 * Plugins and features add service environment after authored validation, so the executable plan
 * repeats the name rule. Historical applied plans keep the broader `Environment` and stay readable.
 */
const executableServices = appPlanBaseFields.services.check(
  Schema.makeFilter(
    (services) =>
      Object.entries(services).flatMap(([name, service]) =>
        Object.keys(service.environment)
          .filter((key) => !isAssignableEnvironmentName(key))
          .map((key) => ({ path: [name, "environment", key], issue: EQUALS_IN_ENVIRONMENT_NAME.message })),
      ),
    { "lando/issue-reason": EQUALS_IN_ENVIRONMENT_NAME.reason },
  ),
);

export const CurrentExecutableAppPlan = Schema.Struct({
  ...appPlanBaseFields,
  services: executableServices,
  events: eventsPlanField,
  valueModel: Schema.Literal(1).annotate({
    description: "Required current descriptor model marker; never defaulted during decoding.",
  }),
}).annotate({
  identifier: "CurrentExecutableAppPlan",
  description: "Current plan eligible for creation after environment resolution.",
});
export type CurrentExecutableAppPlan = typeof CurrentExecutableAppPlan.Type;
