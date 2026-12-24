import { Schema } from "effect";
import { AgentEnvConfig } from "./agent-env.ts";
import { GpgAgentConfig, SshAgentConfig } from "./agent-forwarding.ts";
import { BindAddress } from "./bind-address.ts";
import { CommandAliasesShape } from "./command-aliases.ts";
import { withDefaultKey } from "./default-key.ts";
import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { isCoreServiceEnvKey } from "./generated/core-service-env.ts";
import {
  APP_DEFAULTS_MAX_PROPERTIES,
  APP_ENVIRONMENT_KEY,
  APP_ENVIRONMENT_MAP_KIB,
  APP_ENVIRONMENT_VALUE_KIB,
  APP_LABEL_KEY,
  APP_LABEL_KEY_BYTES,
  APP_LABEL_MAP_KIB,
  APP_LABEL_VALUE_KIB,
} from "./global-config-map-limits.ts";
import { HostEvents } from "./host-events.ts";
import { DomainName } from "./hostname.ts";
import { ScannerConfig } from "./networking.ts";
import { NotifyConfig } from "./notify-config.ts";
import { AbsolutePath, ProviderId } from "./primitives.ts";
import { InstallationRouterConfig } from "./proxy.ts";

export { CORE_SERVICE_ENV_KEYS, isCoreServiceEnvKey } from "./generated/core-service-env.ts";

const encodedByteLength = (value: string): number => new TextEncoder().encode(value).length;
const encodedMapByteLength = (value: Readonly<Record<string, string>>): number =>
  encodedByteLength(JSON.stringify(value));

const AppEnvironmentValue = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((value) => encodedByteLength(value) <= APP_ENVIRONMENT_VALUE_KIB * 1024, {
      message: "Global app environment values must not exceed 32 KiB of UTF-8 text",
    }),
  ),
);

export const AppEnvironmentDefaults = Schema.Record(Schema.String, AppEnvironmentValue).pipe(
  Schema.check(
    Schema.makeFilter(
      (value) => {
        const keys = Object.keys(value);
        return (
          keys.length <= APP_DEFAULTS_MAX_PROPERTIES &&
          keys.every((key) => APP_ENVIRONMENT_KEY.test(key) && !isCoreServiceEnvKey(key)) &&
          encodedMapByteLength(value) <= APP_ENVIRONMENT_MAP_KIB * 1024
        );
      },
      {
        message:
          "Global app environment must use POSIX identifiers, exclude core-owned keys, contain at most 256 entries, and encode to at most 1 MiB",
        toJsonSchema: () => [{ maxProperties: APP_DEFAULTS_MAX_PROPERTIES }, true],
      },
    ),
  ),
  Schema.annotate({
    identifier: "AppEnvironmentDefaults",
    title: "Global App Environment Defaults",
    description: "Bounded environment defaults applied only to user-app services.",
  }),
);
export type AppEnvironmentDefaults = typeof AppEnvironmentDefaults.Type;

const validAppLabelKey = (key: string): boolean => {
  const bytes = encodedByteLength(key);
  return bytes <= APP_LABEL_KEY_BYTES && APP_LABEL_KEY.test(key);
};
const AppLabelValue = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((value) => encodedByteLength(value) <= APP_LABEL_VALUE_KIB * 1024, {
      message: "Global app label values must not exceed 4 KiB of UTF-8 text",
    }),
  ),
);

export const AppLabelDefaults = Schema.Record(Schema.String, AppLabelValue).pipe(
  Schema.check(
    Schema.makeFilter(
      (value) => {
        const keys = Object.keys(value);
        return (
          keys.length <= APP_DEFAULTS_MAX_PROPERTIES &&
          keys.every(validAppLabelKey) &&
          encodedMapByteLength(value) <= APP_LABEL_MAP_KIB * 1024
        );
      },
      {
        message:
          "Global app labels must use valid non-reserved keys, contain at most 256 entries, and encode to at most 256 KiB",
        toJsonSchema: () => [{ maxProperties: APP_DEFAULTS_MAX_PROPERTIES }, true],
      },
    ),
  ),
  Schema.annotate({
    identifier: "AppLabelDefaults",
    title: "Global App Label Defaults",
    description: "Bounded container-label defaults applied only to user-app services.",
  }),
);
export type AppLabelDefaults = typeof AppLabelDefaults.Type;

/**
 * Telemetry defaults on for CLI global config. Library runtimes do not use this
 * schema default for their host decision; they stay opt-in at runtime creation.
 */
export const TelemetryConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(
    withDefaultKey(true, { description: "Allow the CLI to send usage telemetry. Set false to opt out." }),
  ),
}).annotate({
  description: "Opt-out configuration for anonymous CLI usage telemetry.",
});
export type TelemetryConfig = typeof TelemetryConfig.Type;

export const OutboundProxyConfig = Schema.Struct({
  http: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])).annotateKey({
    description:
      "Proxy URL for plain HTTP requests. Use null to disable proxying for HTTP instead of using the host environment.",
  }),
  https: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])).annotateKey({
    description:
      "Proxy URL for HTTPS requests. Use null to disable proxying for HTTPS instead of using the host environment.",
  }),
  noProxy: Schema.Array(Schema.String).pipe(
    withDefaultKey([], {
      description: "Host and optional port patterns that bypass the HTTP and HTTPS proxies.",
    }),
  ),
});
export type OutboundProxyConfig = typeof OutboundProxyConfig.Type;

export const TlsCaConfig = Schema.Struct({
  trustHost: Schema.Boolean.pipe(
    withDefaultKey(true, {
      description:
        "Include the host's system CA certificates when verifying outbound TLS; false restricts trust to the configured certificates.",
    }),
  ),
  certs: Schema.Array(Schema.String).pipe(
    withDefaultKey([], {
      description: "Host paths to readable PEM CA certificate files to trust for outbound TLS.",
    }),
  ),
});
export type TlsCaConfig = typeof TlsCaConfig.Type;

export const TlsConfig = Schema.Struct({
  ca: Schema.optionalKey(TlsCaConfig).annotateKey({
    description: "Certificate authorities used to verify Lando's outbound TLS connections.",
  }),
});
export type TlsConfig = typeof TlsConfig.Type;

/**
 * `serviceDefaults` keys that config.yml and the Landofile share. A service's own key wins, then the
 * app's `serviceDefaults`, then config.yml. The defaults differ because a proxy URL can hold credentials.
 */
export const ServiceInheritDefaults = Schema.Struct({
  tls: Schema.optionalKey(
    Schema.Struct({
      ca: Schema.optionalKey(
        Schema.Struct({
          inherit: Schema.optionalKey(Schema.Boolean).annotate({
            description:
              "Whether services trust the global tls.ca.certs (default true). A service's own tls.ca.inherit wins.",
          }),
        }),
      ).annotate({ description: "Certificate authorities services trust." }),
    }),
  ).annotate({ description: "TLS defaults for services." }),
  outboundProxy: Schema.optionalKey(
    Schema.Struct({
      inherit: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "Whether services get the global outbound proxy as HTTP_PROXY, HTTPS_PROXY and NO_PROXY (default false). A service's own outboundProxy.inherit wins.",
      }),
    }),
  ).annotate({ description: "Outbound proxy defaults for services." }),
});
export type ServiceInheritDefaults = typeof ServiceInheritDefaults.Type;

export const OutboundRedirectsConfig = Schema.Struct({
  allowPrivateHosts: Schema.Array(Schema.Union([DomainName, BindAddress])).pipe(
    withDefaultKey([], {
      description:
        "Exact hostnames or private IP literals that remote redirects may target inside private networks; loopback and link-local targets stay forbidden.",
    }),
  ),
});
export type OutboundRedirectsConfig = typeof OutboundRedirectsConfig.Type;

export const LandofileLoadConfig = Schema.Struct({
  allowOutsideRoot: Schema.Boolean.pipe(
    withDefaultKey(false, {
      description: "Allow Landofile load/import paths outside the app root (default false).",
    }),
  ),
  maxFileBytes: Schema.Number.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThan(0))).pipe(
    withDefaultKey(1_048_576, { description: "Maximum bytes read by one Landofile load/import call." }),
  ),
  maxFilesPerExpression: Schema.Number.pipe(
    Schema.check(Schema.isInt()),
    Schema.check(Schema.isGreaterThan(0)),
  ).pipe(withDefaultKey(16, { description: "Maximum distinct files read by one Landofile expression." })),
  maxRecursionDepth: Schema.Number.pipe(
    Schema.check(Schema.isInt()),
    Schema.check(Schema.isGreaterThan(0)),
  ).pipe(withDefaultKey(4, { description: "Maximum nested Landofile load/import call depth." })),
});
export type LandofileLoadConfig = typeof LandofileLoadConfig.Type;

export const FileSyncSetupOptions = Schema.Struct({
  force: Schema.Boolean,
  tls: Schema.optionalKey(TlsConfig),
  outboundProxy: Schema.optionalKey(OutboundProxyConfig),
  outboundRedirects: Schema.optionalKey(OutboundRedirectsConfig),
});
export type FileSyncSetupOptions = typeof FileSyncSetupOptions.Type;

export const McpConfig = Schema.Struct({
  allow: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Canonical command ids allowed as MCP tools beyond the generated defaults (global mcp.allow).",
  }),
  deny: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Canonical command ids denied as MCP tools; deny wins over allow (global mcp.deny).",
  }),
  tooling: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Project resolved app tooling tasks as MCP tools by default (global mcp.tooling).",
  }),
  maxConcurrent: Schema.optionalKey(
    Schema.Number.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThan(0))),
  ).annotate({
    description: "Positive cap on concurrent MCP tool calls (global mcp.maxConcurrent; default 4).",
  }),
});
export type McpConfig = typeof McpConfig.Type;

// ============================================================================
// Host-proxy URL scheme policy
// ============================================================================

const HostProxyScheme = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(/^[A-Za-z][A-Za-z0-9+.-]*$/u, {
      message: "Expected an RFC 3986 scheme token without a trailing colon",
    }),
  ),
  Schema.check(
    Schema.makeFilter((value) => value.toLowerCase() !== "file", {
      message: "file: is always forbidden; reveal files by path instead",
      toJsonSchema: () => [{ not: { pattern: "^[Ff][Ii][Ll][Ee]$" } }, true],
    }),
  ),
);

export const HostProxyConfig = Schema.Struct({
  allowedSchemes: Schema.optionalKey(Schema.Array(HostProxyScheme)).annotate({
    description:
      "Additional URL schemes allowed beyond host-proxy defaults, without trailing colons; file is always forbidden (global hostProxy.allowedSchemes).",
  }),
});
export type HostProxyConfig = typeof HostProxyConfig.Type;

/**
 * Optional OTLP export settings under global `tracing:`.
 * Endpoint and headers may also come from OTEL_EXPORTER_OTLP_* env vars.
 */
export const TracingConfig = Schema.Struct({
  otlp: Schema.optionalKey(
    Schema.Struct({
      endpoint: Schema.optionalKey(Schema.String).annotate({
        description: "OTLP/HTTP base URL. Lando appends `/v1/traces` (global tracing.otlp.endpoint).",
      }),
      headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)).annotate({
        description:
          "Extra OTLP request headers for auth tokens and tenant ids (global tracing.otlp.headers).",
      }),
    }),
  ).annotate({
    description: "OTLP exporter settings for command traces (global tracing.otlp).",
  }),
}).annotate({
  identifier: "TracingConfig",
  title: "Tracing Config",
  description: "Global tracing export policy (global tracing).",
});
export type TracingConfig = typeof TracingConfig.Type;

export const DebuggerHost = Schema.Union([
  Schema.Literal("windows"),
  BindAddress.check(Schema.isPattern(/^(?!0\.0\.0\.0$)(?![0:.]*:[0:.]*$).+$/u)),
]).annotate({
  identifier: "DebuggerHost",
  title: "Debugger Host",
  description:
    "Reachable IDE address (`windows` or a specific IPv4/IPv6 literal). Unspecified addresses such as 0.0.0.0 and :: are rejected.",
});
export type DebuggerHost = typeof DebuggerHost.Type;

export const DebuggerConfig = Schema.Struct({
  host: Schema.optionalKey(DebuggerHost).annotate({
    description:
      "Where your IDE's debugger listens for connect-back debuggers such as Xdebug (global debugger.host): unset for the machine running Lando, `windows` for the Windows host when Lando runs in WSL 2 with NAT networking, or an IPv4/IPv6 address.",
  }),
}).annotate({
  identifier: "DebuggerConfig",
  title: "Debugger Config",
  description: "Global debugger host reachability (global debugger).",
});
export type DebuggerConfig = typeof DebuggerConfig.Type;

/**
 * Global configuration resolved at the `global` bootstrap level.
 *
 * `defaultRenderer` selects the CLI output mode (`lando`/`json`/`plain`/`verbose`)
 * with precedence flag > env > config > default.
 * `logLevel` is an optional string (`none`/`error`/`warn`/`info`/`debug`/`trace`).
 * `color` selects the color mode (`auto`/`always`/`never`) with precedence
 * flag > env > config > host conventions.
 * All three stay strings here so presentation can fall back to defaults; the global
 * config decoder reports values outside those sets as issues.
 */
export const GlobalConfig = Schema.Struct({
  sources: Schema.optionalKey(
    Schema.Struct({
      indexUrl: Schema.optionalKey(Schema.String).annotate({
        description: "Credential-free HTTPS URL of the reviewed source index.",
        [SchemaNotCredentialAnnotationId]: true,
      }),
    }),
  ).annotate({ description: "Source discovery settings for templates and recipes." }),
  debugger: Schema.optionalKey(DebuggerConfig).annotate({
    description: "Global debugger host reachability (global debugger).",
  }),
  sshAgent: Schema.optionalKey(SshAgentConfig).annotate({
    description: "Global SSH-agent forwarding defaults, overridden by each app per field.",
  }),
  gpgAgent: Schema.optionalKey(GpgAgentConfig).annotate({
    description: "Global GPG-agent forwarding defaults, overridden by each app per field.",
  }),
  defaultSecretStore: Schema.optionalKey(Schema.String).annotate({
    description: "SecretStore contribution id for bare secret references; defaults to env when omitted.",
    [SchemaNotCredentialAnnotationId]: true,
  }),
  userDataRoot: Schema.optionalKey(AbsolutePath).annotate({ description: "Root for durable user data." }),
  userConfRoot: Schema.optionalKey(AbsolutePath).annotate({
    description: "Root containing user config files.",
  }),
  userCacheRoot: Schema.optionalKey(AbsolutePath).annotate({
    description: "Root for disposable user caches.",
  }),
  systemPluginRoot: Schema.optionalKey(AbsolutePath).annotate({
    description: "Root for system-installed plugins.",
  }),
  disablePlugins: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Plugin names removed before plugin resolution; applies to bundled, system, user, and app plugins alike.",
  }),
  defaultProvider: Schema.optionalKey(Schema.Union([ProviderId, Schema.Null])).annotate({
    description: "Default container provider contribution id.",
  }),
  defaultRouter: Schema.optionalKey(Schema.String).annotate({
    description: "Globally selected RouterService contribution id.",
  }),
  defaultFileSyncEngine: Schema.optionalKey(Schema.String).annotate({
    description: "File-sync engine contribution id, or passthrough to use ordinary binds without sessions.",
  }),
  serviceDefaults: Schema.optionalKey(
    Schema.Struct({
      environment: Schema.optionalKey(AppEnvironmentDefaults).annotate({
        description:
          "Environment defaults applied below each user-app service's authored environment (global serviceDefaults.environment).",
      }),
      labels: Schema.optionalKey(AppLabelDefaults).annotate({
        description:
          "Container-label defaults applied below each user-app service's authored labels (global serviceDefaults.labels).",
      }),
      ...ServiceInheritDefaults.fields,
    }).annotate({
      identifier: "GlobalServiceDefaults",
      title: "Global Service Defaults",
      description:
        "Cross-service defaults, below each service's own values. environment and labels apply only to user apps; tls and outboundProxy apply to every app.",
    }),
  ).annotate({
    description:
      "Cross-service defaults, below each service's own values. environment and labels apply only to user apps; tls and outboundProxy apply to every app.",
  }),
  telemetry: TelemetryConfig.pipe(
    withDefaultKey({ enabled: true }, { description: "CLI telemetry policy." }),
  ),
  defaultRenderer: Schema.optionalKey(Schema.String).annotate({
    description:
      "Default CLI renderer: lando, json, plain, or verbose. Config validation reports other values, and output falls back to the default renderer.",
  }),
  logLevel: Schema.optionalKey(Schema.String).annotate({
    description:
      "Diagnostic log level: none, error, warn, info, debug, or trace. Config validation reports other values, and logging falls back to the default level.",
  }),
  color: Schema.optionalKey(Schema.String).annotate({
    description:
      "Default CLI color mode: auto, always, or never. Config validation reports other values, and output falls back to the host's color conventions.",
  }),
  landofileLoad: LandofileLoadConfig.pipe(
    withDefaultKey(
      { allowOutsideRoot: false, maxFileBytes: 1_048_576, maxFilesPerExpression: 16, maxRecursionDepth: 4 },
      { description: "Which files Landofile load/import expressions may read, and how many." },
    ),
  ),
  tls: Schema.optionalKey(TlsConfig).annotate({
    description: "Certificate authorities Lando trusts for outbound TLS and installs into services.",
  }),
  outboundProxy: Schema.optionalKey(OutboundProxyConfig).annotate({
    description: "HTTP and HTTPS proxy for Lando's own outbound requests, optionally shared with services.",
  }),
  outboundRedirects: Schema.optionalKey(OutboundRedirectsConfig).annotate({
    description: "Private-network hosts that redirects from Lando's outbound requests may reach.",
  }),
  router: Schema.optionalKey(InstallationRouterConfig).annotate({
    description:
      "Global shared-router policy: default domain, bind address, ports, and port helper (global router).",
  }),
  scanner: Schema.optionalKey(ScannerConfig).annotate({
    description: "Global post-start URL scan settings, or false to skip scanning by default.",
  }),
  mcp: Schema.optionalKey(McpConfig).annotate({
    description: "Global MCP command exposure policy (global mcp).",
  }),
  hostProxy: Schema.optionalKey(HostProxyConfig).annotate({
    description: "Global container-to-host URL opening policy (global hostProxy).",
  }),
  agentEnv: Schema.optionalKey(AgentEnvConfig).annotate({
    description: "Global host agent-context env forwarding policy (global agentEnv).",
  }),
  notify: Schema.optionalKey(NotifyConfig).annotate({
    description: "Global desktop-notification policy (global notify).",
  }),
  commandAliases: Schema.optionalKey(CommandAliasesShape).annotate({
    description:
      "Top-level command alias policy for every app and outside apps (global commandAliases). A Landofile's commandAliases layers over it: enabled overrides, custom merges per alias, and excludes replaces the inherited list. Custom targets must be built-in or plugin command ids.",
  }),
  eventDelivery: Schema.optionalKey(
    Schema.Struct({
      queueCapacity: Schema.optionalKey(
        Schema.Number.pipe(
          Schema.check(Schema.isInt()),
          Schema.check(Schema.isGreaterThan(0)),
          Schema.check(Schema.isLessThanOrEqualTo(65_536)),
        ).annotate({
          description:
            "Positive per-subscriber event delivery queue capacity up to 65536 (global eventDelivery.queueCapacity; default 64).",
        }),
      ),
    }),
  ).annotate({
    description: "Global event delivery policy (global eventDelivery).",
  }),
  hostEvents: Schema.optionalKey(HostEvents).annotate({
    description:
      "Host-wide lifecycle steps from config.yml. Distinct from eventDelivery (delivery policy) and never part of the global-app Landofile.",
  }),
  tracing: Schema.optionalKey(TracingConfig).annotate({
    description: "Global tracing export policy (global tracing).",
  }),
})
  .pipe(Schema.annotateEncoded({ landoAuthoredInput: "GlobalConfig" }))
  .annotate({
    description:
      "Lando-wide configuration for user preferences, service defaults and providers, paths and command presentation. App-specific configuration is declared separately in a Landofile.",
  });
export type GlobalConfig = typeof GlobalConfig.Type;
