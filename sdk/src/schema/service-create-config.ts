import { Schema } from "effect";

// ============================================================================
// The container create request a provider derives from a desired service plan.
// ============================================================================

const Int = Schema.Number.check(Schema.isInt());
const Argv = Schema.Array(Schema.String);

const CreateConfigDuration = Schema.Struct({
  seconds: Schema.Number.annotate({ description: "Duration in seconds, as planned." }),
  nanoseconds: Int.annotate({ description: "Duration in the container engine's nanosecond unit." }),
});

const CreateConfigHealthcheck = Schema.Union([
  Schema.Struct({
    source: Schema.Literal("image").annotate({
      description: "The request sets no healthcheck, so the image's own HEALTHCHECK, if any, applies.",
    }),
  }),
  Schema.Struct({
    source: Schema.Literal("disabled").annotate({
      description: "The request disables the native healthcheck, including one the image declares.",
    }),
  }),
  Schema.Struct({
    source: Schema.Literal("plan").annotate({ description: "The request carries the planned probe." }),
    kind: Schema.Literals(["command", "http", "tcp"]).annotate({
      description: "Planned probe kind; the probe's command text is never shown.",
    }),
    interval: CreateConfigDuration,
    timeout: CreateConfigDuration,
    retries: Schema.optionalKey(Int),
    startPeriod: Schema.optionalKey(CreateConfigDuration),
    startInterval: Schema.optionalKey(CreateConfigDuration),
  }),
]);

export const ServiceCreateConfigCompletion = Schema.Literals([
  "image-build",
  "image-entrypoint",
  "image-user",
  "environment-values",
  "helper-bind",
  "assigned-host-ports",
  "private-file-copies",
  "network-names",
]).annotate({
  description:
    "A request fact `lando start` completes only when it creates the container: the built image, the image's entrypoint or user, environment values that need a secret, a route, or the image's own value, the Lando helper bind, host ports the engine assigns, private copies of file-mode binds and inline files, or the network names a provider places for its machine.",
});

/** What a provider derives for one service; mounts and provenance are added by `lando info`. */
export const ServiceCreateDescription = Schema.Struct({
  status: Schema.Literal("described").annotate({ description: "The provider described the request." }),
  engineApi: Schema.Literals(["docker", "libpod"]).annotate({
    description: "Container engine API dialect the provider lowers the request for.",
  }),
  name: Schema.String.annotate({ description: "Container name." }),
  hostname: Schema.String.annotate({ description: "Container hostname." }),
  image: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("ref"), ref: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("build") }),
  ]).annotate({ description: "Image reference, or `build` when `lando start` builds it first." }),
  entrypointSource: Schema.Literals(["plan", "image", "supervised", "parked"]).annotate({
    description:
      "Who sets the entrypoint: the plan, the image (the request sets none), Lando's `lando-service-run` supervisor wrapping the planned or image entrypoint, or Lando's `lando-park` holder running in place of the service's own process.",
  }),
  entrypoint: Schema.optionalKey(Argv).annotate({
    description:
      "Entrypoint argv as lowered. For a supervised service it ends with the wrapped planned entrypoint, or with `--` when the image's entrypoint is appended at start.",
  }),
  commandSource: Schema.Literals(["plan", "image", "parked"]).annotate({
    description:
      "Whether the plan sets the command, the image's CMD applies, or a parked service's holder runs with no command.",
  }),
  command: Schema.optionalKey(Argv).annotate({ description: "Command argv as lowered." }),
  supervision: Schema.optionalKey(
    Schema.Struct({
      helper: Schema.Literal("lando-service-run"),
      executable: Schema.String.annotate({ description: "Supervisor path inside the container." }),
      wraps: Schema.Literals(["plan", "image"]).annotate({
        description: "Whether the supervisor runs the planned entrypoint or the image's entrypoint.",
      }),
    }),
  ).annotate({
    description:
      "Present when Lando's supervisor starts the service's process, relays the stop signal, and enforces the grace period.",
  }),
  userSource: Schema.Literals(["plan", "image"]).annotate({
    description: "Whether the request names a user or the image's configured user applies.",
  }),
  user: Schema.optionalKey(Schema.String).annotate({ description: "User the request names." }),
  workingDir: Schema.optionalKey(Schema.String).annotate({
    description: "Working directory; absent means the image's.",
  }),
  environment: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      kind: Schema.Literals(["literal", "secret", "secret-text", "route", "extends-image"]).annotate({
        description:
          "Value kind: literal text, a secret reference, text with secret references, text with public route facts, or the image's own value with a directory added at the end. Values are never shown.",
      }),
    }),
  ).annotate({ description: "Environment variable names the request sets, with each value's kind." }),
  labels: Schema.Struct({
    user: Schema.Array(Schema.String).annotate({
      description:
        "Names of labels the Landofile sets. A name Lando sets itself carries Lando's value and counts as Lando's.",
    }),
    lando: Int.annotate({
      description: "Number of labels Lando adds from the plan, including its fingerprint.",
    }),
  }).annotate({ description: "Container label names the Landofile sets; label values are never shown." }),
  exposedPorts: Schema.Array(Schema.String).annotate({ description: "Exposed `port/protocol` keys." }),
  ports: Schema.Array(
    Schema.Struct({
      containerPort: Int,
      protocol: Schema.Literals(["tcp", "udp"]),
      bindAddress: Schema.String.annotate({ description: "Canonical host bind address." }),
      hostPort: Schema.Union([Int, Schema.Literal("assigned-at-start")]).annotate({
        description: "Pinned host port, or `assigned-at-start` when the engine picks one.",
      }),
    }),
  ).annotate({ description: "Host port publications, one per canonical binding." }),
  tmpfs: Schema.Array(Schema.Struct({ target: Schema.String, options: Schema.String })).annotate({
    description: "Memory-backed mounts and their engine options.",
  }),
  healthcheck: CreateConfigHealthcheck.annotate({ description: "The native healthcheck the request sets." }),
  stop: Schema.Struct({
    signal: Schema.optionalKey(Schema.String).annotate({
      description: "Stop signal; absent means the image's STOPSIGNAL or the engine default.",
    }),
    gracePeriodSeconds: Schema.optionalKey(Int).annotate({
      description: "Seconds between the stop signal and SIGKILL; absent means the engine default.",
    }),
    enforcedBy: Schema.Literals(["engine", "lando-service-run"]).annotate({
      description: "Whether the engine alone or Lando's supervisor delivers the signal and grace period.",
    }),
  }).annotate({ description: "How the container is stopped." }),
  init: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Native init process; absent means the engine default.",
  }),
  resources: Schema.optionalKey(
    Schema.Struct({
      memoryBytes: Schema.optionalKey(Int),
      memoryReservationBytes: Schema.optionalKey(Int),
      nanoCpus: Schema.optionalKey(Int),
      pidsLimit: Schema.optionalKey(Int),
    }),
  ).annotate({ description: "Resource limits and reservations from `deploy.resources`." }),
  deviceRequests: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        driver: Schema.optionalKey(Schema.String),
        count: Int.annotate({ description: "Device count; -1 requests every device." }),
        deviceIds: Schema.optionalKey(Schema.Array(Schema.String)),
        capabilities: Schema.Array(Schema.String),
      }),
    ),
  ).annotate({ description: "GPU and device requests the engine dialect supports." }),
  networks: Schema.Array(
    Schema.Struct({ name: Schema.String, aliases: Schema.Array(Schema.String) }),
  ).annotate({ description: "Networks the container joins, with its aliases on each." }),
  completedAtStart: Schema.Array(ServiceCreateConfigCompletion).annotate({
    description: "Request facts `lando start` fills in when it creates the container.",
  }),
});
export type ServiceCreateDescription = typeof ServiceCreateDescription.Type;

export const ServiceCreateInvalid = Schema.Struct({
  status: Schema.Literal("invalid").annotate({
    description:
      "The request cannot be lowered, so `lando start` refuses the app before it changes anything.",
  }),
  field: Schema.String.annotate({ description: "Authored field or Compose knob to correct." }),
  reason: Schema.String.annotate({ description: "Why the request cannot be lowered." }),
  remediation: Schema.String.annotate({ description: "How to correct the service." }),
});
export type ServiceCreateInvalid = typeof ServiceCreateInvalid.Type;

/** A provider's answer for one desired service. */
export const ProviderServiceCreateConfig = Schema.Union([ServiceCreateDescription, ServiceCreateInvalid]);
export type ProviderServiceCreateConfig = typeof ProviderServiceCreateConfig.Type;

export const ServiceCreateConfigMount = Schema.Struct({
  type: Schema.Literals(["bind", "volume"]),
  target: Schema.String,
  source: Schema.optionalKey(Schema.String).annotate({
    description: "Host path or data store name; for a file-sync mount, the sync volume.",
  }),
  readOnly: Schema.Boolean,
  provenance: Schema.optionalKey(Schema.Literals(["authored", "service", "derived"])),
  delivery: Schema.optionalKey(Schema.Literals(["file-sync", "staged-copy"])).annotate({
    description:
      "How the source reaches the container when not bound directly: a file-sync volume, or a private copy of the file staged at start.",
  }),
});
export type ServiceCreateConfigMount = typeof ServiceCreateConfigMount.Type;

export const ServiceCreateConfig = Schema.Union([
  Schema.Struct({
    ...ServiceCreateDescription.fields,
    source: Schema.Literal("desired").annotate({
      description: "Derived from the current Landofile: what the next `lando start` would create.",
    }),
    mounts: Schema.Array(ServiceCreateConfigMount).annotate({
      description: "User mounts; the integration mounts Lando adds for itself are omitted.",
    }),
  }),
  Schema.Struct({ ...ServiceCreateInvalid.fields, source: Schema.Literal("desired") }),
  Schema.Struct({
    status: Schema.Literal("unavailable").annotate({
      description: "Lando cannot say what the next start would create for this service.",
    }),
    reason: Schema.Literals(["provider-unsupported", "removed-from-landofile", "landofile-unavailable"]),
    message: Schema.String,
  }),
]).annotate({
  description:
    "The container create request the next `lando start` would send for this service, without values: requested with `lando info --create-config`.",
});
export type ServiceCreateConfig = typeof ServiceCreateConfig.Type;
