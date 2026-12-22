import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DockerTransport } from "@lando/container-runtime/docker/api-client";
import {
  DOCKER_TLS_FILES,
  type DockerTlsMaterial,
  readDockerTlsMaterial,
} from "@lando/container-runtime/docker/tls";
import { sha256Hex } from "@lando/sdk/digest";
import { normalizeNamedPipePath } from "@lando/sdk/engine-placement";
import { type HostPlatform, hostPlatformFamily } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

type Env = Readonly<Record<string, string | undefined>>;

export type DockerEndpointSource =
  | { readonly kind: "option" }
  | { readonly kind: "LANDO_TEST_WINDOWS_DOCKER_SOCKET" }
  | { readonly kind: "LANDO_TEST_DOCKER_SOCKET" }
  | { readonly kind: "DOCKER_HOST" }
  | { readonly kind: "LANDO_DOCKER_DESKTOP" }
  | { readonly kind: "context"; readonly name: string }
  | { readonly kind: "default" };

const SOCKET_TRANSPORT: DockerTransport = { kind: "socket" };
const PLAIN_TRANSPORT: DockerTransport = { kind: "plain" };
const SYSTEM_CA_TRANSPORT: DockerTransport = { kind: "system-ca" };

/** The engine the provider talks to; the client connects exactly as `transport` says. */
export interface DockerEndpoint {
  readonly host: string;
  readonly source: DockerEndpointSource;
  readonly transport: DockerTransport;
}

const UnsupportedDockerEndpointReason = Schema.Literals([
  "not-found",
  "invalid-metadata",
  "no-docker-endpoint",
  "unsupported-endpoint",
  "skip-tls-verify",
  "tls-files",
]);
type UnsupportedDockerEndpointReason = typeof UnsupportedDockerEndpointReason.Type;
type UnsupportedContextReason = Exclude<UnsupportedDockerEndpointReason, "skip-tls-verify" | "tls-files">;

export class UnsupportedDockerEndpointError extends Schema.TaggedError<UnsupportedDockerEndpointError>()(
  "UnsupportedDockerEndpointError",
  {
    source: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("DOCKER_HOST") }),
      Schema.Struct({ kind: Schema.Literal("option") }),
      Schema.Struct({ kind: Schema.Literal("context"), name: Schema.String }),
    ]),
    reason: UnsupportedDockerEndpointReason,
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/** Flat, agent-readable fields naming what selected an unusable endpoint. */
export const unsupportedEndpointDetails = (
  error: UnsupportedDockerEndpointError,
):
  | { readonly source: "DOCKER_HOST" }
  | { readonly source: "option" }
  | { readonly source: "context"; readonly contextName: string } =>
  error.source.kind === "context"
    ? { source: "context", contextName: error.source.name }
    : { source: error.source.kind };

/** How a person names what selected an unusable endpoint, without repeating the endpoint. */
export const endpointLabel = (error: UnsupportedDockerEndpointError): string =>
  error.source.kind === "context"
    ? `Docker context "${error.source.name}"`
    : error.source.kind === "option"
      ? "the docker provider option"
      : "DOCKER_HOST";

interface SelectedContext {
  readonly name: string;
  readonly selectedBy: "DOCKER_CONTEXT" | "config";
}

export interface ResolveDockerHostOptions {
  readonly platform: HostPlatform;
  readonly env: Env;
  readonly dockerHost?: string;
}

// The Docker CLI turns on TLS when these are set at all: an untrimmed, nonempty test.
const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

// The Docker CLI treats an empty variable as unset.
const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
};

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const DockerConfigFile = Schema.fromJsonString(
  Schema.Struct({ currentContext: Schema.optional(Schema.String) }),
);

const ContextMetadata = Schema.fromJsonString(
  Schema.Struct({
    Endpoints: Schema.optional(
      Schema.Struct({
        docker: Schema.optional(
          Schema.Struct({
            Host: Schema.optional(Schema.String),
            SkipTLSVerify: Schema.optional(Schema.Boolean),
          }),
        ),
      }),
    ),
  }),
);

/** `DOCKER_CONFIG`, else `.docker` under the home directory Go's `os.UserHomeDir` reports. */
const dockerConfigDir = (platform: HostPlatform, env: Env): string | undefined => {
  const explicit = nonEmpty(env.DOCKER_CONFIG);
  if (explicit !== undefined) return explicit;
  const home = nonEmpty(hostPlatformFamily(platform) === "win32" ? env.USERPROFILE : env.HOME);
  return home === undefined ? undefined : join(home, ".docker");
};

const selectedContext = (configDir: string | undefined, env: Env): SelectedContext | undefined => {
  const fromEnv = nonEmpty(env.DOCKER_CONTEXT);
  if (fromEnv !== undefined) return { name: fromEnv, selectedBy: "DOCKER_CONTEXT" };
  if (configDir === undefined) return undefined;
  const raw = readText(join(configDir, "config.json"));
  // The Docker CLI warns about an unreadable config.json and continues without a context.
  const config =
    raw === undefined ? undefined : Result.getOrUndefined(Schema.decodeUnknownResult(DockerConfigFile)(raw));
  const name = nonEmpty(config?.currentContext);
  return name === undefined ? undefined : { name, selectedBy: "config" };
};

/** URL schemes are case-insensitive; policy must see the same scheme the client dials. */
const schemeOf = (host: string): string | undefined =>
  /^([a-z][a-z0-9+.-]*):\/\//iu.exec(host)?.[1]?.toLowerCase();

const PIPE_PREFIX = "\\\\.\\pipe\\";

const isSocketUrl = (host: string): boolean => schemeOf(host) === "unix" || schemeOf(host) === "npipe";

/** A socket URL, or the bare socket path or named pipe the Docker CLI accepts in `DOCKER_HOST`. */
const isSocketHost = (host: string): boolean =>
  isSocketUrl(host) ||
  (schemeOf(host) === undefined && (host.startsWith("/") || host.startsWith(PIPE_PREFIX)));

const NETWORK_SCHEMES = new Set(["tcp", "http", "https"]);

/** Without TLS variables a network scheme picks the transport: only `https://` uses TLS. */
const transportForScheme = (host: string): DockerTransport =>
  isSocketHost(host) ? SOCKET_TRANSPORT : schemeOf(host) === "https" ? SYSTEM_CA_TRANSPORT : PLAIN_TRANSPORT;

/**
 * One spelling per socket, because the endpoint keys volume coordination: a path is `unix://<path>`,
 * the spelling the Podman providers use for the same key, and Docker's `npipe:////./pipe/<name>` and
 * `\\.\pipe\<name>` are Lando's `npipe://./pipe/<name>`.
 */
const canonicalHost = (host: string): string => {
  if (host.startsWith("/")) return `unix://${host}`;
  const scheme = schemeOf(host);
  const lowered = scheme === undefined ? host : `${scheme}://${host.slice(host.indexOf("://") + 3)}`;
  const windowsPath = lowered.startsWith("npipe:") ? normalizeNamedPipePath(lowered) : lowered;
  return windowsPath.startsWith(PIPE_PREFIX)
    ? `npipe://./pipe/${windowsPath.slice(PIPE_PREFIX.length).replaceAll("\\", "/")}`
    : windowsPath;
};

const unsupportedMessage = (name: string, reason: UnsupportedContextReason, host: string): string => {
  switch (reason) {
    case "not-found":
      return `Docker context "${name}" was not found.`;
    case "invalid-metadata":
      return `Docker context "${name}" has unreadable metadata.`;
    case "no-docker-endpoint":
      return `Docker context "${name}" has no Docker endpoint.`;
    case "unsupported-endpoint": {
      // Only the scheme: the rest of the host can carry credentials.
      const scheme = /^([a-z][a-z0-9+.-]*):\/\//iu.exec(host)?.[1];
      return scheme === undefined
        ? `Docker context "${name}" has an endpoint the docker provider cannot parse.`
        : `Docker context "${name}" uses the ${scheme}:// scheme, which the docker provider cannot connect to.`;
    }
  }
};

const selectAnotherContext = (context: SelectedContext): string =>
  context.selectedBy === "DOCKER_CONTEXT"
    ? "Unset DOCKER_CONTEXT or point it at a context whose endpoint is a local socket or a TCP endpoint"
    : "Run `docker context use <name>` for a context whose endpoint is a local socket or a TCP endpoint";

const unsupportedContext = (
  context: SelectedContext,
  reason: UnsupportedContextReason,
  host = "",
): UnsupportedDockerEndpointError =>
  new UnsupportedDockerEndpointError({
    source: { kind: "context", name: context.name },
    reason,
    message: unsupportedMessage(context.name, reason, host),
    remediation: `${selectAnotherContext(context)}, or set DOCKER_HOST to the engine socket, then retry. \`docker context ls\` lists the contexts.`,
  });

// Placeholders only: the endpoint can carry credentials.
export const contextUpdate = (name: string, skipVerify: boolean): string =>
  `\`docker context update ${name} --docker "host=<endpoint>,ca=<ca.pem>,cert=<cert.pem>,key=<key.pem>${skipVerify ? ",skip-tls-verify=false" : ""}"\``;

const contextSkipsTlsVerify = (context: SelectedContext): UnsupportedDockerEndpointError =>
  new UnsupportedDockerEndpointError({
    source: { kind: "context", name: context.name },
    reason: "skip-tls-verify",
    message: `Docker context "${context.name}" skips verifying the engine's TLS certificate, and the docker provider always verifies it.`,
    remediation: `Run ${contextUpdate(context.name, true)} with the engine's CA and this client's certificate and key, or ${selectAnotherContext(context).replace(/^\w/u, (first) => first.toLowerCase())}, then retry.`,
  });

const contextTlsFiles = (context: SelectedContext, problem: string): UnsupportedDockerEndpointError =>
  new UnsupportedDockerEndpointError({
    source: { kind: "context", name: context.name },
    reason: "tls-files",
    message: `Docker context "${context.name}" connects over TLS, but ${problem}.`,
    remediation: `Run ${contextUpdate(context.name, false)} with the engine's CA and this client's certificate and key, then retry.`,
  });

type HostSource = { readonly kind: "DOCKER_HOST" } | { readonly kind: "option" };

const dockerHostSkipsTlsVerify = (source: HostSource) =>
  new UnsupportedDockerEndpointError({
    source,
    reason: "skip-tls-verify",
    message:
      "DOCKER_TLS asks for TLS without verifying the engine's certificate, and the docker provider always verifies it.",
    remediation:
      "Set DOCKER_TLS_VERIFY=1 and DOCKER_CERT_PATH to the directory with the engine's CA (ca.pem) and this client's certificate and key (cert.pem, key.pem), then retry.",
  });

const dockerHostTlsFiles = (source: HostSource, problem: string) =>
  new UnsupportedDockerEndpointError({
    source,
    reason: "tls-files",
    message: `${source.kind === "option" ? "The docker provider option" : "DOCKER_HOST"} asks for TLS (DOCKER_TLS_VERIFY is set), but ${problem}.`,
    remediation:
      "Set DOCKER_CERT_PATH to the directory with the engine's CA (ca.pem) and this client's certificate and key (cert.pem, key.pem), the files `docker --tlsverify` uses, then retry.",
  });

const tlsTransport = (material: DockerTlsMaterial): DockerTransport => ({ kind: "tls-material", material });

/** Whether a context's TLS store holds TLS files; a store that cannot be inspected is a failure. */
const contextUsesTlsFiles = (tlsDir: string): Result.Result<boolean, string> => {
  try {
    const entries = readdirSync(tlsDir);
    return Result.succeed(DOCKER_TLS_FILES.some((file) => entries.includes(file)));
  } catch (cause) {
    const code = typeof cause === "object" && cause !== null ? Reflect.get(cause, "code") : undefined;
    return code === "ENOENT"
      ? Result.succeed(false)
      : Result.fail(
          `its TLS store ${tlsDir} cannot be inspected (${typeof code === "string" ? code : "unknown error"})`,
        );
  }
};

const readContextEndpoint = (
  context: SelectedContext,
  configDir: string | undefined,
): Result.Result<DockerEndpoint, UnsupportedDockerEndpointError> => {
  if (configDir === undefined) return Result.fail(unsupportedContext(context, "not-found"));
  const digest = sha256Hex(context.name);
  const raw = readText(join(configDir, "contexts", "meta", digest, "meta.json"));
  if (raw === undefined) return Result.fail(unsupportedContext(context, "not-found"));
  const meta = Schema.decodeUnknownResult(ContextMetadata)(raw);
  if (Result.isFailure(meta)) return Result.fail(unsupportedContext(context, "invalid-metadata"));
  const endpoint = meta.success.Endpoints?.docker;
  const host = nonEmpty(endpoint?.Host);
  if (endpoint === undefined || host === undefined) {
    return Result.fail(unsupportedContext(context, "no-docker-endpoint"));
  }
  const source = { kind: "context", name: context.name } as const;
  if (isSocketUrl(host)) {
    return Result.succeed({ host: canonicalHost(host), source, transport: SOCKET_TRANSPORT });
  }
  const scheme = schemeOf(host);
  if (scheme === undefined || !NETWORK_SCHEMES.has(scheme)) {
    return Result.fail(unsupportedContext(context, "unsupported-endpoint", host));
  }
  const canonical = canonicalHost(host);
  if (endpoint.SkipTLSVerify === true) return Result.fail(contextSkipsTlsVerify(context));
  // TLS files live beside the metadata store, never in meta.json, and apply only to TCP endpoints.
  const tlsDir = join(configDir, "contexts", "tls", digest, "docker");
  const storeHasFiles = contextUsesTlsFiles(tlsDir);
  if (Result.isFailure(storeHasFiles)) return Result.fail(contextTlsFiles(context, storeHasFiles.failure));
  if (scheme !== "https" && !storeHasFiles.success) {
    return Result.succeed({ host: canonical, source, transport: PLAIN_TRANSPORT });
  }
  return Result.match(readDockerTlsMaterial(tlsDir), {
    onSuccess: (material) => Result.succeed({ host: canonical, source, transport: tlsTransport(material) }),
    onFailure: (problem) => Result.fail(contextTlsFiles(context, problem)),
  });
};

/**
 * The Docker CLI's TLS for a network `DOCKER_HOST` (`tcp://`, `http://`, `https://`): files from
 * `DOCKER_CERT_PATH`, else the config dir. The scheme never downgrades the request: `http://` with
 * `DOCKER_TLS_VERIFY` connects over verified TLS, and `https://` with `DOCKER_TLS` alone is refused
 * rather than connected unverified. An `https://` host with neither variable is verified against
 * the system CA roots.
 */
const dockerHostTls = (
  platform: HostPlatform,
  env: Env,
  source: HostSource,
  scheme: string,
): Result.Result<DockerTransport, UnsupportedDockerEndpointError> => {
  // The Docker CLI verifies whenever DOCKER_TLS_VERIFY is set, even to "0".
  if (!isSet(env.DOCKER_TLS_VERIFY)) {
    if (isSet(env.DOCKER_TLS)) return Result.fail(dockerHostSkipsTlsVerify(source));
    return Result.succeed(scheme === "https" ? SYSTEM_CA_TRANSPORT : PLAIN_TRANSPORT);
  }
  const certPath = env.DOCKER_CERT_PATH;
  const directory = isSet(certPath) ? certPath : dockerConfigDir(platform, env);
  if (directory === undefined) {
    return Result.fail(dockerHostTlsFiles(source, "neither DOCKER_CERT_PATH nor a home directory is set"));
  }
  return Result.match(readDockerTlsMaterial(directory), {
    onSuccess: (material) => Result.succeed(tlsTransport(material)),
    onFailure: (problem) => Result.fail(dockerHostTlsFiles(source, problem)),
  });
};

const unsupportedHost = (source: HostSource, host: string): UnsupportedDockerEndpointError => {
  const scheme = schemeOf(host);
  const label = source.kind === "option" ? "The docker provider option" : "DOCKER_HOST";
  return new UnsupportedDockerEndpointError({
    source,
    reason: "unsupported-endpoint",
    message:
      scheme === undefined
        ? `${label} has an endpoint the docker provider cannot parse.`
        : `${label} uses the ${scheme}:// scheme, which the docker provider cannot connect to.`,
    remediation:
      source.kind === "option"
        ? "Pass a local socket path or a tcp://, http://, or https:// endpoint, then retry."
        : "Set DOCKER_HOST to the engine socket or a tcp://, http://, or https:// endpoint, then retry.",
  });
};

/**
 * First match wins: explicit option, `LANDO_TEST_*` sockets, `DOCKER_HOST`, `LANDO_DOCKER_DESKTOP`,
 * the Docker CLI context (`DOCKER_CONTEXT`, else `currentContext` in `config.json`), then the
 * platform default. The reserved `default` context means the platform default, as in the Docker CLI.
 */
export const resolveDockerHost = (
  options: ResolveDockerHostOptions,
): Result.Result<DockerEndpoint, UnsupportedDockerEndpointError> => {
  const { env, platform } = options;
  // Test overrides and platform sockets skip TLS policy.
  const resolved = (host: string, source: DockerEndpointSource) =>
    Result.succeed({ host: canonicalHost(host), source, transport: transportForScheme(host) });
  const fromHost = (
    host: string,
    source: HostSource,
  ): Result.Result<DockerEndpoint, UnsupportedDockerEndpointError> => {
    const scheme = schemeOf(host);
    if (scheme !== undefined && NETWORK_SCHEMES.has(scheme)) {
      return Result.map(dockerHostTls(platform, env, source, scheme), (transport) => ({
        host: canonicalHost(host),
        source,
        transport,
      }));
    }
    return isSocketHost(host) ? resolved(host, source) : Result.fail(unsupportedHost(source, host));
  };
  if (options.dockerHost !== undefined) return fromHost(options.dockerHost, { kind: "option" });
  const family = hostPlatformFamily(platform);
  const windowsTestSocket = nonEmpty(env.LANDO_TEST_WINDOWS_DOCKER_SOCKET);
  if (family === "win32" && windowsTestSocket !== undefined) {
    return resolved(windowsTestSocket, { kind: "LANDO_TEST_WINDOWS_DOCKER_SOCKET" });
  }
  const testSocket = nonEmpty(env.LANDO_TEST_DOCKER_SOCKET);
  if (testSocket !== undefined) return resolved(testSocket, { kind: "LANDO_TEST_DOCKER_SOCKET" });
  const dockerHost = nonEmpty(env.DOCKER_HOST);
  if (dockerHost !== undefined) return fromHost(dockerHost, { kind: "DOCKER_HOST" });
  const home = nonEmpty(env.HOME);
  if (family === "linux" && home !== undefined && env.LANDO_DOCKER_DESKTOP === "1") {
    return resolved(`${home}/.docker/desktop/docker.sock`, { kind: "LANDO_DOCKER_DESKTOP" });
  }
  const configDir = dockerConfigDir(platform, env);
  const context = selectedContext(configDir, env);
  if (context !== undefined && context.name !== "default") return readContextEndpoint(context, configDir);
  return family === "win32"
    ? resolved("npipe://./pipe/docker_engine", { kind: "default" })
    : resolved("/var/run/docker.sock", { kind: "default" });
};
