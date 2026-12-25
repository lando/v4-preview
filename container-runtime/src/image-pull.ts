import { mapStreamFailures } from "@lando/sdk/command-result";
import { ProviderConfigError, ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { ImagePullProgressEvent } from "@lando/sdk/events";
import { isValidImageReference } from "@lando/sdk/schema";
import type { ArtifactPullPolicy } from "@lando/sdk/services";
import { DateTime, Effect, Ref, Stream } from "effect";

import type { PullDialect } from "./dialect.ts";
import type { EngineHttpApi, EngineHttpRequest, ProviderErrorContext } from "./engine-api.ts";
import { missingApi, parseEngineJson } from "./engine-errors.ts";
import { parseJsonOrUndefined } from "./engine-json.ts";
import {
  httpResponseDetails,
  httpStatusOf,
  redactDetails,
  redactResponseDetails,
  redactString,
  redactorFor,
  withApiReason,
} from "./redact.ts";

const REGISTRY_AUTH_REMEDIATION =
  "The container engine may be using stale registry credentials from ${XDG_RUNTIME_DIR}/containers/auth.json, $REGISTRY_AUTH_FILE, $DOCKER_CONFIG, or ~/.docker/config.json. Run `podman logout --all` or `docker logout`, or remove the stale `auths` entry for the affected registry, then retry the pull.";

const REGISTRY_PULL_REMEDIATION =
  "Check the image reference, the container engine's registry policy, registry availability, and network access, then retry the pull.";

export const INVALID_REFERENCE_REMEDIATION =
  "Check the container image reference format (lowercase repository name, valid :tag or @digest, and no unexpanded shell variables), then retry.";

/** Advice when a pull policy forbids contacting the registry and the image is not local. */
export const neverPullRemediation = (reference: string): string =>
  `Build or load ${reference} into the container engine, or remove pull_policy: never so Lando can pull it.`;

const REGISTRY_AUTH_FAILURE_SIGNATURES = [
  /\bunauthorized\b/iu,
  /(?<!\bproxy )\bauthentication required\b/iu,
  /\b401\b/u,
  /\bunable to retrieve auth token\b/iu,
  /\binvalid username\/password\b/iu,
] as const;

const INVALID_REFERENCE_FAILURE_SIGNATURES = [
  "invalid reference",
  "parsing reference",
  "invalid image reference",
  "repository name must be lowercase",
] as const;

export type PullFailureKind = "registry-auth" | "invalid-reference" | "generic";
export type PullFailureSource = "stream-frame";
export type PullFailureSignature =
  | "invalid-reference"
  | "toomanyrequests"
  | "denied"
  | "manifest-unknown"
  | "name-unknown"
  | "proxy"
  | "no-such-host"
  | "connection-refused"
  | "timeout"
  | "tls"
  | "unknown";

const PULL_FAILURE_SIGNATURES: ReadonlyArray<readonly [signature: PullFailureSignature, pattern: RegExp]> = [
  [
    "invalid-reference",
    /\b(?:invalid (?:image )?reference|parsing reference|repository name must be lowercase)\b/iu,
  ],
  ["toomanyrequests", /\btoomanyrequests\b/iu],
  ["denied", /\bdenied\b/iu],
  ["manifest-unknown", /(?:^|[^a-z0-9])manifest[ _-]unknown(?:$|[^a-z0-9])/iu],
  ["name-unknown", /(?:^|[^a-z0-9])name[ _-]unknown(?:$|[^a-z0-9])/iu],
  ["proxy", /\b(?:proxyconnect|proxy authentication required)\b/iu],
  ["no-such-host", /\bno such host\b/iu],
  ["connection-refused", /\bconnection refused\b/iu],
  ["timeout", /\b(?:i\/o timeout|timed out|timeout)\b/iu],
  ["tls", /\b(?:tls|x509)\b/iu],
];

const REGISTRY_NETWORK_SIGNATURES: ReadonlySet<PullFailureSignature> = new Set([
  "proxy",
  "no-such-host",
  "connection-refused",
  "timeout",
  "tls",
]);

export type ImagePullFrame =
  | {
      readonly kind: "progress";
      readonly stream?: string;
      readonly current?: number;
      readonly total?: number;
    }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly source: PullFailureSource;
      readonly signature: PullFailureSignature;
    }
  | { readonly kind: "ignore" };

export interface PullImageOptions<E = never> {
  readonly ctx: ProviderErrorContext;
  readonly dialect: PullDialect;
  readonly platform?: string;
  readonly policy?: ArtifactPullPolicy;
  readonly publish?: (event: ImagePullProgressEvent) => Effect.Effect<void, E>;
}

export type PullImageDeps<E = never> = PullImageOptions<E>;

export const inspectRequest = (dialect: PullDialect, reference: string): EngineHttpRequest =>
  dialect.inspect?.request(reference) ?? {
    method: "GET",
    path: `/libpod/images/${encodeURIComponent(reference)}/json`,
  };

export interface PulledImage {
  readonly ref: string;
  readonly digest?: string;
}

export const classifyPullFailure = (message: string, status?: number): PullFailureKind => {
  const normalized = message.toLowerCase();
  if (INVALID_REFERENCE_FAILURE_SIGNATURES.some((signature) => normalized.includes(signature)))
    return "invalid-reference";
  if (status === 401 || status === 403) return "registry-auth";
  if (REGISTRY_AUTH_FAILURE_SIGNATURES.some((signature) => signature.test(message))) return "registry-auth";
  return "generic";
};

export const invalidImageReferenceError = (
  ctx: ProviderErrorContext,
  operation: string,
  reference: string,
): ProviderConfigError => {
  const redactor = redactorFor(ctx);
  return new ProviderConfigError({
    providerId: ctx.providerId,
    operation,
    message: redactString(
      `Container image reference ${reference} is not a valid OCI image reference.`,
      redactor,
    ),
    details: redactDetails({ reference, failureKind: "invalid-reference" }, redactor),
    remediation: INVALID_REFERENCE_REMEDIATION,
  });
};

export const classifyPullFailureSignature = (message: string): PullFailureSignature =>
  PULL_FAILURE_SIGNATURES.find(([, pattern]) => pattern.test(message))?.[0] ?? "unknown";

export const buildImagePullRequest = (
  reference: string,
  dialect: PullDialect,
  options?: { readonly platform?: string },
) => dialect.request(reference, options);

const textOrUndefined = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length === 0 ? undefined : text;
};

const numberOrUndefined = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const progressDetailNumber = (detail: unknown, key: "current" | "total"): number | undefined => {
  if (typeof detail !== "object" || detail === null || !(key in detail)) return undefined;
  return numberOrUndefined(Reflect.get(detail, key));
};

export const parseImagePullFrame = (line: string, dialect: PullDialect): ImagePullFrame => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return { kind: "ignore" };
  const parsed = parseJsonOrUndefined(trimmed);
  if (typeof parsed !== "object" || parsed === null) return { kind: "ignore" };
  const errorText = dialect.frameError(parsed);
  if (errorText !== undefined)
    return {
      kind: "error",
      message: errorText,
      source: "stream-frame",
      signature: classifyPullFailureSignature(errorText),
    };
  const streamText = textOrUndefined("stream" in parsed ? parsed.stream : undefined);
  const statusText = textOrUndefined("status" in parsed ? parsed.status : undefined);
  const progressDetail = "progressDetail" in parsed ? parsed.progressDetail : undefined;
  const current = progressDetailNumber(progressDetail, "current");
  const total = progressDetailNumber(progressDetail, "total");
  const stream = streamText ?? statusText;
  if (stream === undefined && current === undefined && total === undefined) return { kind: "ignore" };
  return {
    kind: "progress",
    ...(stream === undefined ? {} : { stream }),
    ...(current === undefined ? {} : { current }),
    ...(total === undefined ? {} : { total }),
  };
};

type PullFailureInput = {
  readonly ctx: ProviderErrorContext;
  readonly reference: string;
  readonly message: string;
  readonly operation?: "pullArtifact" | "findArtifact";
  readonly status?: number;
  readonly source?: PullFailureSource;
  readonly signature?: PullFailureSignature;
  readonly details?: unknown;
  readonly cause?: unknown;
};

const pullFailureFields = (input: PullFailureInput, failureKind: PullFailureKind) => {
  const signature = input.signature ?? classifyPullFailureSignature(input.message);
  const redactor = redactorFor(input.ctx);
  return {
    providerId: input.ctx.providerId,
    operation: input.operation ?? "pullArtifact",
    message: redactString(
      `Container image ${input.operation === "findArtifact" ? "lookup" : "pull"} failed: ${input.message}`,
      redactor,
    ),
    details: redactDetails(
      input.source === undefined
        ? {
            reference: input.reference,
            error: input.message,
            failureKind,
            ...(input.details === undefined ? {} : { details: input.details }),
          }
        : {
            failureKind,
            source: input.source,
            ...(input.signature === undefined ? {} : { signature: input.signature }),
          },
      redactor,
    ),
    remediation:
      failureKind === "registry-auth"
        ? REGISTRY_AUTH_REMEDIATION
        : failureKind === "invalid-reference"
          ? INVALID_REFERENCE_REMEDIATION
          : signature !== "unknown" || /\bregistry\b/iu.test(input.message)
            ? ((REGISTRY_NETWORK_SIGNATURES.has(signature) ? input.ctx.pullNetworkRemediation : undefined) ??
              REGISTRY_PULL_REMEDIATION)
            : input.ctx.remediation,
    ...(input.cause === undefined ? {} : { cause: input.cause }),
  };
};

const pullFailure = (input: PullFailureInput): ProviderUnavailableError | ProviderConfigError => {
  const failureKind = classifyPullFailure(input.message, input.status);
  const fields = pullFailureFields(input, failureKind);
  return failureKind === "invalid-reference"
    ? new ProviderConfigError(fields)
    : new ProviderUnavailableError(fields);
};

/**
 * The stream transport rejects non-2xx responses before the pull loop sees them. Re-tag
 * those as pull failures so the status and engine reason reach `classifyPullFailure`
 * (HTTP 401/403 → registry-auth remediation, HTTP 400 or reference-parse refusal → ProviderConfigError)
 * exactly like the buffered path. Connect and parse failures carry no status and pass through untouched.
 */
const pullFailureFromTransport = (
  ctx: ProviderErrorContext,
  reference: string,
  error: ProviderUnavailableError | ProviderInternalError,
  redactor: ReturnType<typeof redactorFor>,
): ProviderUnavailableError | ProviderConfigError | ProviderInternalError => {
  const status = httpStatusOf(error.details);
  // Reclassified HTTP failures keep the transport cause, not generic runtime-repair advice.
  const cause = status === undefined ? error : error.cause;
  const input: PullFailureInput = {
    ctx,
    reference,
    message: status === undefined ? error.message : withApiReason(`HTTP ${status}.`, error.details, redactor),
    ...(status === undefined ? {} : { status, details: error.details }),
    ...(cause === undefined ? {} : { cause }),
  };
  const failureKind = classifyPullFailure(input.message, status);
  if (failureKind === "invalid-reference")
    return new ProviderConfigError(pullFailureFields(input, failureKind));
  return error instanceof ProviderInternalError
    ? new ProviderInternalError(pullFailureFields(input, failureKind))
    : new ProviderUnavailableError(pullFailureFields(input, failureKind));
};

/** Reads the image the engine already has under `reference`; `undefined` when it has none. */
const inspectLocalImage = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  reference: string,
  { ctx, dialect }: Pick<PullImageOptions, "ctx" | "dialect">,
  operation: "pullArtifact" | "findArtifact",
  redactor: ReturnType<typeof redactorFor>,
): Effect.fn.Return<
  PulledImage | undefined,
  ProviderUnavailableError | ProviderConfigError | ProviderInternalError
> {
  const request = api.request;
  if (request === undefined) {
    return yield* Effect.fail(
      missingApi(
        ctx,
        operation,
        `provider-${ctx.providerId} ${operation} inspect requires a container engine API client.`,
      ),
    );
  }
  const response = yield* request(inspectRequest(dialect, reference));
  if (response.status === 404) return undefined;
  if (response.status !== 200) {
    const message = withApiReason(
      `${operation === "pullArtifact" ? "pre-pull" : "image"} inspect HTTP ${response.status}.`,
      response,
      redactor,
    );
    const details = httpResponseDetails(response);
    return yield* Effect.fail(
      pullFailure({ ctx, reference, operation, status: response.status, message, details }),
    );
  }
  const inspect = dialect.inspect;
  if (inspect === undefined) return { ref: reference };
  const decoded = yield* parseEngineJson(response, ctx, operation, {
    message: "Container engine API returned malformed JSON.",
    details: redactResponseDetails(response, redactor),
  });
  const digest = inspect.decodeDigest(decoded, reference);
  return { ref: reference, ...(digest === undefined ? {} : { digest }) };
});

/** The engine's copy of an image, or `undefined`. Never contacts a registry. */
export const findImage = Effect.fn("RuntimeProvider.findImage")(function* (
  api: EngineHttpApi,
  reference: string,
  options: Pick<PullImageOptions, "ctx" | "dialect">,
) {
  if (!isValidImageReference(reference)) {
    return yield* Effect.fail(invalidImageReferenceError(options.ctx, "findArtifact", reference));
  }
  return yield* inspectLocalImage(api, reference, options, "findArtifact", redactorFor(options.ctx));
});

export const pullImage = Effect.fn("RuntimeProvider.pull")(function* <E = never>(
  api: EngineHttpApi,
  reference: string,
  options: PullImageOptions<E>,
): Effect.fn.Return<PulledImage, ProviderUnavailableError | ProviderConfigError | ProviderInternalError | E> {
  if (!isValidImageReference(reference)) {
    return yield* Effect.fail(invalidImageReferenceError(options.ctx, "pullArtifact", reference));
  }
  // Cache once per pull; never construct a redactor per progress/error line.
  const redactor = redactorFor(options.ctx);
  if (options.policy === "missing" || options.policy === "never") {
    const local = yield* inspectLocalImage(api, reference, options, "pullArtifact", redactor);
    if (local !== undefined) return local;
    if (options.policy === "never") {
      return yield* Effect.fail(
        new ProviderUnavailableError({
          ...pullFailureFields(
            {
              ctx: options.ctx,
              reference,
              message: `Container image ${reference} is not present locally.`,
            },
            "generic",
          ),
          remediation: neverPullRemediation(reference),
        }),
      );
    }
  }

  const emitFrame = Effect.fnUntraced(function* (
    line: string,
  ): Effect.fn.Return<void, ProviderUnavailableError | ProviderConfigError | E> {
    const frame = parseImagePullFrame(line, options.dialect);
    switch (frame.kind) {
      case "ignore":
        return;
      case "error":
        return yield* Effect.fail(
          pullFailure({
            ctx: options.ctx,
            reference,
            message: frame.message,
            source: frame.source,
            signature: frame.signature,
          }),
        );
      case "progress":
        if (options.publish === undefined) return;
        return yield* options.publish(
          ImagePullProgressEvent.make({
            eventName: "image-pull-progress" as const,
            reference: redactString(reference, redactor),
            ...(frame.stream === undefined ? {} : { stream: redactString(frame.stream, redactor) }),
            ...(frame.current === undefined ? {} : { current: frame.current }),
            ...(frame.total === undefined ? {} : { total: frame.total }),
            timestamp: yield* DateTime.now,
          }),
        );
    }
  });

  if (api.stream !== undefined) {
    const decoder = new TextDecoder();
    const buffer = yield* Ref.make("");
    yield* api.stream(buildImagePullRequest(reference, options.dialect, options)).pipe(
      mapStreamFailures((error) => pullFailureFromTransport(options.ctx, reference, error, redactor)),
      Stream.runForEach(
        Effect.fnUntraced(function* (chunk) {
          const text = (yield* Ref.get(buffer)) + decoder.decode(chunk, { stream: true });
          const segments = text.split("\n");
          const remainder = segments.pop() ?? "";
          yield* Ref.set(buffer, remainder);
          yield* Effect.forEach(segments, emitFrame, { discard: true });
        }),
      ),
    );
    yield* emitFrame((yield* Ref.get(buffer)) + decoder.decode());
  } else if (api.request !== undefined) {
    const response = yield* api.request(buildImagePullRequest(reference, options.dialect, options));
    if (response.status < 200 || response.status >= 300) {
      return yield* Effect.fail(
        pullFailure({
          ctx: options.ctx,
          reference,
          status: response.status,
          message: withApiReason(`HTTP ${response.status}.`, response, redactor),
          details: httpResponseDetails(response),
        }),
      );
    }
    yield* Effect.forEach(response.body.split("\n"), emitFrame, { discard: true });
  } else {
    return yield* Effect.fail(
      missingApi(
        options.ctx,
        "pullArtifact",
        `provider-${options.ctx.providerId} pullArtifact requires a container engine API client.`,
      ),
    );
  }

  const inspect = options.dialect.inspect;
  if (inspect === undefined) return { ref: reference };
  const request = api.request;
  if (request === undefined) return { ref: reference };
  const response = yield* request(inspect.request(reference));
  if (response.status !== 200) {
    return yield* Effect.fail(
      pullFailure({
        ctx: options.ctx,
        reference,
        status: response.status,
        message: `post-pull inspect HTTP ${response.status}.`,
        details: httpResponseDetails(response),
      }),
    );
  }
  const decoded = yield* parseEngineJson(response, options.ctx, "pullArtifact", {
    message: "Container engine API returned malformed JSON.",
    details: redactResponseDetails(response, redactor),
  });
  const digest = inspect.decodeDigest(decoded, reference);
  return { ref: reference, ...(digest === undefined ? {} : { digest }) };
});
