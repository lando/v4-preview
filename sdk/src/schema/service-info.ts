import { Schema } from "effect";
import { ServiceHomePlan } from "./app-plan.ts";
import { ServiceCredsDisplay } from "./database-connection.ts";
import { EndpointRef } from "./endpoint.ts";
import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { HealthcheckPlan } from "./healthcheck-plan.ts";
import { ListenerAuthority } from "./listener.ts";
import { LogSourceStream } from "./log-source.ts";
import { BindMountPlan } from "./mounts.ts";
import {
  PortablePath,
  ProjectUserExplanation,
  ServiceProcessUser,
  ServiceProjectUser,
} from "./primitives.ts";
import { ServiceConnection, ServiceState } from "./service-connection.ts";
import { ServiceCreateConfig } from "./service-create-config.ts";
import { ServiceInfoMount } from "./service-mount.ts";
import { ServiceRoute } from "./service-route.ts";

// ============================================================================
// Provider-neutral connection addresses and runtime service metadata.
// ============================================================================

const addressFields = {
  connections: Schema.Array(ServiceConnection).annotate({
    description:
      "Scoped network addresses: app-network listeners and host publications, with binding and observation state.",
  }),
  routes: Schema.Array(ServiceRoute).annotate({
    description:
      "Router routes that forward to this service: per route and external scheme, one entry for each router port, or one pending entry when the router has none. Only an assigned route with an exact host carries a URL.",
  }),
};

const FileServiceInfoLogSource = Schema.Struct({
  id: Schema.String.annotate({ description: "Declared log source identifier." }),
  path: Schema.String.annotate({ description: "Log file path inside the service." }),
  strategy: Schema.Literals(["redirect", "follow"]).annotate({
    description: "How the log source is collected.",
  }),
  availability: Schema.Literals(["available", "redirected-to-console", "unavailable"]).annotate({
    description: "Whether this provider can expose the source or redirects it to console logs.",
  }),
  reason: Schema.optionalKey(Schema.String).annotate({ description: "Reason the source is unavailable." }),
});
export const ServiceInfoLogSource = Schema.Union([
  FileServiceInfoLogSource,
  Schema.Struct({
    id: FileServiceInfoLogSource.fields.id,
    strategy: Schema.Literal("console").annotate({ description: "A native console pipe alias." }),
    stream: LogSourceStream.annotate({ description: "Native daemon pipe selected by this alias." }),
    path: Schema.optionalKey(Schema.Never),
    availability: Schema.Literals(["available", "unavailable"]).annotate({
      description: "Whether this provider can stream native service logs.",
    }),
    reason: FileServiceInfoLogSource.fields.reason,
  }),
]);
export type ServiceInfoLogSource = typeof ServiceInfoLogSource.Type;

export const ServiceReplacementReason = Schema.Literals([
  "reconcile",
  "config",
  "park",
  "unpark",
  "publish-port",
  "bind-source",
  "network",
  "host-port",
  "secret-file",
  "data-root",
]);
export type ServiceReplacementReason = typeof ServiceReplacementReason.Type;

export const ServiceContainerChange = Schema.Struct({
  action: Schema.Literals(["kept", "started", "replaced", "created"]).annotate({
    description: "What apply did to the service container: kept, started in place, replaced, or created.",
  }),
  reason: Schema.optionalKey(
    ServiceReplacementReason.annotate({
      description:
        "Why an existing container was replaced: reconcile, create-config drift, parking the service (park) or running a parked service's own process again (unpark) when nothing else in its create config changed, published ports, a bind source, a missing network, a taken host port, a secret file whose value differs from the one the container holds, or a container from before Lando recorded which data root owns it. Absent for kept, started, and created containers.",
    }),
  ),
  anonymousVolumes: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Container paths of a replaced container's anonymous volumes: volumes created by the engine, not by Lando, whose destinations no planned mount of the service covers. A named volume the plan stopped mounting survives the replacement and is not listed.",
  }),
});
export type ServiceContainerChange = typeof ServiceContainerChange.Type;

const StartedServiceArtifact = Schema.Struct({
  ref: Schema.String.annotate({ description: "Resolved image reference the service runs." }),
  digest: Schema.optionalKey(Schema.String).annotate({
    description: "Content digest of the resolved image, when the provider or a recorded pull reported one.",
  }),
  outcome: Schema.Literals(["built", "reused", "referenced"]).annotate({
    description:
      "How this invocation resolved the image: `built` when it dispatched a successful image build, `reused` when it validated an image Lando built earlier, or `referenced` when the service runs a supplied or published image with no image build.",
  }),
});
export type StartedServiceArtifact = typeof StartedServiceArtifact.Type;

export const StartedService = Schema.Struct({
  name: Schema.String.annotate({ description: "Service name in the app plan." }),
  state: ServiceState.annotate({
    description: "Observed service state after startup or readiness supervision.",
  }),
  container: Schema.optionalKey(ServiceContainerChange).annotate({
    description: "What apply did to this service's container; absent when the provider does not report it.",
  }),
  parked: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "The container runs Lando's holding process in place of the service's own; a start that does not park the service runs its own process again.",
  }),
  artifact: Schema.optionalKey(StartedServiceArtifact).annotate({
    description:
      "Image resolution this invocation recorded for the service; absent when the operation did not resolve this service's artifact.",
  }),
  ...addressFields,
}).annotate({
  identifier: "StartedService",
  title: "Started Service",
  description: "Service startup result with scoped connection evidence.",
});
export type StartedService = typeof StartedService.Type;

const ServiceInfoArtifact = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("ref"),
    ref: Schema.String,
    digest: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("build"), contentHash: Schema.optionalKey(Schema.String) }),
]);

const ServiceInfoProbe = Schema.Struct({
  kind: HealthcheckPlan.fields.kind.annotate({ description: "Configured probe kind." }),
  intervalSeconds: HealthcheckPlan.fields.intervalSeconds,
  timeoutSeconds: HealthcheckPlan.fields.timeoutSeconds,
  retries: HealthcheckPlan.fields.retries,
  startPeriodSeconds: HealthcheckPlan.fields.startPeriodSeconds,
  target: Schema.Literals(["service", "host"]).annotate({ description: "Probe execution location." }),
  user: Schema.optionalKey(Schema.String).annotate({ description: "Known container execution identity." }),
  userSource: Schema.Literals(["probe", "service", "image", "cli"]).annotate({
    description: "Whether identity comes from the probe, service, image default, or invoking CLI.",
  }),
  listener: Schema.optionalKey(EndpointRef).annotate({
    description: "Declared listener identity, not execution location.",
  }),
  commandConfigured: Schema.Boolean.annotate({
    description: "Whether an enabled command is configured; command text is never exposed.",
  }),
  configPath: Schema.Array(Schema.String).annotate({
    description: "Landofile field where this policy can be configured.",
  }),
});

const ServiceInfoHealth = Schema.Struct({
  check: Schema.optionalKey(ServiceInfoProbe),
  state: Schema.Literals(["not-monitored", "unknown", "starting", "healthy", "unhealthy"]).annotate({
    description: "Provider-observed native health, or explicit lack of monitoring/evidence.",
  }),
  checkedAt: Schema.optionalKey(Schema.String).annotate({
    description:
      "UTC ISO-8601 time (`YYYY-MM-DDTHH:mm:ss.sssZ`), on the engine's clock, when the engine last finished a native healthcheck in the current run; present only with `starting`, `healthy`, or `unhealthy`. It is not proof of readiness or that checks are still scheduled.",
  }),
});

const ServiceInfoReadiness = Schema.Struct({
  check: Schema.optionalKey(ServiceInfoProbe),
  state: Schema.Literals(["disabled", "not-configured", "not-observed"]).annotate({
    description: "Lifecycle policy state; info never reruns probes or invents readiness evidence.",
  }),
  source: Schema.Literals(["authored", "contributed", "healthcheck", "unknown", "none"]).annotate({
    description: "Recorded readiness provenance, native fallback, or absent/unknown provenance.",
  }),
});

export const ServiceStopObservation = Schema.Struct({
  signal: Schema.optionalKey(Schema.String).annotate({
    description:
      "Stop signal the container was created with: a `SIG` name such as `SIGTERM` whatever spelling the runtime used, the number of a realtime signal, or the runtime's own value when Lando does not recognize it.",
  }),
  gracePeriodSeconds: Schema.optionalKey(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  ).annotate({
    description: "Seconds the runtime waits after the stop signal before it kills what is still running.",
  }),
}).annotate({
  description:
    "Stop settings read from the service container's inspection; a value the runtime did not report is omitted.",
});
export type ServiceStopObservation = typeof ServiceStopObservation.Type;

export const ServiceInfo = Schema.Struct({
  listenerAuthority: Schema.optionalKey(ListenerAuthority).annotate({
    description: "Planned listener ownership and configuration advice, without claiming an observation.",
  }),
  app: Schema.String.annotate({ description: "Application identifier." }),
  service: Schema.String.annotate({ description: "Service name within the application." }),
  api: Schema.Literal(4).annotate({ description: "Lando service API version." }),
  type: Schema.String.annotate({
    description:
      "Service type identifier, or `unknown` for a container whose service no recorded start or current configuration describes.",
  }),
  provider: Schema.String.annotate({ description: "Container runtime provider identifier." }),
  primary: Schema.Boolean.annotate({ description: "Whether this service is the app's primary service." }),
  status: ServiceState.annotate({ description: "Latest observed or supervised service state." }),
  parked: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "The provider reports the container running Lando's holding process in place of the service's own; `lando start` runs the service's own process again.",
  }),
  removedFromLandofile: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "The Landofile no longer defines this service; the next whole-app `lando start` removes its container if still present.",
  }),
  artifact: Schema.optionalKey(ServiceInfoArtifact).annotate({
    description: "Selected artifact identity without build context, arguments, or inline source.",
  }),
  user: Schema.optionalKey(Schema.String).annotate({
    description:
      "Composed user input for the image USER and build key. See processUser for runtime identity.",
  }),
  processUser: Schema.optionalKey(ServiceProcessUser).annotate({
    description:
      "Planned main process identity: `project-user` or `user` with the account, or `image` to use the image's configured user.",
  }),
  projectUser: Schema.optionalKey(ServiceProjectUser).annotate({
    description: "Realized project-user identity whose files belong to the host user.",
  }),
  projectUserExplanation: Schema.optionalKey(ProjectUserExplanation).annotate({
    description: "Why the service has no realized project user.",
  }),
  workingDirectory: Schema.optionalKey(PortablePath).annotate({
    description: "Planned working directory inside the service.",
  }),
  hostnames: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Canonical deduplicated network aliases for this service.",
  }),
  certs: Schema.optionalKey(
    Schema.Struct({ state: Schema.Literals(["none", "generated", "custom"]) }),
  ).annotate({
    description:
      "Planned certificate source; generated means Lando issues and maintains the certificate when applying the service.",
  }),
  health: Schema.optionalKey(ServiceInfoHealth).annotate({
    description: "Safe configured native health policy and provider-reported health state.",
  }),
  readiness: Schema.optionalKey(ServiceInfoReadiness).annotate({
    description:
      "Safe effective lifecycle readiness policy, without claiming a current or retained readiness observation.",
  }),
  providerInfo: Schema.optionalKey(Schema.Json).annotate({
    description: "Reserved JSON-safe provider-specific details, when explicitly supplied.",
  }),
  ...addressFields,
  url: Schema.optionalKey(Schema.String).annotate({
    description:
      "Public URL that `{{ services.<name>.url }}` resolves to now: the address of the service's primary concrete route (the first HTTPS or `both` route with no wildcard hostname, otherwise the first such HTTP route) in the route table Lando last applied, or the planned routes before the app has been started, at the port the router reports for it. Absent when the service has no such route, the router is disabled or reports no port for the route, or the applied state cannot be read.",
  }),
  logSources: Schema.optionalKey(Schema.Array(ServiceInfoLogSource)).annotate({
    description: "Declared service log sources and their provider-specific availability.",
  }),
  mounts: Schema.optionalKey(Schema.Array(ServiceInfoMount)).annotate({
    description: "Planned and runtime user mounts with explicit observation and storage lifetime evidence.",
  }),
  secretFiles: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        target: PortablePath.annotate({
          description: "File path inside the container.",
          [SchemaNotCredentialAnnotationId]: true,
        }),
        name: Schema.String.annotate({
          description: "Top-level secrets entry the file comes from.",
          [SchemaNotCredentialAnnotationId]: true,
        }),
        source: Schema.Literals(["content", "file", "environment"]).annotate({
          description:
            "Kind of source: text built from secret store references, a host file, or a host variable.",
        }),
      }),
    ),
  ).annotate({
    description: "Secrets delivered to the service as files, never their values.",
  }),
  appMount: Schema.optionalKey(BindMountPlan).annotate({
    description: "Full resolved application source mount, absent when disabled.",
  }),
  home: Schema.optionalKey(ServiceHomePlan).annotate({
    description: "Planned service home persistence status.",
  }),
  creds: Schema.optionalKey(ServiceCredsDisplay).annotate({
    description: "Service login credentials surfaced by `lando info` when the service publishes them.",
  }),
  stop: Schema.optionalKey(ServiceStopObservation).annotate({
    description:
      "Stop signal and grace period the service container was created with, as the runtime reports them. Absent when the service has no container or the runtime reported neither; a Landofile change shows here only after the container is recreated.",
  }),
  exitCode: Schema.optionalKey(Schema.Int).annotate({
    description:
      "Code the service container's command exited with, from the same container inspection. Present only when that container has exited and the runtime reported a code. It is the raw code: a stop with SIGTERM usually reports 143 and a kill after the grace period 137.",
  }),
  oomKilled: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "The runtime reported that the exited container ran out of memory, from the same container inspection. Absent otherwise.",
  }),
  restartCount: Schema.optionalKey(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  ).annotate({
    description:
      "Restarts the container runtime performed under the container's restart policy for the current container, as the runtime reports it. Absent when the service has no observed container or the runtime did not report a valid count; a manual restart or stop and start is not a policy restart, though the runtime may reset the counter when it starts the container again.",
  }),
  startedAt: Schema.optionalKey(Schema.String).annotate({
    description:
      "UTC ISO-8601 time (`YYYY-MM-DDTHH:mm:ss.sssZ`) the current container last started, from the same container inspection. Absent when the service has no observed container or the runtime did not report a valid time.",
  }),
  createConfig: Schema.optionalKey(ServiceCreateConfig),
}).annotate({
  description: "Observed and planned status, endpoints, mounts, and credentials for one service.",
});
export type ServiceInfo = typeof ServiceInfo.Type;

// ============================================================================
// Decode-only cross-field consistency of `status` and `health.state`.
// ============================================================================

const NATIVE_HEALTH_STATES: ReadonlySet<string> = new Set(["starting", "healthy", "unhealthy"]);
const LIVE_SERVICE_STATES: ReadonlySet<string> = new Set([
  "running",
  "starting",
  "healthy",
  "unhealthy",
  "ready",
]);

/**
 * `ServiceInfo` plus the rule that its `status` and `health.state` describe one observation: a
 * provider-reported health verdict exists only for a live container, and a `healthy`/`unhealthy`
 * status cannot contradict the native verdict. Used when constructing info results and decoding
 * external values; kept outside the registry so the published struct stays snapshot-stable.
 */
export const ServiceInfoConsistent = ServiceInfo.pipe(
  Schema.check(
    Schema.makeFilter((info: ServiceInfo) => {
      const native = info.health?.state;
      if (native === undefined || !NATIVE_HEALTH_STATES.has(native)) return undefined;
      if (!LIVE_SERVICE_STATES.has(info.status))
        return `health.state "${native}" requires a live status, found "${info.status}"`;
      if (NATIVE_HEALTH_STATES.has(info.status) && native !== info.status) {
        return `status "${info.status}" contradicts health.state "${native}"`;
      }
      if (info.status === "ready" && native !== "healthy") {
        return `status "ready" contradicts health.state "${native}"`;
      }
      return undefined;
    }),
  ),
);
