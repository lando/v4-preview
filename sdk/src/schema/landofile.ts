import { Effect, Schema, SchemaIssue, SchemaTransformation } from "effect";
import { numberText } from "../yaml/index.ts";

import { GpgAgentConfig, SshAgentConfig } from "./agent-forwarding.ts";
import { BuildBlock } from "./build-block.ts";
import { CommandAliasesShape } from "./command-aliases.ts";
import { ToolingWhenStopped } from "./compiled-tooling-task.ts";
import {
  ComposeSecretEntry,
  ExtensionRecord,
  PERMISSION_MODE,
  configGrantInput,
  secretGrantInput,
} from "./compose-grants.ts";
import { HealthcheckInput } from "./compose-healthcheck.ts";
import { COMPOSE_PORTS_DESCRIPTION, ComposeExposeField, ComposePortsField } from "./compose-ports.ts";
import {
  ComposeInitServiceField,
  ComposePullPolicyServiceField,
  ComposeServiceKnobFields,
  ComposeTmpfsServiceField,
} from "./compose-service-knobs.ts";
import { ComposeVolumesField } from "./compose-volumes.ts";
import { ServiceCredsConfig } from "./database-connection.ts";
import { DeprecationNotice } from "./deprecation.ts";
import { ServiceDotenvConfig } from "./dotenv.ts";
import { EndpointInput } from "./endpoint.ts";
import {
  ComposeEnvironmentInput,
  ToolingEnvironment,
  assignableEnvironmentNames,
} from "./environment-input.ts";
import { EnvironmentValue, SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { executionSite, executionSiteKey } from "./execution-site.ts";
import { HOST_ALIAS_NAME_PATTERN } from "./hostname.ts";
import { ContainerImageReference } from "./image-reference.ts";
import { LandofileEvents } from "./landofile-events.ts";
import { IncludeEntry, ToolingIncludeShape } from "./landofile-includes.ts";
import { LandofileInertFields } from "./landofile-inert-fields.ts";
import { isNpmSemverRange } from "./npm-semver-range.ts";
import { admitsSecretReference } from "./secret-site-annotation.ts";
import {
  CNF_SETTINGS_DESCRIPTION,
  CONF_SETTINGS_DESCRIPTION,
  CnfSettings,
  ConfSettings,
  INI_SETTINGS_DESCRIPTION,
  IniSettings,
} from "./settings.ts";

export { IncludeEntry, ToolingIncludeShape } from "./landofile-includes.ts";

import { StringImportRef } from "./landofile-reference.ts";
import { type LayerMergeRule, layerMerge } from "./layer-merge.ts";
import { LogSourceInput } from "./log-source.ts";
import { mapInputWithPrecheck } from "./map-input.ts";
import { StorageScope } from "./mounts.ts";
import { ScannerConfig } from "./networking.ts";
import {
  AbsoluteContainerPath,
  CommandSpec,
  ContainerUser,
  PortNumber,
  PortablePath,
  ProviderExtensionConfig,
  ProviderId,
  ServiceName,
  ToolingVarLiteral,
} from "./primitives.ts";
import { indexedPropertyNameCheck, propertyNameCheckedRecord } from "./property-name-check.ts";
import { RouterConfig } from "./proxy.ts";
import { DatasetBinding, RemoteConfig } from "./remote-sync.ts";
import { RouteFilter } from "./route-filter.ts";
import { ScheduleConfig } from "./schedule.ts";
import { ServiceDependencyCondition as ServiceDependencyConditionSchema } from "./service-dependency.ts";
import { SqliteTargetConfig } from "./sqlite.ts";
import { ToolingAuthoredInputFields } from "./tooling-input.ts";
import { toolingTaskStringConstraints } from "./tooling-task-string.ts";
import { userNamedKeys } from "./user-named-keys.ts";

export { ToolingArgShape, ToolingFlagShape } from "./tooling-input.ts";

// Landofile input shape — what a user authors (services:, routes:, etc.).
const REPLACE = { kind: "replace" } as const;
const ROUTE_MERGE = {
  kind: "keyed",
  identity: "route-match",
  whenUnkeyed: "replace",
  onMatch: "merge",
} as const;
const DEPENDENCY_MERGE = {
  kind: "keyed",
  identity: "dependency-service",
  whenUnkeyed: "replace",
  onMatch: "merge",
} as const;
const keyedMerge = (identity: Extract<LayerMergeRule, { kind: "keyed" }>["identity"]): LayerMergeRule => ({
  kind: "keyed",
  identity,
  whenUnkeyed: "replace",
  onMatch: "merge",
});

export { BuildBlock } from "./build-block.ts";
export { EndpointInput } from "./endpoint.ts";
export { ServiceDependencyCondition } from "./service-dependency.ts";

/** Route input as authored under `services.<name>.routes` (or top-level `proxy:`). */
export const RouteObjectInput = Schema.Struct({
  hostname: Schema.String.annotateKey({
    description: "Host pattern only, without a port or path; use endpoint and pathPrefix for those.",
  }),
  scheme: Schema.optionalKey(Schema.Literals(["http", "https", "both"])).annotateKey({
    description: "HTTP or HTTPS schemes served by this route.",
  }),
  endpoint: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])).annotateKey({
    description:
      "Target endpoint name or container port (1 to 65535). An unused numeric port declares internal HTTP unless a known TCP or UDP listener conflicts. A string selects by name.",
  }),
  pathPrefix: Schema.optionalKey(Schema.String).annotateKey({
    description: "Request path prefix to match, beginning with / and without a query string or fragment.",
  }),
  filters: Schema.optionalKey(
    layerMerge(Schema.Array(RouteFilter), {
      kind: "keyed",
      identity: "filter-name-or-kind",
      whenUnkeyed: "replace",
      onMatch: "replace-on-kind-change",
    }),
  ).annotateKey({
    description: "Ordered provider-neutral route filters; names identify filters across layers.",
  }),
}).annotate({
  identifier: "RouteObjectInput",
  title: "Route Object Input",
  description: "Expanded authored route with optional ordered filters.",
});
export type RouteObjectInput = typeof RouteObjectInput.Type;

export const RouteInput = Schema.Union([Schema.NonEmptyString, RouteObjectInput]).annotate({
  identifier: "RouteInput",
  description:
    "Landofile route declaration, written as a nonempty shorthand string or an object specifying a hostname and optionally a scheme, target endpoint, path prefix and filters.",
  expected: "a non-empty route shorthand string or route object",
  message: "Expected a non-empty route shorthand string or route object",
});
export type RouteInput = typeof RouteInput.Type;

/** Mount input — short ("./src:/app") or expanded form. */
const MOUNT_INPUT_DESCRIPTION =
  "Service mount as a short source:target string or an expanded bind, tmpfs, volume, or inline object.";

const InlineMountInput = Schema.Struct({
  type: Schema.Literal("inline").annotate({
    description: "Mount kind: inline for a read-only file whose text is written in the Landofile.",
  }),
  target: Schema.String.annotate({ description: "Absolute in-container path of the file." }),
  content: Schema.String.annotate({
    description:
      "Text of the file, at most 64 KiB; {{ ... }} expressions work, and secret references are refused.",
  }),
  mode: Schema.optionalKey(PERMISSION_MODE).annotate({
    description:
      "File permissions as an octal integer or string from 0400 to 0555 with no write bits; defaults to 0444.",
  }),
});

export const MountInput = Schema.Union([
  Schema.String,
  Schema.Struct({
    type: Schema.optionalKey(Schema.Literals(["bind", "tmpfs", "volume"])).annotate({
      description:
        "Mount kind: bind for a host path, volume for a named volume, or tmpfs for an in-memory filesystem.",
    }),
    source: Schema.optionalKey(Schema.String).annotate({
      description: "Host path or named volume that backs the mount; omitted for tmpfs.",
    }),
    target: Schema.String.annotate({
      description: "Absolute in-container path where the mount is attached.",
    }),
    readOnly: Schema.optionalKey(Schema.Boolean).annotate({
      description: "When true, the mount is read-only inside the container.",
    }),
    createHostPath: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Bind mounts only: set to false to require an existing host path.",
    }),
    excludes: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description:
        "Bind mounts only: paths beneath the bind that become service-owned volume shadows. Use includes instead of ! entries.",
    }),
    includes: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description:
        "Bind mounts only: exact paths cancel excludes; literal relative paths nested beneath a shadow reopen host directories. No ! entries or glob patterns.",
    }),
  }),
  InlineMountInput,
]).annotate({ description: MOUNT_INPUT_DESCRIPTION, expected: "a source:target string or a mount object" });
export type MountInput = typeof MountInput.Type;

/** Storage input — named volume reference. */
const STORAGE_INPUT_DESCRIPTION =
  "Named data or cache volume as a short target path or an expanded store object with optional scope, kind, and key.";
export const StorageInput = Schema.Union([
  Schema.String,
  Schema.Struct({
    store: Schema.String.annotate({
      description: "Named store identity used to share or distinguish volumes across mounts.",
    }),
    target: Schema.String.annotate({
      description: "Absolute in-container path where the store is mounted.",
    }),
    readOnly: Schema.optionalKey(Schema.Boolean).annotate({
      description: "When true, the storage mount is read-only inside the container.",
    }),
    scope: Schema.optionalKey(StorageScope).annotate({
      description: "Lifetime for the store: service, app, or global.",
    }),
    kind: Schema.optionalKey(Schema.Literals(["data", "cache"])).annotate({
      description: 'Store durability class: "data" for persistent volumes or "cache" for disposable caches.',
    }),
    key: Schema.optionalKey(Schema.String).annotate({
      description:
        "Optional disambiguating key within the store scope when multiple mounts share a store name.",
    }),
  }),
]).annotate({ description: STORAGE_INPUT_DESCRIPTION, expected: "a target path string or a storage object" });
export type StorageInput = typeof StorageInput.Type;

export { HealthcheckInput } from "./compose-healthcheck.ts";

export const ServiceDependency = Schema.Struct({
  service: Schema.String.annotate({
    description: "Name of the service this dependency refers to.",
  }),
  condition: Schema.optionalKey(ServiceDependencyConditionSchema).annotate({
    description:
      "When the dependency is considered satisfied: service_started, service_healthy, or service_completed_successfully.",
  }),
  required: Schema.optionalKey(Schema.Boolean).annotate({
    description: "When false, a missing dependency does not fail start; defaults to true.",
  }),
  restart: Schema.optionalKey(Schema.Boolean).annotate({
    description: "When true, restart this service if the dependency restarts.",
  }),
}).annotate({
  identifier: "ServiceDependency",
  title: "Service Dependency",
  description:
    "A single inter-service dependency with its optional Compose condition, required, and restart flags.",
});
export type ServiceDependency = typeof ServiceDependency.Type;

const ServiceDependencyInput = Schema.Struct({
  condition: ServiceDependencyConditionSchema.annotate({
    description:
      "When the dependency is considered satisfied: service_started, service_healthy, or service_completed_successfully.",
  }),
  required: Schema.optionalKey(Schema.Boolean).annotate({
    description: "When false, a missing dependency does not fail start; defaults to true.",
  }),
  restart: Schema.optionalKey(Schema.Boolean).annotate({
    description: "When true, restart this service if the dependency restarts.",
  }),
});

const RESERVED_KEY_PROPERTY_NAMES = { not: { const: "__proto__" } } as const;

const ReservedDependencyMapInput = Schema.Record(Schema.String, ServiceDependencyInput).annotate(
  userNamedKeys,
);

const reservedMapKeyFailure = (input: unknown) =>
  Effect.fail(
    new SchemaIssue.InvalidValue(
      {
        message: 'The key "__proto__" is reserved and cannot be used in a Landofile map; choose another key.',
      },
      input,
    ),
  );

const reservedMapKeyCheck = Schema.makeFilter(
  (input: unknown) => !(typeof input === "object" && input !== null && Object.hasOwn(input, "__proto__")),
  {
    message: 'The key "__proto__" is reserved and cannot be used in a Landofile map; choose another key.',
    toJsonSchema: () => ({ propertyNames: RESERVED_KEY_PROPERTY_NAMES }),
  },
);

const StringRecord = Schema.Record(Schema.String, Schema.String);
const ComposeScalarRecord = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
);

const ServiceDependencyInputRecord = mapInputWithPrecheck(ReservedDependencyMapInput, reservedMapKeyCheck);

const ComposeScalarMapInput = mapInputWithPrecheck(
  ComposeScalarRecord,
  reservedMapKeyCheck,
  Schema.Record(
    ComposeScalarRecord.key,
    Schema.Union(
      ComposeScalarRecord.value.members.map((member) => (member === Schema.Number ? Schema.Finite : member)),
    ),
  ),
);

const COMPOSE_LABELS_DESCRIPTION =
  "Service labels as a map or a Compose-style KEY=value list; canonicalized to a map, with null and bare entries becoming empty strings.";

const ComposeLabelsInput = Schema.Union([ComposeScalarMapInput, Schema.Array(Schema.String)])
  .annotate({ description: COMPOSE_LABELS_DESCRIPTION })
  .pipe(
    Schema.decodeTo(
      StringRecord,
      SchemaTransformation.transformEffect({
        decode: (input, _options) => {
          if (!Array.isArray(input)) {
            return Effect.succeed(
              Object.fromEntries(
                Object.entries(input).map(([key, value]) => [
                  key,
                  value === null ? "" : typeof value === "number" ? numberText(value) : String(value),
                ]),
              ),
            );
          }
          const record = Object.fromEntries(
            input.map((entry) => {
              const separator = entry.indexOf("=");
              return separator < 0 ? [entry, ""] : [entry.slice(0, separator), entry.slice(separator + 1)];
            }),
          );
          if (Object.hasOwn(record, "__proto__")) return reservedMapKeyFailure(record);
          return Effect.succeed(record);
        },
        encode: (record) => Effect.succeed(record),
      }),
    ),
  )
  .annotate({ description: COMPOSE_LABELS_DESCRIPTION });

const COMPOSE_ENV_FILE_DESCRIPTION =
  "One or more env-file paths (string or list) whose KEY=value lines seed the service environment.";

const ComposeEnvFileInput = Schema.Union([Schema.String, Schema.Array(Schema.String)])
  .annotate({ description: COMPOSE_ENV_FILE_DESCRIPTION })
  .pipe(
    Schema.decodeTo(
      Schema.Array(Schema.String),
      SchemaTransformation.transform({
        decode: (input) => (typeof input === "string" ? [input] : input),
        encode: (list) => list,
      }),
    ),
  )
  .annotate({ description: COMPOSE_ENV_FILE_DESCRIPTION });

const TOP_LEVEL_ENV_FILE_DESCRIPTION =
  "One or more app-root-relative env-file paths loaded into every service of this app, below each service's own env_file and environment; a later file wins.";

const TopLevelEnvFileInput = Schema.Union([Schema.String, Schema.Array(Schema.String)])
  .annotate({
    description: TOP_LEVEL_ENV_FILE_DESCRIPTION,
  })
  .pipe(
    Schema.decodeTo(
      Schema.Array(Schema.String),
      SchemaTransformation.transform({
        decode: (input) => (typeof input === "string" ? [input] : input),
        encode: (paths) => paths,
      }),
    ),
  )
  .annotate({ description: TOP_LEVEL_ENV_FILE_DESCRIPTION });

const LandofileServiceDefaults = Schema.Struct({
  env_file: Schema.optionalKey(TopLevelEnvFileInput),
}).annotate({
  identifier: "LandofileServiceDefaults",
  title: "Landofile Service Defaults",
  description:
    "Cross-service defaults in the Landofile. Keys use the same spelling as on a service; env_file applies below each service's own env_file and environment.",
});

const COMPOSE_DEPENDS_ON_DESCRIPTION =
  "Inter-service dependencies as a service-name list or a Compose condition-map; canonicalized to structured entries.";

const ComposeDependsOnInput = Schema.Union([
  layerMerge(Schema.Array(Schema.String), DEPENDENCY_MERGE),
  layerMerge(ServiceDependencyInputRecord, DEPENDENCY_MERGE),
])
  .annotate({ description: COMPOSE_DEPENDS_ON_DESCRIPTION })
  .pipe(
    Schema.decodeTo(
      layerMerge(Schema.Array(ServiceDependency), DEPENDENCY_MERGE),
      SchemaTransformation.transformEffect({
        decode: (input) => {
          if (Array.isArray(input)) {
            return Effect.succeed(input.map((service) => ({ service })));
          }
          return Effect.succeed(Object.entries(input).map(([service, spec]) => ({ service, ...spec })));
        },
        encode: (deps: ReadonlyArray<ServiceDependency>, _options) => {
          const allBare = deps.every(
            (dep) => dep.condition === undefined && dep.required === undefined && dep.restart === undefined,
          );
          if (allBare) return Effect.succeed(deps.map((dep) => dep.service));
          const reserved = deps.find((dep) => dep.service === "__proto__");
          if (reserved !== undefined) {
            return Effect.fail(
              new SchemaIssue.InvalidValue(
                {
                  message:
                    'The dependency service "__proto__" cannot be encoded as a map key; choose another service name.',
                },
                deps,
              ),
            );
          }
          return Effect.succeed(
            Object.fromEntries(
              deps.map((dep) => {
                const { service, ...rest } = dep;
                return [service, { ...rest, condition: rest.condition ?? "service_started" }];
              }),
            ),
          );
        },
      }),
    ),
  )
  .pipe((schema) => layerMerge(schema, DEPENDENCY_MERGE))
  .annotate({ description: COMPOSE_DEPENDS_ON_DESCRIPTION });

const ComposeNetworkAttachment = Schema.StructWithRest(
  Schema.Struct({
    aliases: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: "Additional DNS names for this service on the attached network.",
    }),
  }),
  [ExtensionRecord],
);

const ComposeNetworkAttachmentRecord = Schema.Record(Schema.String, ComposeNetworkAttachment).annotate(
  userNamedKeys,
);

const COMPOSE_NETWORKS_DESCRIPTION =
  "Extra networks this service joins, as a name list or long mapping keyed by a top-level networks: entry or default (the app network). Membership is additive: the service always stays on its app network. aliases add DNS names on that network; address and interface settings are rejected. Normalized into AppPlan.networking, with no preserved Compose copy. Attachment x-* keys remain inert metadata.";

const ComposeNetworksInput = Schema.Union([
  Schema.Array(Schema.String),
  Schema.Record(Schema.String, Schema.Union([ComposeNetworkAttachment, Schema.Null])).annotate(userNamedKeys),
])
  .annotate({ description: COMPOSE_NETWORKS_DESCRIPTION })
  .pipe(
    Schema.decodeTo(
      ComposeNetworkAttachmentRecord,
      SchemaTransformation.transform({
        decode: (input) =>
          Array.isArray(input)
            ? Object.fromEntries(input.map((name) => [name, {}]))
            : Object.fromEntries(Object.entries(input).map(([name, attachment]) => [name, attachment ?? {}])),
        encode: (attachments) => attachments,
      }),
    ),
  )
  .annotate({ description: COMPOSE_NETWORKS_DESCRIPTION });

const COMPOSE_CONFIGS_DESCRIPTION =
  "Service config grants as source-name strings or long entries; capability-checked and normalized into authored read-only file mounts in ServicePlan.mounts, honoring source, target (default /<name>), and numeric or octal-string mode. Lando mounts, storage, and tmpfs take precedence; duplicate Compose volume/config destinations are rejected.";

const COMPOSE_SECRETS_DESCRIPTION =
  "Secrets this service reads from files, as secret store references such as ${secret:NAME}, names of top-level secrets, or long entries; each becomes a file in the container, /run/secrets/<name> by default with mode 0444 and owner 0:0, written before the container first starts and never put in the environment.";

const SERVICE_CERTS_DESCRIPTION =
  "Leaf TLS certificate for this service: true issues one from the active certificate authority, false disables issuance, a path supplies a custom certificate, and an object supplies an explicit certificate and key. Separate from security.ca, which adds trusted certificate authorities.";

/** Certs input — leaf TLS toggle, custom certificate path, or explicit certificate and key pair. */
export const CertsInput = Schema.Union([
  Schema.Boolean,
  Schema.String,
  Schema.Struct({
    cert: Schema.String.annotate({
      description: "Path to a custom leaf certificate for this service.",
    }),
    key: Schema.String.annotate({
      description: "Path to the private key matching the custom leaf certificate.",
    }),
  }),
]).annotate({ description: SERVICE_CERTS_DESCRIPTION });
export type CertsInput = typeof CertsInput.Type;

const SERVICE_SECURITY_DESCRIPTION =
  "Additional CA paths and per-service overrides for inheriting host network CA and proxy settings.";

/** Trusted CA path or import reference used under `services.<name>.security.ca`. */
export const CaInput = Schema.Union([Schema.String, StringImportRef]).annotate({
  acceptsImportRef: true,
  description:
    "Trusted CA certificate as a path string or an import reference for a service security.ca entry.",
});
export type CaInput = typeof CaInput.Type;

const ServiceSecurity = Schema.Struct({
  ca: Schema.optionalKey(layerMerge(Schema.Array(CaInput), REPLACE)).annotate({
    description: "Additional CA certificate paths for this service.",
  }),
  inheritNetworkCa: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Override whether this service inherits host network CA certificates.",
  }),
  inheritNetworkProxy: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Override whether this service inherits host network proxy settings.",
  }),
});

const ServiceSecurityCaAlias = Schema.Union([CaInput, layerMerge(Schema.Array(CaInput), REPLACE)]);
const Forbidden = Schema.optionalKey(Schema.Never);

const ServiceSecurityInput = Schema.Union([
  Schema.Struct({
    ca: Schema.optionalKey(layerMerge(Schema.Array(CaInput), REPLACE)).annotate({
      description: "Additional CA certificate paths for this service.",
    }),
    cas: Forbidden,
    "certificate-authority": Forbidden,
    "certificate-authorities": Forbidden,
    inheritNetworkCa: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Override whether this service inherits host network CA certificates.",
    }),
    inheritNetworkProxy: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Override whether this service inherits host network proxy settings.",
    }),
  }),
  Schema.Struct({
    ca: Forbidden,
    cas: ServiceSecurityCaAlias.annotate({
      description: "Additional CA certificate paths for this service (alias of ca).",
    }),
    "certificate-authority": Forbidden,
    "certificate-authorities": Forbidden,
    inheritNetworkCa: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Override whether this service inherits host network CA certificates.",
    }),
    inheritNetworkProxy: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Override whether this service inherits host network proxy settings.",
    }),
  }),
  Schema.Struct({
    ca: Forbidden,
    cas: Forbidden,
    "certificate-authority": ServiceSecurityCaAlias.annotate({
      description: "Additional CA certificate paths for this service (alias of ca).",
    }),
    "certificate-authorities": Forbidden,
    inheritNetworkCa: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Override whether this service inherits host network CA certificates.",
    }),
    inheritNetworkProxy: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Override whether this service inherits host network proxy settings.",
    }),
  }),
  Schema.Struct({
    ca: Forbidden,
    cas: Forbidden,
    "certificate-authority": Forbidden,
    "certificate-authorities": ServiceSecurityCaAlias.annotate({
      description: "Additional CA certificate paths for this service (alias of ca).",
    }),
    inheritNetworkCa: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Override whether this service inherits host network CA certificates.",
    }),
    inheritNetworkProxy: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Override whether this service inherits host network proxy settings.",
    }),
  }),
]).annotate({ description: SERVICE_SECURITY_DESCRIPTION });

const ServiceSecurityField = ServiceSecurityInput.pipe(
  Schema.decodeTo(
    ServiceSecurity,
    SchemaTransformation.transform<typeof ServiceSecurity.Encoded, typeof ServiceSecurityInput.Type>({
      decode: (input) => {
        const {
          ca,
          cas,
          "certificate-authority": certificateAuthority,
          "certificate-authorities": certificateAuthorities,
          inheritNetworkCa,
          inheritNetworkProxy,
        } = input;
        const authoredCa = ca ?? cas ?? certificateAuthority ?? certificateAuthorities;
        return {
          ...(authoredCa === undefined ? {} : { ca: Array.isArray(authoredCa) ? authoredCa : [authoredCa] }),
          ...(inheritNetworkCa === undefined ? {} : { inheritNetworkCa }),
          ...(inheritNetworkProxy === undefined ? {} : { inheritNetworkProxy }),
        };
      },
      encode: (security) => security,
    }),
  ),
).annotate({ description: SERVICE_SECURITY_DESCRIPTION });

/**
 * Login credentials a catalog service may author under `services.<name>.creds`.
 * Every member is optional; the service type fills omitted members from its own defaults.
 */
export { ServiceCredsConfig } from "./database-connection.ts";

/**
 * App-relative file-backed configuration a catalog service may author under
 * `services.<name>.config` (e.g. a MySQL server config file or a Solr conf directory).
 */
export const ServiceFileConfig = Schema.Struct({
  server: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: "App-relative path to a regular file mounted read-only as the service's server config.",
  }),
  dir: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: "App-relative path to a directory mounted read-only as the service's config directory.",
  }),
}).annotate({
  identifier: "ServiceFileConfig",
  title: "Service File Config",
  description: "App-relative file-backed service configuration mounted read-only into the container.",
});
export type ServiceFileConfig = typeof ServiceFileConfig.Type;

/**
 * The additive object form of `services.<name>.composer`, selecting a Composer
 * release and the global Composer packages installed alongside it.
 */
export const PhpComposerConfig = Schema.Struct({
  version: Schema.optionalKey(Schema.String).annotate({
    description:
      "Composer major channel or exact checksum-pinned version; omitted selects the bundled release.",
  }),
  packages: Schema.optionalKey(Schema.Record(Schema.String, Schema.String).annotate(userNamedKeys)).annotate({
    description: "Global Composer packages installed at build time, package name to version constraint.",
  }),
}).annotate({
  identifier: "PhpComposerConfig",
  title: "Php Composer Config",
  description: "Composer release selection plus the global Composer packages installed with it.",
});
export type PhpComposerConfig = typeof PhpComposerConfig.Type;

/**
 * One `uploadDirs` entry: a webroot-relative directory that must not execute as
 * PHP. Only allowlisted characters enter server regexes; `*` stays within one
 * segment. Reject configuration injection and paths a server would normalize
 * away before making an execution decision.
 */
export const UPLOAD_DIR_PATTERN =
  /^(?!\/)(?!\*$)(?!.*\/\/)(?!.*\.\.)(?!.*\*\*)(?!.*\/$)(?!(?:^|.*\/)\.(?:\/|$))[A-Za-z0-9._/*-]+$/u;

export const isUploadDir = (value: string): boolean => UPLOAD_DIR_PATTERN.test(value);

export const UploadDir = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(UPLOAD_DIR_PATTERN, {
      message:
        "uploadDirs entries must be non-empty webroot-relative directory paths using letters, digits, '.', '_', '/', '-' and single-segment '*'. They cannot be a bare '*', start or end with '/', contain empty, '.' or '..' segments, contain '**', or include spaces or server metacharacters.",
    }),
  ),
).annotate({
  description: "Webroot-relative directory that holds user uploads and must never execute PHP.",
});
export type UploadDir = typeof UploadDir.Type;

// Grammar only: the service type knows which extensions exist, and names the closest one.
const PhpExtensionName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]*$/u, {
    message:
      "extensions entries are PHP extension names: a letter, then letters, digits, _ and -, such as soap or pdo_pgsql. Leave out versions and file names.",
  }),
).annotate({ description: "PHP extension name, such as soap, redis, or pdo_pgsql." });

/**
 * ServiceConfig — what a user authors under `services.<name>:` in a Landofile.
 * Covers the fields consumed by downstream provider logic.
 */
const AppMountEntry = Schema.String.check(
  Schema.makeFilter((entry) =>
    entry.startsWith("!")
      ? `Use includes: [${entry.slice(1)}] to keep ${entry.slice(1)}; \`!\` entries are not supported.`
      : undefined,
  ),
);

const AppMountObject = Schema.Struct({
  target: Schema.String.annotate({ description: "Container destination for application source." }),
  accelerate: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Allow automatic file-sync acceleration; false keeps an ordinary provider bind.",
  }),
  readOnly: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Mount application source read-only.",
  }),
  excludes: Schema.optionalKey(Schema.Array(AppMountEntry)).annotate({
    description: "Paths excluded from application source synchronization.",
  }),
  includes: Schema.optionalKey(Schema.Array(AppMountEntry)).annotate({
    description: "Excluded paths to include explicitly.",
  }),
});
const AppMountCanonical = Schema.Union([Schema.Literal(false), AppMountObject]);
const APP_MOUNT_DESCRIPTION =
  "Application source mount as a destination string or configuration object, or false to disable the app mount.";
export const AppMountInput = Schema.Union([
  Schema.String,
  Schema.Literal(false),
  AppMountObject.pipe(
    Schema.fieldsAssign({
      type: Schema.optionalKey(Schema.Never),
      source: Schema.optionalKey(Schema.Never),
    }),
  ),
])
  .annotate({
    identifier: "AppMountInput",
    description: APP_MOUNT_DESCRIPTION,
    expected: "false, a destination string, or an app-mount object",
    message: "Expected false, a destination string, or an app-mount object",
  })
  .pipe(
    Schema.decodeTo(
      AppMountCanonical,
      SchemaTransformation.transform({
        decode: (input) => (typeof input === "string" ? { target: input } : input),
        encode: (input) => input,
      }),
    ),
  )
  .annotate({ description: APP_MOUNT_DESCRIPTION });
export type AppMountInput = typeof AppMountInput.Type;

const ServiceConfigWithExtensions = Schema.StructWithRest(
  Schema.Struct({
    api: Schema.optionalKey(Schema.Literal(4)).annotate({
      description: "Landofile service API version; only 4 is accepted for Lando 4 services.",
    }),
    type: Schema.optionalKey(Schema.String).annotate({
      description:
        'Service type id, optionally versioned (for example "php:8.3" or "mariadb:10.6"). Defaults to "lando".',
    }),
    image: Schema.optionalKey(ContainerImageReference).annotate({
      description: "Container image reference used by the service.",
    }),
    build: Schema.optionalKey(BuildBlock),
    command: executionSiteKey(Schema.optionalKey(CommandSpec), "service-command").annotate({
      description: "Command executed when the service starts.",
    }),
    extraArgs: executionSiteKey(
      Schema.optionalKey(Schema.Array(Schema.String)),
      "service-extra-args",
    ).annotate({
      description:
        "Arguments appended to a supported service's default launcher. Each list item is one argument.",
    }),
    entrypoint: executionSiteKey(Schema.optionalKey(CommandSpec), "service-entrypoint").annotate({
      description: "Entrypoint used to launch the service container.",
    }),
    user: Schema.optionalKey(ContainerUser).annotate({
      description: "Container user used to run service processes.",
    }),
    projectUser: Schema.optionalKey(Schema.Union([Schema.Literal(false), Schema.String])).annotate({
      description:
        'In-container identity mapped to the host user for the app mount. Set false to opt out, or request a non-root numeric "<uid>:<gid>" pair or the project user name declared by the service type. If omitted, an authored root process user is not mapped; an authored non-root numeric pair takes precedence over the catalog default. A launcher-scoped catalog default requires the matching stock image, an opted-in launcher using the image entrypoint, no authored command or entrypoint, and a process user that is unset or equals the catalog account name. For a service eligible for mapping, an explicit request that cannot be mapped fails planning.',
    }),
    working_dir: Schema.optionalKey(PortablePath).annotate({
      description: "Container working directory for service processes.",
    }),
    bucket: Schema.optionalKey(Schema.String).annotate({
      description:
        "Bucket name created for an object-storage service, used verbatim. MinIO is the only built-in service that uses it.",
    }),
    sqlite: Schema.optionalKey(SqliteTargetConfig).annotate({
      description:
        "File-backed SQLite database relative to this service's app mount. Use db:import, db:export, db:snapshot, db:restore, and db:reset against the file.",
    }),
    persist: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        "Redis disk persistence: defaults to true; false disables durable storage, AOF, and RDB snapshots.",
    }),
    creds: Schema.optionalKey(ServiceCredsConfig).annotate({
      description: "Service login credentials used to provision or connect to the service.",
    }),
    config: Schema.optionalKey(ServiceFileConfig).annotate({
      description: "App-relative file-backed service configuration mounted read-only into the container.",
    }),
    hosts: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])).annotate({
      description: "Database hosts this admin UI connects to; a single hostname or a list of hostnames.",
    }),
    mailFrom: Schema.optionalKey(Schema.Union([Schema.Literal(false), Schema.Array(ServiceName)])).annotate({
      description:
        "Mailpit PHP senders: omitted selects every resolved PHP service, false selects none, and a list selects named PHP services in authored order with duplicates removed.",
    }),
    cores: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description:
        "Solr core names to precreate before solr-foreground; each name must be a plain directory segment.",
    }),
    port: Schema.optionalKey(PortNumber).annotate({
      description:
        "Primary container listen port (integer 1-65535). On raw lando and compose services, only supplies the value of {{ service.port }}; it does not configure the listener, an endpoint, publication, routing, or readiness.",
    }),
    consolePort: Schema.optionalKey(PortNumber).annotate({
      description:
        "MinIO console TCP port number (integer 1-65535); defaults to 9001, independently of the API port.",
    }),
    framework: Schema.optionalKey(Schema.String).annotate({
      description:
        "Framework preset selected by the service type (php, python, or ruby; for example fastapi, rails, sinatra, or wordpress). Presets supply overridable defaults; they do not start application servers.",
    }),
    packageRoot: Schema.optionalKey(Schema.String).annotate({
      description:
        "App-root-relative source directory for project-file inputs: bare Node infers the Node version from .nvmrc and package.json engines, and catalog Node types select the package manager from package.json (packageManager or devEngines.packageManager). It does not move the app mount or the container working directory. A nested package root contributes a preset node_modules exclude, except under Yarn Plug'n'Play. A custom image or replacement Compose build owns its toolchain and rejects an authored packageRoot.",
    }),
    packageCache: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        "Whether a catalog-owned Node service shares npm and pnpm downloads with other apps through Lando's package cache. Defaults to true; set false to keep downloads in the service home. Not allowed with a custom image or replacement build, which owns its toolchain.",
    }),
    webroot: Schema.optionalKey(PortablePath).annotate({
      description:
        "Root whose meaning and defaults are determined by the selected features: webservers use it as their document root; Ruby provides context only and does not start a server. An explicit value requires a final feature declaration of support. Relative paths resolve against the app mount. Built-in Ruby context is unavailable with appMount: false, while a webserver can still use an absolute container root without an app mount.",
    }),
    backend: Schema.optionalKey(Schema.String).annotate({
      description: "Name of the app service this cache or proxy fronts.",
    }),
    uploadDirs: Schema.optionalKey(Schema.Array(UploadDir)).annotate({
      description:
        "Webroot-relative directories that hold user uploads. Lando never runs PHP from them. Each path may use a single-segment '*' and cannot be a bare '*', start or end with '/', contain empty, '.' or '..' segments, contain '**', or include server metacharacters.",
    }),
    allowOverride: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        "Whether an Apache service (apache or php with via: apache) enables .htaccess overrides for its webroot.",
    }),
    composer: Schema.optionalKey(
      Schema.Union([Schema.Literal(false), Schema.String, PhpComposerConfig]),
    ).annotate({
      description:
        "PHP Composer selection: a major channel, an exact checksum-pinned version, false to skip install, or an object carrying a version and global packages.",
    }),
    globals: Schema.optionalKey(Schema.Record(Schema.String, Schema.String).annotate(userNamedKeys)).annotate(
      {
        description:
          "Global npm packages installed at build time, package name to version specifier; authored order is normalized.",
      },
    ),
    via: Schema.optionalKey(Schema.String).annotate({
      description: 'PHP serving mode: "apache" (default), "fpm", or "cli".',
    }),
    xdebug: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.String])).annotate({
      description:
        'PHP Xdebug selection: true installs with mode "debug", a comma-separated Xdebug 3 mode string, or false to skip install.',
    }),
    ini: Schema.optionalKey(IniSettings).annotate({ description: INI_SETTINGS_DESCRIPTION }),
    cnf: Schema.optionalKey(CnfSettings).annotate({ description: CNF_SETTINGS_DESCRIPTION }),
    conf: Schema.optionalKey(ConfSettings).annotate({ description: CONF_SETTINGS_DESCRIPTION }),
    extensions: Schema.optionalKey(
      layerMerge(Schema.Array(PhpExtensionName), keyedMerge("extension-name")),
    ).annotate({
      description:
        "PHP services: extra PHP extensions to install in the service image, by name (soap, redis, imagick). A higher Landofile layer adds names to the inherited list; !override replaces it and an empty list clears it.",
    }),
    xhprof: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal("trigger")])).annotate({
      description:
        'PHP services: profile with XHProf and send the results to this app\'s xhgui service. true profiles every web request, "trigger" only requests with an XHPROF_TRIGGER query parameter, POST field, or cookie. Switch between the two with lando xhprof on|off.',
    }),
    schedule: Schema.optionalKey(ScheduleConfig).annotate({
      description:
        "Scheduled jobs for this service. Lando compiles them into one <service>-schedule sidecar cloned from this service image and build. Mounts, environment, user, and networks are copied onto that sidecar.",
    }),
    dbClient: Schema.optionalKey(
      Schema.Union([Schema.Literal("auto"), Schema.Literal(false), Schema.String]),
    ).annotate({
      description:
        'PHP database client selection: "auto" detects database service families, false installs none, or "<family>:<version>" forces one client.',
    }),
    environment: Schema.optionalKey(ComposeEnvironmentInput),
    env_file: Schema.optionalKey(ComposeEnvFileInput),
    dotenv: Schema.optionalKey(ServiceDotenvConfig).annotate({
      description:
        "Settings Lando keeps in a fenced block of an app-relative dotenv file, such as .env, instead of this service's process environment. Values must be literal text after evaluation; a secret reference belongs under environment.",
    }),
    labels: Schema.optionalKey(ComposeLabelsInput),

    ...ComposeServiceKnobFields,
    init: ComposeInitServiceField,
    pull_policy: ComposePullPolicyServiceField,

    ports: Schema.optionalKey(ComposePortsField).annotate({
      description: COMPOSE_PORTS_DESCRIPTION,
    }),
    expose: Schema.optionalKey(ComposeExposeField),
    tmpfs: ComposeTmpfsServiceField,
    volumes: Schema.optionalKey(ComposeVolumesField).annotate({
      description:
        'Compose volumes as short strings ("./src:/app", "named:/data:ro", "/data") or long objects; host paths, named and anonymous volumes, and tmpfs normalize into the service mount list.',
    }),
    networks: Schema.optionalKey(ComposeNetworksInput).annotate({
      description: COMPOSE_NETWORKS_DESCRIPTION,
    }),
    configs: Schema.optionalKey(configGrantInput(COMPOSE_CONFIGS_DESCRIPTION)).annotate({
      description: COMPOSE_CONFIGS_DESCRIPTION,
    }),
    secrets: Schema.optionalKey(secretGrantInput(ComposeSecretEntry, COMPOSE_SECRETS_DESCRIPTION)).annotate({
      description: COMPOSE_SECRETS_DESCRIPTION,
    }),
    profiles: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description:
        "Compose profile names; carried losslessly into ServicePlan.extensions.compose and capability-checked; no Lando-side activation.",
    }),

    appMount: Schema.optionalKey(AppMountInput),
    mounts: Schema.optionalKey(layerMerge(Schema.Array(MountInput), REPLACE)).annotate({
      description: "Additional host or managed-file mounts attached to the service.",
    }),
    storage: Schema.optionalKey(layerMerge(Schema.Array(StorageInput), REPLACE)).annotate({
      description: "Persistent or cached storage attached to the service.",
    }),
    home: Schema.optionalKey(
      Schema.Union([
        Schema.Literal(false),
        Schema.Struct({
          path: Schema.optionalKey(AbsoluteContainerPath),
        }),
      ]),
    ).annotate({
      description:
        "Persist the planned user's home directory when the service type knows where it is. Set path to persist a home Lando cannot infer, or false to disable home persistence.",
    }),

    scanner: Schema.optionalKey(ScannerConfig).annotate({
      description: "How the post-start URL scan probes this service, or false to skip it.",
    }),
    endpoints: Schema.optionalKey(
      layerMerge(Schema.Array(EndpointInput), {
        kind: "keyed",
        identity: "endpoint-name",
        whenUnkeyed: "replace",
        onMatch: "replace-on-kind-change",
      }),
    ).annotate({
      description:
        "Internal or published network endpoints. This list replaces type and feature declarations and Compose port synthesis; numeric routes can still declare HTTP listeners.",
    }),
    routes: Schema.optionalKey(layerMerge(Schema.Array(RouteInput), ROUTE_MERGE)).annotate({
      description:
        "Hostnames routed to service endpoints. A numeric selector can declare an internal HTTP listener. An empty list disables the generated default route.",
    }),

    healthcheck: executionSiteKey(Schema.optionalKey(HealthcheckInput), "healthcheck"),
    readiness: executionSiteKey(Schema.optionalKey(HealthcheckInput), "healthcheck").annotate({
      description:
        "Lifecycle readiness probe, independent of native healthcheck; false explicitly disables command readiness, not process supervision.",
    }),
    logs: Schema.optionalKey(layerMerge(Schema.Array(LogSourceInput), keyedMerge("log-id"))).annotate({
      description:
        "Additional in-container log files to surface beside the native console stream; each entry is followed at runtime.",
    }),
    certs: Schema.optionalKey(CertsInput).annotate({ description: SERVICE_CERTS_DESCRIPTION }),
    hostnames: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description:
        "Extra provider-network aliases for this service. Other services use these names to reach this one.",
    }),
    security: Schema.optionalKey(ServiceSecurityField).annotate({
      description: SERVICE_SECURITY_DESCRIPTION,
    }),
    depends_on: Schema.optionalKey(ComposeDependsOnInput).annotate({
      description: COMPOSE_DEPENDS_ON_DESCRIPTION,
    }),

    providers: Schema.optionalKey(ProviderExtensionConfig).annotate({
      description: "Provider-specific service configuration keyed by provider id.",
    }),
    from: Schema.optionalKey(ServiceName).annotate({
      description:
        "Name of an ordinary service in this app to derive from. A derived service requires its own command and may override restart, stop_signal and stop_grace_period; other service settings belong on the parent.",
    }),
  }),
  [ExtensionRecord],
);

export const ServiceConfig = Object.assign(
  ServiceConfigWithExtensions.annotate({
    description:
      "Configuration of one named Landofile service, including its type, image and build inputs, mounts, endpoints, dependencies and supported extension fields.",
  }),
  {
    fields: ServiceConfigWithExtensions.schema.fields,
  },
);
export type ServiceConfig = typeof ServiceConfig.Type;

const serviceConfigInputAnnotations = {
  identifier: "ServiceConfigInput",
  title: "Service Config Input",
  description: "Accepted Landofile service authoring fields.",
};
export const ServiceConfigInput = ServiceConfig.pipe(Schema.toEncoded).annotate(
  serviceConfigInputAnnotations,
);
export type ServiceConfigInput = typeof ServiceConfigInput.Type;

// Name the wire schema without pre-validating the whole service. A failed field
// check must not prevent sibling transforms from reporting their own errors.
const ServiceConfigDecode = ServiceConfig.pipe(Schema.annotateEncoded(serviceConfigInputAnnotations));

/**
 * ToolingVarSh — `vars.<name>.sh`. Captured once after input
 * admission in the task target, unless caller vars supply the name. Shell
 * command interpolations bind its output as escaped data; results are never cached.
 */
export const ToolingVarSh = Schema.Struct({
  sh: executionSiteKey(admitsSecretReference(Schema.String, "lowered-command"), "tooling-var").annotateKey({
    description: "Shell command whose captured stdout becomes this variable's value after input admission.",
  }),
  service: Schema.optionalKey(Schema.String).annotateKey({
    description:
      "Target for this var command: :host, a service name, or :<declared non-boolean flag>. An explicit target resets task user and dir; invocation overrides still apply.",
  }),
  env: Schema.optionalKey(ToolingEnvironment).annotateKey({
    description:
      "Environment applied only to this var command, after the task env ban; the var command receives no task env.",
  }),
  sensitive: Schema.optionalKey(Schema.Literal(true)).annotateKey({
    description:
      "Protect captured output from diagnostics and task output. Secret-like names are always sensitive; false is not accepted.",
  }),
});
export type ToolingVarSh = typeof ToolingVarSh.Type;

/**
 * ToolingVar — var forms accepted by this schema. Unsupported
 * surfaces such as unsafe `{ raw: ... }` interpolation and remote-source vars
 * are rejected before schema decode with a tagged
 * `NotImplementedError`.
 */
export const ToolingVar = Schema.Union([ToolingVarLiteral, ToolingVarSh]);
export type ToolingVar = typeof ToolingVar.Type;

export const ToolingStepShape = Schema.Struct({
  cmd: admitsSecretReference(Schema.String, "lowered-command").annotateKey({
    description: "Shell command executed for this step.",
  }),
  service: Schema.optionalKey(Schema.String).annotateKey({
    description: "Service this step runs in; overrides the task service.",
  }),
  dir: Schema.optionalKey(PortablePath).annotateKey({
    description: "Working directory for this step; overrides the task directory.",
  }),
  user: Schema.optionalKey(Schema.String).annotateKey({
    description: "User this step runs as; overrides the task user.",
  }),
  whenStopped: Schema.optionalKey(ToolingWhenStopped).annotateKey({
    description:
      "What Lando does when this step's service is not running; overrides the task's `whenStopped`.",
  }),
  env: Schema.optionalKey(ToolingEnvironment).annotateKey({
    description: "Environment overlaid on the task environment for this step.",
  }),
});
export type ToolingStepShape = typeof ToolingStepShape.Type;

const DESTRUCTIVE_TOOLING_DESCRIPTION =
  "Set to true when this can delete or overwrite something a person would miss. Lando then asks before every run and refuses where nobody can answer, unless the caller passes --yes (-y). Lando provides that flag, so none of the declared flags or args can be named yes. An event step approves its own run by setting flags.yes to true. Set false in a higher layer, such as .lando.local.yml, to turn it off.";

/**
 * ToolingTaskShape — Landofile `tooling.<name>` task entry accepted by this
 * schema.
 *
 * Accepted fields:
 * - `service:` — fixed service target (or `:host` / `:<flag-name>`).
 * - `description:` / `summary:` — short help text.
 * - `cmd:` — single command (string or string array).
 * - `cmds:` — sequential shell commands or command steps with execution overrides.
 * - `arguments: false` — reject caller-supplied positional arguments.
 * - `wrapper:` — mark a thin wrapper around one CLI tool.
 * - `destructive:` — ask before the task runs; needs `--yes` where nobody can answer.
 * - `dir:` — task working directory.
 * - `whenStopped:` — `start` (default) or `park` a service that is not running.
 * - `env:` — task environment overrides.
 * - `vars:` — literals and `{ sh: <command> }` only; caller vars win.
 *
 * Supported deprecation metadata:
 * `deprecated:`, `flags.<name>.deprecated:`, and `args.<name>.deprecated:`.
 *
 * Unsupported fields rejected by `LandofileService` with remediation:
 * `deps:`, non-command step-objects in `cmds:` (`task:`, `command:`, `defer:`,
 * `for:`), `engine:`, `bootstrap:`, `dotenv:`,
 * `appMount:`, `stdio:`, `interactive:`,
 * `passThrough:`, `sources:`, `generates:`, `method:`, `status:`,
 * `preconditions:`, `if:`, `run:`, `platforms:`, `prompt:` (task-level),
 * `silent:`, `output:`, `failFast:`, `aliases:`,
 * `topLevelAlias:`, `namespace:`, `internal:`,
 * `examples:`, `usage:`.
 */
export const ToolingTaskShape = Schema.Struct({
  user: Schema.optionalKey(Schema.String).annotateKey({
    description: "User that the task's commands run as inside the target service.",
  }),
  disabled: Schema.optionalKey(Schema.Boolean).annotateKey({
    description: "Disables the task so it is hidden from listings and refused at execution.",
  }),
  service: Schema.optionalKey(Schema.String).annotateKey({
    description: "Service target, :host for host execution, or :<flag-name> for a dynamic target.",
  }),
  description: Schema.optionalKey(Schema.String).annotateKey({
    description: "Task description shown in help.",
  }),
  summary: Schema.optionalKey(Schema.String).annotateKey({
    description: "Short task help, used when description is absent.",
  }),
  cmd: executionSiteKey(
    Schema.optionalKey(
      Schema.Union([admitsSecretReference(Schema.String, "lowered-command"), Schema.Array(Schema.String)]),
    ),
    "tooling-cmd",
  ).annotateKey({
    description: "Single shell command or argv array run by the task.",
  }),
  cmds: executionSiteKey(
    Schema.optionalKey(
      layerMerge(
        Schema.Array(
          Schema.Union([admitsSecretReference(Schema.String, "lowered-command"), ToolingStepShape]),
        ),
        REPLACE,
      ),
    ),
    "tooling-cmds",
  ).annotateKey({
    description: "Ordered shell commands or command steps with task-local execution overrides.",
  }),
  ...ToolingAuthoredInputFields,
  wrapper: Schema.optionalKey(Schema.Boolean).annotateKey({
    description:
      "Mark this task as a thin wrapper around one CLI tool. Every argument and flag after the task name goes to that tool, including --help, --version, and flags Lando also has; Lando's own flags go before the task name. Requires one command and no declared flags or args.",
  }),
  destructive: Schema.optionalKey(Schema.Boolean).annotateKey({
    description: DESTRUCTIVE_TOOLING_DESCRIPTION,
  }),
  dir: Schema.optionalKey(PortablePath).annotateKey({
    description: "Working directory used when the tooling task runs.",
  }),
  whenStopped: Schema.optionalKey(ToolingWhenStopped).annotateKey({
    description:
      "What Lando does when the task's service is not running: `start` (default) starts it with its prerequisites; `park` starts it parked, its container running Lando's holding process instead of the service's own, for tools that install or build what that process needs. A running service is used as it is.",
  }),
  env: Schema.optionalKey(ToolingEnvironment).annotateKey({
    description: "Environment variables applied to this tooling task after app-wide tooling defaults.",
  }),
  vars: Schema.optionalKey(Schema.Record(Schema.String, ToolingVar)).annotateKey({
    description: "Task-local variables, overriding include and app-wide tooling variables.",
  }),
  deprecated: Schema.optionalKey(DeprecationNotice),
})
  .annotate({
    description: "Structured tooling task declaration in a Landofile or tooling include.",
  })
  .pipe(Schema.annotateEncoded({ landoAuthoredInput: "ToolingTaskShape" }));
export type ToolingTaskShape = typeof ToolingTaskShape.Type;

const TOOLING_TASK_FORMS = {
  expected: "false, a non-empty command string, or a tooling task object",
  message: "Expected false, a non-empty command string, or a tooling task object",
};
const ToolingTaskShorthand = Schema.Union([
  Schema.Literal(false),
  executionSite(admitsSecretReference(Schema.String, "lowered-command"), "tooling-task").check(
    Schema.isMinLength(toolingTaskStringConstraints.minLength, {
      message: "Expected a non-empty command string; use false to disable a task",
    }),
    Schema.makeFilter((input) => input !== toolingTaskStringConstraints.not.const, {
      message: "`disabled` is not a command; use false to disable a task",
      toJsonSchema: () => ({ not: toolingTaskStringConstraints.not }),
    }),
  ),
])
  .annotate(TOOLING_TASK_FORMS)
  .pipe(
    Schema.decodeTo(
      Schema.toType(ToolingTaskShape),
      SchemaTransformation.transformEffect({
        decode: (input): Effect.Effect<ToolingTaskShape, SchemaIssue.Issue> =>
          Effect.succeed(input === false ? { disabled: true } : { cmd: input }),
        // Task objects encode through the object member, which the union tries first.
        encode: (): Effect.Effect<string | false, SchemaIssue.Issue> =>
          Effect.fail(new SchemaIssue.Forbidden({ message: "Tooling tasks encode as objects" })),
      }),
    ),
  );

export const ToolingTaskInput = Schema.Union([ToolingTaskShape, ToolingTaskShorthand]).annotate({
  identifier: "ToolingTaskInput",
  description:
    "Tooling task object or non-empty command string; false disables the task. Shorthands replace inherited tasks after layer composition.",
  ...TOOLING_TASK_FORMS,
});
export type ToolingTaskInput = typeof ToolingTaskInput.Type;

/** App-wide defaults inherited by tooling tasks unless a task overrides them. */
export const ToolingDefaultsShape = Schema.Struct({
  service: Schema.optionalKey(Schema.String).annotate({
    description: "Default service target inherited by tooling tasks.",
  }),
  dir: Schema.optionalKey(PortablePath).annotate({
    description: "Default working directory inherited by tooling tasks.",
  }),
  env: Schema.optionalKey(ToolingEnvironment).annotate({
    description: "Default environment variables inherited by tooling tasks.",
  }),
  vars: Schema.optionalKey(Schema.Record(Schema.String, ToolingVarLiteral)).annotate({
    description:
      "Default literal tooling variables inherited by tooling tasks. Shell-computed vars belong on the task that reads them.",
  }),
});
export type ToolingDefaultsShape = typeof ToolingDefaultsShape.Type;

/**
 * BunShellScriptFrontMatter — accepted YAML front-matter for
 * `.lando/scripts/<name>.bun.sh` script-backed tooling tasks.
 *
 * The front-matter is the first contiguous comment block at the top of a
 * `.bun.sh` file, wrapped in `# ---` markers and uniformly prefixed with
 * `# `. It supplies the same metadata fields a `tooling:` entry would,
 * but the script body itself is the task body — `cmd:` / `cmds:` /
 * `vars:` are intentionally absent because they live inline in the
 * script body.
 *
 * Accepted fields (matching `ToolingTaskShape`):
 * - `service:` — literal service target, defaulting to `:host` when omitted.
 * - `desc:` / `description:` / `summary:` — short help text. `desc` is
 *   accepted as an alias for `description` by script-backed tooling.
 * - `flags:` / `args:` / `disabled:` — shared tooling input declarations and visibility.
 * - `destructive:` — ask before the script runs, as for a Landofile task.
 * - `env:` — literal environment values for the script process, plus public
 *   route facts such as `{{ services.web.url }}` that Lando resolves when the
 *   script runs. Names cannot contain `=`, be `LANDO`, or start with `LANDO_`.
 *
 * Unsupported fields (`aliases`, `topLevelAlias`, `bootstrap`,
 * `passThrough`, `sources`, `generates`, `status`,
 * `preconditions`, `run`, `platforms`, `internal`,
 * `engine`) are detected pre-decode (including nested YAML list/object
 * forms like `sources:\n  - …`) and rejected with a tagged
 * `NotImplementedError` carrying `commandId: "landofile.parse"`, the
 * matching schema metadata and targeted remediation. Unknown keys
 * outside that set fall through to the strict schema decode and surface
 * as `BunShellScriptFrontMatterError`.
 */
export const BunShellScriptFrontMatter = Schema.Struct({
  service: Schema.optionalKey(Schema.String),
  desc: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  ...ToolingAuthoredInputFields,
  env: Schema.optionalKey(
    propertyNameCheckedRecord(Schema.Record(Schema.String, Schema.String), assignableEnvironmentNames),
  ).annotateKey({
    description:
      "Environment values for the script process: literal text, or a public service route fact such as {{ services.web.url }} that Lando resolves when the script runs.",
  }),
  disabled: Schema.optionalKey(Schema.Boolean),
  destructive: Schema.optionalKey(Schema.Boolean).annotateKey({
    description: DESTRUCTIVE_TOOLING_DESCRIPTION,
  }),
});
export type BunShellScriptFrontMatter = typeof BunShellScriptFrontMatter.Type;

const NotCredentialText = Schema.String.annotate({ [SchemaNotCredentialAnnotationId]: true });

/** `content` is left unannotated: the text around its references can be the secret. */
export const ComposeSecretConfig = Schema.Struct({
  content: Schema.optionalKey(EnvironmentValue).annotateKey({
    description:
      "Secret contents as a secret store reference such as ${secret:NAME}, or text around references. Set exactly one of content, file, and environment.",
  }),
  file: Schema.optionalKey(NotCredentialText).annotateKey({
    description:
      "Host file supplying the secret contents, relative to the app root and read when a container starts or an image is built.",
  }),
  environment: Schema.optionalKey(NotCredentialText).annotateKey({
    description:
      "Host environment variable supplying the secret contents, read when a container starts or an image is built.",
  }),
  external: Schema.optionalKey(Schema.Boolean).annotateKey({
    description:
      "Compose's marker for a secret the container engine already holds. Lando does not read those and refuses true; set content, file, or environment instead.",
  }),
  name: Schema.optionalKey(NotCredentialText).annotateKey({
    description:
      "Accepted for Compose compatibility and has no effect. Services and builds use the key of this entry.",
  }),
});
export type ComposeSecretConfig = typeof ComposeSecretConfig.Type;

export { SshAgentConfig } from "./agent-forwarding.ts";

export const COMPOSE_TOP_LEVEL_KEYS = [
  "name",
  "services",
  "volumes",
  "networks",
  "configs",
  "secrets",
  "include",
] as const;
export const COMPOSE_DEPRECATED_TOP_LEVEL_KEYS = ["version"] as const;
export const COMPOSE_EXTENSION_TOP_LEVEL_PATTERN = "x-*" as const;
export const COMPOSE_TOP_LEVEL_ACCEPTED_DISPLAY = `${COMPOSE_TOP_LEVEL_KEYS.join(", ")}, ${COMPOSE_EXTENSION_TOP_LEVEL_PATTERN}`;

const ComposeNamedResourceConfig = Schema.Struct({
  name: Schema.optionalKey(Schema.String).annotateKey({
    description: "Explicit runtime name instead of the app-scoped name derived from the resource key.",
  }),
  external: Schema.optionalKey(Schema.Boolean).annotateKey({
    description: "Use an existing resource instead of creating one for this app.",
  }),
  driver: Schema.optionalKey(Schema.String).annotateKey({
    description: "Runtime storage or network driver to use when creating the resource.",
  }),
});

const ComposeNamedNetworkConfig = Schema.Union([ComposeNamedResourceConfig, Schema.Null]).pipe(
  Schema.decodeTo(
    ComposeNamedResourceConfig,
    SchemaTransformation.transform({ decode: (config) => config ?? {}, encode: (config) => config }),
  ),
);

/** `content` is left unannotated: under a secret-looking name it can be the secret. */
const ComposeConfigConfig = Schema.Struct({
  file: Schema.optionalKey(NotCredentialText).annotateKey({
    description: "Host file whose contents are mounted as a config by services that reference it.",
  }),
  content: Schema.optionalKey(Schema.String).annotateKey({
    description:
      "Text of the config, at most 64 KiB, instead of a host file; {{ ... }} expressions work, and secret references are refused.",
  }),
  external: Schema.optionalKey(Schema.Boolean).annotateKey({
    description:
      "Compose's marker for a config the container engine already holds. Lando does not read those and refuses true; set content or file instead.",
  }),
  name: Schema.optionalKey(NotCredentialText).annotateKey({
    description: "Accepted for Compose compatibility and has no effect. Services use the key of this entry.",
  }),
});

const primaryServiceDescription =
  "Default service for exec (including ssh), tooling and event steps without a service, and share. If omitted, use the only service or, in a multi-service app, the service named web if present.";

const AppName = Schema.String.check(
  Schema.isPattern(/\S/u, {
    message: "The app name is empty.",
  }),
).annotate({
  description:
    "User-facing app name. Defaults to the name of the app's folder. Runtime identity is a lowercase ASCII slug: non-alphanumeric runs become one hyphen, edge hyphens are removed, and the result is capped at 57 characters so the lando-<slug> network label stays within DNS's 63-character limit. Names with no ASCII alphanumeric characters use a stable app-root hash. The slugs global, global-<16 hex digits>, and scratch-<name>-<6 hex digits> are reserved for Lando.",
});

/**
 * LandofileShape — the authored Landofile shape.
 * Excludes fields not modeled here: keys:, plugins:, pluginDirs:.
 */
const LandofileShapeBase = Schema.Struct({
  name: Schema.optionalKey(AppName),
  runtime: Schema.optionalKey(Schema.Literal(4)).annotateKey({
    description: "Explicitly select Landofile runtime version 4.",
  }),
  lando: Schema.optionalKey(
    Schema.String.pipe(
      Schema.check(
        Schema.makeFilter(isNpmSemverRange, {
          message: 'lando must be a valid npm semver range such as ">=4.1 <5", "^4", or "4.x".',
        }),
      ),
    ),
  ).annotateKey({
    description:
      'Semver range the running Lando core version must satisfy before the app is planned or started (e.g. ">=4.1 <5"). Prereleases are included; unsatisfied constraints fail closed with remediation.',
  }),
  ...LandofileInertFields,
  provider: Schema.optionalKey(ProviderId).annotateKey({
    description: "Installed runtime provider id to use for this app rather than the host default.",
  }),
  toolingEngine: Schema.optionalKey(Schema.String).annotateKey({
    description:
      "Installed tooling engine id used to run this app's tasks when a task does not select its own engine.",
  }),
  commandAliases: Schema.optionalKey(CommandAliasesShape).annotate({
    description:
      "Per-app top-level command alias remapping and disablement policy, layered over the global commandAliases.",
  }),
  agentEnv: Schema.optionalKey(Schema.Boolean).annotateKey({
    description:
      "Set false to opt out of forwarding host agent environment variables to this app's exec and tooling commands.",
  }),
  version: Schema.optionalKey(Schema.String).annotateKey({
    description:
      "Compose file version metadata retained for compatibility; use runtime to select the Lando runtime.",
  }),
  includes: Schema.optionalKey(layerMerge(Schema.Array(IncludeEntry), REPLACE)).annotateKey({
    description: "Local or pinned remote fragments to load and merge before this Landofile's own settings.",
  }),
  include: Schema.optionalKey(Schema.Array(Schema.String)).annotateKey({
    description: "Compose shorthand: local paths or source strings for fragments to include during loading.",
  }),
  remotes: Schema.optionalKey(Schema.Record(Schema.String, RemoteConfig).annotate(userNamedKeys)).annotateKey(
    {
      description: "Named data sources and destinations available to app data-transfer commands.",
    },
  ),
  sync: Schema.optionalKey(Schema.Record(Schema.String, DatasetBinding).annotate(userNamedKeys)).annotateKey({
    description: "Named dataset bindings that select the service and path for app data transfers.",
  }),
  volumes: Schema.optionalKey(
    Schema.Record(Schema.String, ComposeNamedResourceConfig).annotate(userNamedKeys),
  ).annotateKey({
    description: "Named volumes that services can reference in their volume mounts.",
  }),
  networks: Schema.optionalKey(
    Schema.Record(Schema.String, ComposeNamedNetworkConfig).annotate(userNamedKeys),
  ).annotateKey({
    description: "Named networks that services can join in addition to the app network.",
  }),
  configs: Schema.optionalKey(
    Schema.Record(Schema.String, layerMerge(ComposeConfigConfig, REPLACE)),
  ).annotateKey({
    description: "Named Compose configs that services can reference and mount.",
  }),
  secrets: Schema.optionalKey(
    Schema.Record(Schema.String, layerMerge(ComposeSecretConfig, REPLACE)),
  ).annotateKey({
    description:
      "Named secrets that services can read from files. An entry replaces the same entry from a lower layer.",
  }),
  serviceDefaults: Schema.optionalKey(LandofileServiceDefaults).annotate({
    description:
      "Cross-service defaults for this app. serviceDefaults.env_file loads app-root-relative env files into every service of this app, below each service's own env_file and environment.",
  }),
  sshAgent: Schema.optionalKey(SshAgentConfig).annotate({
    description: "App SSH-agent forwarding policy, overriding global settings per field.",
  }),
  gpgAgent: Schema.optionalKey(GpgAgentConfig).annotate({
    description: "App GPG-agent forwarding policy, overriding global settings per field.",
  }),
  primary: Schema.optionalKey(ServiceName.annotate({ description: primaryServiceDescription })).annotateKey({
    description: primaryServiceDescription,
  }),
  services: Schema.optionalKey(
    propertyNameCheckedRecord(
      Schema.Record(ServiceName, ServiceConfigDecode).annotate(userNamedKeys),
      indexedPropertyNameCheck(
        HOST_ALIAS_NAME_PATTERN,
        "Expected a service key with dot-separated labels of letters, digits, hyphens, or underscores, without leading or trailing hyphens (at most 63 characters per label and 253 total).",
      ),
    ),
  ).annotateKey({ description: "Services to build and run, keyed by service name." }),
  proxy: Schema.optionalKey(
    Schema.Record(ServiceName, layerMerge(Schema.Array(RouteInput), ROUTE_MERGE)).annotate(userNamedKeys),
  ).annotateKey({ description: "Router routes keyed by the names of their target services." }),
  router: Schema.optionalKey(RouterConfig).annotate({
    description: "App-authored shared-router bind address and port policy.",
  }),
  providers: Schema.optionalKey(ProviderExtensionConfig).annotateKey({
    description: "Provider-specific app settings, keyed by runtime provider id.",
  }),
  toolingDefaults: Schema.optionalKey(ToolingDefaultsShape).annotate({
    description: "App-wide service, directory, environment, and variable defaults for tooling tasks.",
  }),
  tooling: Schema.optionalKey(
    Schema.Record(Schema.String, ToolingTaskInput).annotate(userNamedKeys),
  ).annotateKey({
    description: "Named app commands exposed through Lando's tooling dispatcher.",
  }),
  events: Schema.optionalKey(LandofileEvents),
  toolingIncludes: Schema.optionalKey(
    Schema.Record(Schema.String, ToolingIncludeShape).annotate(userNamedKeys),
  ).annotate({
    description:
      "Shorthand map of tooling-fragment includes keyed by include namespace; equivalent to includes: entries with kind: tooling.",
  }),
});

const ExtensionKeys = Schema.Record(Schema.TemplateLiteral(["x-", Schema.String]), Schema.Unknown);

export const LandofileShape = LandofileShapeBase.pipe((self) => Schema.StructWithRest(self, [ExtensionKeys]))
  .pipe(Schema.annotateEncoded({ landoAuthoredInput: "LandofileShape" }))
  .annotate({
    description:
      "Resolved Landofile configuration for an application, including its identity, services, networks, storage, tooling and events. This is the canonical runtime configuration shape, not a single authored overlay or an observed application.",
  });
export type LandofileShape = typeof LandofileShape.Type;

/** A loaded Landofile document, in its runtime form: loading always settles the app's name. */
export const NamedLandofile = Schema.toType(
  LandofileShapeBase.mapFields((fields) => ({ ...fields, name: AppName })).pipe((self) =>
    Schema.StructWithRest(self, [ExtensionKeys]),
  ),
).annotate({
  description:
    "A loaded Landofile document in its runtime form. It is a LandofileShape whose name is always present, because loading gives an app without an authored name its folder's name.",
});
export type NamedLandofile = typeof NamedLandofile.Type;

export const defineLandofile = <T extends import("./landofile-overlay.ts").LandofileOverlayInput>(
  value: T,
): T => value;
