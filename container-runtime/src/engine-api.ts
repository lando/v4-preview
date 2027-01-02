import type {
  ProviderCapabilityError,
  ProviderInternalError,
  ProviderUnavailableError,
} from "@lando/sdk/errors";
import type { Redactor } from "@lando/sdk/secrets";
import type { Effect, Stream } from "effect";

export type ProviderErrorContext = {
  readonly providerId: string;
  readonly remediation: string;
  /** Replaces `remediation` when a request cannot connect to the engine, e.g. to name the command that starts it. */
  readonly unreachableRemediation?: string;
  /** Replaces the advice to restart the engine when it stopped answering, for an engine the user never started. */
  readonly silentRemediation?: string;
  /** Used instead when the engine is there but its socket refuses this user. */
  readonly socketAccessRemediation?: string;
  /** Explicit host env snapshot for heuristic secret collection. Never read process.env here. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redactor?: Redactor;
  readonly redactorFor?: (tokens: {
    readonly authoritativeTokens: readonly string[];
    readonly wholeTokenValues?: readonly string[];
  }) => Effect.Effect<Redactor>;
  /** What to change when this engine cannot reach a registry or trust its certificate. */
  readonly pullNetworkRemediation?: string;
};

/**
 * Docker Engine API floors of request fields: 1.44 honors `Healthcheck.StartInterval`, 1.45 a volume
 * mount's `Subpath`, 1.48 endpoint `GwPriority`, 1.49 the image inspect's `platform`.
 */
export type DockerFeatureApiVersion = "1.44" | "1.45" | "1.48" | "1.49";

export interface EngineHttpRequest {
  readonly method: "GET" | "HEAD" | "POST" | "PUT" | "DELETE";
  readonly path: `/${string}`;
  readonly body?: unknown;
  /**
   * Docker-only feature floors this request's fields need. Docker raises the request to the highest
   * one the daemon advertises; other engines ignore it.
   */
  readonly minimumApiVersions?: ReadonlyArray<DockerFeatureApiVersion>;
  /** A fresh storage proof authorizes only one dispatch, even if Docker learns a new API version. */
  readonly retryApiVersion?: false;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly stdin?: AsyncIterable<Uint8Array>;
  /**
   * Ordinary HTTP request body written while a streamed response is read. Mutually exclusive with `body`
   * and `stdin`; unlike `stdin` it adds no upgrade headers and keeps the response framed and complete.
   */
  readonly upload?: AsyncIterable<Uint8Array>;
  /** Called before body bytes are emitted. Socket transports supply the successful HTTP status. */
  readonly onResponseHead?: (status?: number) => void;
}

export interface EngineHttpResponse {
  readonly status: number;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Compat removal deletes engine-anonymous volumes, never explicitly named mounts. */
export const buildContainerRemoveRequest = (rawReference: string): EngineHttpRequest => ({
  method: "DELETE",
  path: `/containers/${encodeURIComponent(rawReference)}?force=true&v=true`,
});

export interface EngineHttpApi {
  /** Named-pipe exec attach can stay open after Podman reports command exit. */
  readonly execAttachNeedsInspectCompletion?: boolean;
  readonly request?: (
    request: EngineHttpRequest,
  ) => Effect.Effect<EngineHttpResponse, ProviderUnavailableError | ProviderInternalError>;
  readonly stream?: (
    request: EngineHttpRequest,
  ) => Stream.Stream<Uint8Array, ProviderUnavailableError | ProviderInternalError>;
}

type EngineInfoError = ProviderCapabilityError | ProviderUnavailableError | ProviderInternalError;

export interface EngineApiClient extends EngineHttpApi {
  // Docker transport parsing can fail internally before capability introspection normalizes it.
  readonly info: Effect.Effect<unknown, EngineInfoError>;
}

export interface PodmanApiClient extends EngineApiClient {
  readonly ping: Effect.Effect<void, EngineInfoError>;
}

export const isSuccessStatus = (status: number): boolean => status >= 200 && status < 300;
